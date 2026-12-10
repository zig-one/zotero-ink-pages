// Loaded in the Zotero plugin sandbox. The network listener exists only while paired.
const inkPreviewTiers = [
  {width:384, quality:0.62},
  {width:768, quality:0.76},
  {width:1200, quality:0.82},
  {width:1800, quality:0.9}
];

var InkBridge = class InkBridge {
  constructor({ rootURI, getState, getCurrentPage, getPdfView, submit, log = Zotero.logError }) {
    this.rootURI = rootURI;
    this.getState = getState;
    this.getCurrentPage = getCurrentPage;
    this.getPdfView = getPdfView;
    this.submit = submit;
    this.log = log;
    this.session = null;
    this.starting = null;
    this.generation = 0;
  }

  async start() {
    if (this.session) return this.session.pairing;
    if (this.starting) return this.starting;
    const generation = this.generation;
    const pending = this.open(generation);
    this.starting = pending;
    try {
      return await pending;
    } finally {
      if (this.starting === pending) this.starting = null;
    }
  }

  async stop() {
    ++this.generation;
    this.starting = null;
    const session = this.session;
    this.session = null;
    if (session) await session.server.stop();
  }

  async networks() {
    const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
    const command = await Subprocess.pathSearch("ip");
    async function query(args) {
      const process = await Subprocess.call({ command, arguments: ["-j", "-4", ...args] });
      let output = "";
      let chunk;
      while ((chunk = await process.stdout.readString())) output += chunk;
      const {exitCode} = await process.wait();
      return exitCode === 0 ? JSON.parse(output) : [];
    }
    const [routes, interfaces] = await Promise.all([
      // The routing lookup is local and does not send packets.
      query(["route", "get", "1.1.1.1"]), query(["addr", "show", "up"]),
    ]);
    const networks = [];
    for (const device of interfaces) {
      if (device.ifname !== routes[0]?.dev &&
          !/^(?:wl|en|eth|tailscale)/.test(device.ifname)) continue;
      for (const info of device.addr_info) {
        if (info.family !== "inet" || info.scope !== "global") continue;
        const label = device.ifname === "tailscale0" ? "Tailscale" : "局域网 · " + device.ifname;
        networks.push({ label, address: info.local });
      }
    }
    if (!networks.length) throw new Error("无法取得局域网 IPv4 地址，请检查电脑的网络连接。");
    const rank = n => n.label === "Tailscale" ? 2 : n.address === routes[0]?.prefsrc ? 0 : 1;
    return networks.sort((a, b) => rank(a) - rank(b));
  }

  makeQR(url) {
    // The desktop build already ships this offline encoder with Mozilla DevTools.
    const { require } = ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs");
    return require("devtools/shared/qrcode/index").encodeToDataURI(url, "M").src;
  }

  async open(generation) {
    const { HttpServer } = ChromeUtils.importESModule("chrome://remote/content/server/httpd.sys.mjs");
    const networks = await this.networks();
    const server = new HttpServer();
    const assets = new Map();
    const types = {
      "index.html": "text/html",
      "app.js": "application/javascript",
      "style.css": "text/css",
      "transport.js": "application/javascript",
      "pdf.js": "application/javascript",
    };
    for (const [name, type] of Object.entries(types)) {
      const text = await Zotero.File.getResourceAsync(this.rootURI + "web/" + name);
      assets.set("/" + name, { type, text });
    }
    assets.set("/", assets.get("/index.html"));
    if (generation !== this.generation) throw new Error("配对已取消");
    const token = crypto.randomUUID().replaceAll("-", "");
    server._start(-1, networks[0].address);
    try {
      const port = server.identity.primaryPort;
      const origins = new Set();
      const choices = networks.map(({label, address}) => {
        server.identity.add("http", address, port);
        const origin = "http://" + address + ":" + port;
        origins.add(origin);
        const url = origin + "/#token=" + token;
        return { label, url, qr: this.makeQR(url) };
      });
      const session = {
        server, token, origins, assets, pages: new Map(), previews: new Map(), previewJobs: new Map(),
        pairing: { ...choices[0], networks: choices },
      };
      // Override every path, including the test server's built-in diagnostics.
      server.registerPrefixHandler("/", (request, response) => {
        response.processAsync();
        this.route(session, request, response).catch(error => {
          if (!error.status || error.status >= 500) this.log(error);
          this.reply(response, error.status || 500, "application/json", JSON.stringify({
            error: error.status ? error.message : "无法处理请求",
          }));
        }).finally(() => response.finish()).catch(error => this.log(error));
      });
      this.session = session;
      return session.pairing;
    } catch (error) {
      await server.stop();
      throw error;
    }
  }

  fail(status, message) {
    throw Object.assign(new Error(message), { status });
  }

  header(request, name) {
    return request.hasHeader(name) ? request.getHeader(name) : "";
  }

  reply(response, status, type, text = "") {
    const reasons = {
      200: "OK", 204: "No Content", 400: "Bad Request", 401: "Unauthorized",
      403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict",
      410: "Gone", 413: "Payload Too Large", 415: "Unsupported Media Type",
      422: "Unprocessable Content", 429: "Too Many Requests", 500: "Internal Server Error",
    };
    response.setStatusLine("1.1", status, reasons[status] || "Error");
    response.setHeader("Content-Type", type === "image/jpeg" ? type : type + "; charset=utf-8", false);
    response.setHeader("Cache-Control", "no-store", false);
    response.setHeader("X-Content-Type-Options", "nosniff", false);
    response.setHeader("Referrer-Policy", "no-referrer", false);
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'", false);
    if (!text) return;
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    response.setHeader("Content-Length", String(bytes.byteLength), false);
    const stream = Components.classes["@mozilla.org/binaryoutputstream;1"]
      .createInstance(Components.interfaces.nsIBinaryOutputStream);
    stream.setOutputStream(response.bodyOutputStream);
    stream.writeByteArray(bytes);
  }

  currentPDF(attachment) {
    const context = this.getCurrentPage();
    const active = this.getPdfView();
    if (!context || context.libraryID + "." + context.attachmentKey !== attachment ||
        active?.attachment !== attachment) this.fail(409, "电脑上的文献已切换");
    const win = active.view?._iframeWindow;
    const pdf = win?.PDFViewerApplication?.pdfDocument;
    if (!pdf) this.fail(409, "PDF 正在载入");
    return {win, pdf};
  }

  async renderPage(win, pdf, index, rotation, {width, quality}) {
    const page = Cu.waiveXrays(await pdf.getPage(index + 1));
    const angle = (page.rotate + rotation) % 360;
    const viewport = scale => page.getViewport(Cu.cloneInto({scale, rotation:angle}, win));
    const size = viewport(1);
    const target = viewport(Math.min(width / size.width, (width * 3000 / 1800) / size.height));
    const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = Math.max(1, Math.round(target.width));
    canvas.height = Math.max(1, Math.round(target.height));
    try {
      const options = Cu.createObjectIn(win);
      Cu.waiveXrays(options).viewport = target;
      Cu.waiveXrays(options).canvasContext = canvas.getContext("2d", {alpha:false});
      await page.render(options).promise;
      const blob = await new Promise((resolve,reject) => {
        canvas.toBlob(value => value ? resolve(value) : reject(new Error("无法编码 PDF 页图")), "image/jpeg", quality);
      });
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  async preview(session, request, response) {
    const query = new URLSearchParams(request.queryString);
    const attachment = query.get("attachment");
    const page = query.get("page");
    const {win, pdf} = this.currentPDF(attachment);
    if (!/^[0-9]+$/.test(page || "") || Number(page) >= pdf.numPages) this.fail(404, "没有这一页");
    const requested = query.get("width");
    if (requested !== null && !/^[1-9]\d{0,5}$/.test(requested)) this.fail(400,"页图宽度无效");
    const tier = inkPreviewTiers.find(level => level.width >= Number(requested ?? 1800)) || inkPreviewTiers.at(-1);
    const rotation = win.PDFViewerApplication.pdfViewer.pagesRotation || 0;
    if (session.previewDocument !== pdf) {
      session.previews.clear();
      session.previewJobs.clear();
      session.previewDocument = pdf;
    }
    const key = Number(page) + ":" + rotation + ":" + tier.width;
    let jpeg = session.previews.get(key);
    if (!jpeg) {
      let pending = session.previewJobs.get(key);
      if (!pending) {
        if ((session.rendering || 0) >= 3) this.fail(429, "正在绘制其他页面");
        session.rendering = (session.rendering || 0) + 1;
        pending = this.renderPage(win, pdf, Number(page), rotation, tier).finally(() => {
          session.rendering--;
          if (session.previewJobs.get(key) === pending) session.previewJobs.delete(key);
        });
        session.previewJobs.set(key, pending);
      }
      jpeg = await pending;
    }
    if (session !== this.session) this.fail(410, "配对已关闭");
    const active = this.currentPDF(attachment);
    if (active.pdf !== pdf || (active.win.PDFViewerApplication.pdfViewer.pagesRotation || 0) !== rotation) {
      this.fail(409, "PDF 视图已切换");
    }
    // Keep recently used resolutions hot, without evicting an in-flight render.
    session.previews.delete(key);
    session.previews.set(key, jpeg);
    if (session.previews.size > 8) session.previews.delete(session.previews.keys().next().value);
    response.setHeader("X-PDF-Page-Count", String(pdf.numPages), false);
    this.reply(response, 200, "image/jpeg", jpeg);
  }

  parseOperation(request) {
    if (this.header(request, "Content-Type").split(";")[0].trim() !== "application/json") {
      this.fail(415, "需要 JSON 请求");
    }
    const length = request.bodyInputStream.available();
    if (length > 8 * 1024 * 1024) this.fail(413, "单次笔迹数据过大");
    const stream = Components.classes["@mozilla.org/binaryinputstream;1"]
      .createInstance(Components.interfaces.nsIBinaryInputStream);
    stream.setInputStream(request.bodyInputStream);
    let data;
    try {
      const bytes = Uint8Array.from(stream.readByteArray(length));
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      this.fail(400, "请求内容无效");
    }
    if (!data || typeof data.pageId !== "string" || typeof data.op !== "object" || !data.op ||
        typeof data.requestId !== "string" || !/^[\w-]{1,128}$/.test(data.requestId)) {
      this.fail(400, "缺少页面或操作标识");
    }
    return data;
  }

  async route(session, request, response) {
    if (session !== this.session) this.fail(410, "配对已关闭");
    const destination = "http://" + this.header(request, "Host");
    if (!session.origins.has(destination)) this.fail(403, "主机地址无效");
    const origin = this.header(request, "Origin");
    if (origin && origin !== destination) this.fail(403, "请求来源无效");
    const asset = session.assets.get(request.path);
    if (asset) {
      if (request.method !== "GET") this.fail(405, "请求方法无效");
      this.reply(response, 200, asset.type, asset.text);
      return;
    }
    if (!["/api/state", "/api/op", "/api/pdf-page"].includes(request.path)) this.fail(404, "找不到资源");
    if (this.header(request, "Authorization") !== "Bearer " + session.token) this.fail(401, "请重新配对");
    const client = this.header(request, "X-Ink-Client");
    if (!/^[\w-]{1,100}$/.test(client)) this.fail(400, "缺少设备标识");
    const actor = "tablet-" + client;
    if (request.path === "/api/pdf-page") {
      if (request.method !== "GET") this.fail(405, "请求方法无效");
      if (!session.pages.has(actor)) this.fail(409, "请先载入当前文献");
      return this.preview(session, request, response);
    }
    if (request.path === "/api/state") {
      if (request.method !== "GET") this.fail(405, "请求方法无效");
      const query = new URLSearchParams(request.queryString);
      const since = session.pages.has(actor) ? query.get("since") : null;
      let viewport = null;
      if (query.has("anchor")) {
        const from = query.get("from"), to = query.get("to");
        viewport = {pageId:query.get("anchor"), from:Number(from), to:Number(to)};
        if (!from || !to || !Number.isFinite(viewport.to - viewport.from) || viewport.from >= viewport.to) {
          this.fail(400, "画布视野范围无效");
        }
      }
      let focus = null;
      if (query.has("document") || query.has("page")) {
        const attachment = query.get("document"), index = query.get("page");
        if (!/^\d+\.[A-Z0-9]{8}$/.test(attachment || "") || !/^\d+$/.test(index || "")
            || !Number.isSafeInteger(Number(index))) this.fail(400, "PDF 页面无效");
        focus = {attachment, pageIndex:Number(index)};
      }
      const state = await this.getState(actor, since, viewport, focus);
      if (session !== this.session) this.fail(410, "配对已关闭");
      if (!session.pages.has(actor)) session.pages.set(actor, new Set());
      if (state.pageId) session.pages.get(actor).add(state.pageId);
      for (const layer of state.layers || []) session.pages.get(actor).add(layer.pageId);
      if (since === state.revision) {
        this.reply(response, 204, "application/json");
      } else {
        this.reply(response, 200, "application/json", JSON.stringify(state));
      }
      return;
    }
    if (request.method !== "POST") this.fail(405, "请求方法无效");
    const { pageId, op, requestId } = this.parseOperation(request);
    if (!session.pages.get(actor)?.has(pageId)) this.fail(409, "请先载入对应页面");
    await this.submit(actor, pageId, op, requestId);
    this.reply(response, 200, "application/json", '{"ok":true}');
  }
};
