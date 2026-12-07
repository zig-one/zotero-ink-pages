/* Zotero 10 exposes reader toolbar events publicly. Page statistics and the
 * reader's browser element are version-specific and are accessed here only. */
var InkReader = class {
  constructor({rootURI, selectPage, getPages, getInkBounds, accountStatus, retryAccountSync,
    startPairing, stopPairing, bindEditor, log}) {
    Object.assign(this, {rootURI, selectPage, getPages, getInkBounds, accountStatus, retryAccountSync,
      startPairing, stopPairing, bindEditor, log});
    this.shown = false;
    this.lockedPages = new WeakMap();
    this.pairing = null;
    this.pairPending = false;
    this.previousContext = undefined;
    this.preferredWidth = Number(Zotero.Prefs.get("paperink.paneWidth")) || 420;
    this.timers = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    this.onToolbar = ({reader, doc, append}) => {
      if (reader.type !== "pdf") return;
      doc.querySelector(".ink-reader-fallback")?.remove();
      append(this.toolbarButton(reader, doc));
    };
  }

  start() {
    this.running = true;
    Zotero.Reader.registerEventListener("renderToolbar", this.onToolbar);
    this.observer = Zotero.Notifier.registerObserver({
      notify: (event) => {
        if (event === "select" || event === "close") this.refresh();
      }
    }, ["tab"], "ink-reader");
    // Zotero 10 has no public page-change event. Read the active view only.
    this.interval = this.timers.setInterval(() => this.refresh(), 220);
    this.refresh();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.timers.clearInterval(this.interval);
    this.unwatchScroll?.();
    Zotero.Reader.unregisterEventListener("renderToolbar", this.onToolbar);
    Zotero.Notifier.unregisterObserver(this.observer);
    this.removePane();
    for (const reader of Zotero.Reader._readers) {
      reader._iframeWindow?.document.querySelectorAll(".ink-reader-toggle").forEach(node => node.remove());
    }
  }

  activeReader() {
    const win = Services.wm.getMostRecentWindow(null);
    if (win?.reader?._iframe?.isConnected && !win.reader.tabID) return win.reader;
    const main = win?.Zotero_Tabs ? win : Zotero.getMainWindow();
    return main ? Zotero.Reader.getByTabID(main.Zotero_Tabs?.selectedID) : null;
  }

  toolbarButton(reader, doc) {
    const button = doc.createElement("button");
    button.className = "toolbar-button ink-reader-toggle";
    button.title = "手写笔记";
    button.setAttribute("aria-label", "手写笔记");
    button.setAttribute("aria-pressed", String(this.shown));
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    const shape = doc.createElementNS(svg.namespaceURI, "path");
    shape.setAttribute("d", "M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6 M10 14l1-4 8-8 3 3-8 8-4 1z M17 4l3 3");
    shape.setAttribute("fill", "none");
    shape.setAttribute("stroke", "currentColor");
    shape.setAttribute("stroke-width", "1.7");
    shape.setAttribute("stroke-linecap", "round");
    shape.setAttribute("stroke-linejoin", "round");
    svg.append(shape);
    button.append(svg);
    button.addEventListener("click", () => {
      this.shown = !this.shown;
      this.refresh(reader);
    });
    return button;
  }

  refresh(forReader) {
    if (!this.running) return;
    try {
      let reader = forReader || this.activeReader();
      if (reader?.type !== "pdf" || !reader._iframe?.isConnected) reader = null;
      const doc = reader?._iframeWindow?.document;
      if (doc) {
        const end = doc.querySelector(".toolbar > .end");
        let button = doc.querySelector(".ink-reader-toggle");
        if (!button && end) {
          // A reader already open when the plugin is enabled has rendered its toolbar.
          button = this.toolbarButton(reader, doc);
          button.classList.add("ink-reader-fallback");
          end.prepend(button);
        }
        button?.setAttribute("aria-pressed", String(this.shown));
      }
      if (this.pane && (this.pane.reader !== reader || !this.shown)) this.removePane();
      const view = this.pdfView(reader);
      const viewer = view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
      this.watchScroll(reader, this.shown || this.pairing ? viewer?.container : null);
      const context = this.publishContext(reader, view);
      if (!this.pane && this.shown && reader && context) this.mount(reader);
      if (this.pane && context) {
        const {lock} = this.pane;
        lock.textContent = context.locked ? "解锁第 " + context.pageLabel + " 页" : "锁定本页";
        lock.setAttribute("aria-pressed", String(context.locked));
        if (this.pane.drawerKind === 'pages' && !this.pane.drawer.hidden) this.refreshAccountStatus(context);
      }
      this.lastError = null;
    } catch (error) {
      if (this.lastError !== String(error)) this.log(error);
      this.lastError = String(error);
    }
  }

  pdfView(reader) {
    const internal = reader?._internalReader;
    return internal?._state.primary === false ? internal._secondaryView : internal?._primaryView;
  }

  watchScroll(reader, container) {
    if (container === this.scrollContainer) return;
    this.unwatchScroll?.();
    this.scrollContainer = container;
    if (!container) return;
    const win = container.ownerDocument.defaultView;
    let frame = null;
    const onScroll = () => {
      if (frame !== null || this.lockedPages.has(reader)) return;
      frame = win.requestAnimationFrame(() => {
        frame = null;
        if (reader === this.activeReader()) this.publishContext(reader, this.pdfView(reader));
      });
    };
    container.addEventListener("scroll", onScroll, {passive:true});
    this.unwatchScroll = () => {
      container.removeEventListener("scroll", onScroll);
      if (frame !== null) win.cancelAnimationFrame(frame);
      this.unwatchScroll = null;
      this.scrollContainer = null;
    };
  }

  publishContext(reader, view) {
    const context = reader ? this.pageContext(reader, view) : null;
    const signature = JSON.stringify(context);
    if (signature !== this.previousContext) {
      this.previousContext = signature;
      this.selectPage(context);
    }
    return context;
  }

  // PDF.js updates the logical viewport and the CSS box separately. An
  // attached div can temporarily be only its border. Never calibrate a page
  // from that box: the first measurement is retained alongside its strokes.
  pageRect(pageView) {
    const div = pageView?.div, viewport = pageView?.viewport;
    if (!div?.isConnected || !Number.isFinite(viewport?.width) || !(viewport.width > 0)
        || !Number.isFinite(viewport.height) || !(viewport.height > 0)) return null;
    const rect = div.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    // PDF.js floors each content dimension in units of --scale-round-*
    // (fractional output scales). clientWidth/clientHeight omit CSS borders.
    const width = div.clientWidth ?? rect.width, height = div.clientHeight ?? rect.height;
    const roundX = parseFloat(div.style?.getPropertyValue("--scale-round-x")) || 1;
    const roundY = parseFloat(div.style?.getPropertyValue("--scale-round-y")) || 1;
    if (!(width > 0 && height > 0) || Math.abs(width - viewport.width) > roundX + 1
        || Math.abs(height - viewport.height) > roundY + 1) return null;
    return rect;
  }

  pageLayers(reader, viewer, currentIndex, view, item) {
    if (!viewer?.container.clientHeight || !viewer.pagesCount) return [];
    const pane = this.pane?.reader === reader ? this.pane : null;
    const sheet = pane?.iframe.contentDocument?.getElementById("sheet");
    // Both frames have their own toolbar and viewport. mozInnerScreenY gives
    // their origins in the same screen CSS pixels, including nested frames.
    const anchor = sheet?.clientHeight ? sheet : viewer.container;
    const anchorY = anchor.ownerDocument.defaultView.mozInnerScreenY + anchor.getBoundingClientRect().top;
    const paneHeight = anchor.clientHeight;
    const anchorBottom = anchorY + paneHeight;
    const paneWidth = sheet?.clientWidth || this.preferredWidth;
    const visible = viewer._getVisiblePages().views.map(page => page.id - 1);
    const indices = new Set();
    // Strokes belong to their starting page. Load a neighbor on both sides so
    // a stroke extending past a page edge keeps its tail after a page switch.
    for (const index of [currentIndex, ...visible]) {
      for (let i = Math.max(0, index - 1); i <= Math.min(viewer.pagesCount - 1, index + 1); i++) indices.add(i);
    }
    return this.describeLayers(viewer, view, item, indices, anchorY, paneWidth, paneHeight, anchorY, anchorBottom);
  }

  // Range coordinates are relative to the current PDF page, in page widths.
  // Each editor has its own pan and zoom. Measuring here does not scroll the
  // reader or change the context sent to another editor.
  canvasLayers(context, range) {
    if (!context || !range || range.pageId !== context.pageId ||
        !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.to <= range.from) return null;
    const reader = this.activeReader();
    const item = reader && Zotero.Items.get(reader.itemID);
    if (item?.libraryID !== context.libraryID || item?.key !== context.attachmentKey) return null;
    if (context.locked) return context.layers;
    const view = this.pdfView(reader);
    const viewer = view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
    const pageView = viewer?.getPageView(context.pageIndex);
    const paper = pageView?.div;
    if (!viewer || context.pageIndex >= viewer.pagesCount) return null;
    if (context.virtualColumn) {
      return this.virtualLayers(context, range, viewer, view);
    }
    if (!paper?.isConnected || (!context.independent && viewer.currentPageNumber !== context.pageIndex + 1)) return null;
    const rect = this.pageRect(pageView);
    if (!rect || !context.scroll || Math.abs(context.scroll.pageWidth - rect.width) > 0.5) return null;

    const screenY = paper.ownerDocument.defaultView.mozInnerScreenY;
    const top = rect.top + rect.width * range.from;
    const bottom = rect.top + rect.width * range.to;
    const anchorY = screenY + rect.top + rect.width * context.scroll.top;
    const indices = this.pagesIntersecting(viewer, top, bottom);
    const extra = this.describeLayers(viewer, view, item, indices, anchorY, context.scroll.paneWidth, context.scroll.paneHeight,
      screenY + top, screenY + bottom);
    const combined = new Map(context.layers.map(layer => [layer.pageIndex, layer]));
    for (const layer of extra) {
      if (!combined.has(layer.pageIndex)) combined.set(layer.pageIndex, layer);
    }
    return [...combined.values()].sort((a, b) => a.pageIndex - b.pageIndex);
  }

  // An independent web client may turn the whole sheet without moving the
  // desktop reader. The attachment is always resolved from the current reader.
  focusPage(context, index, independent = true) {
    const reader = this.activeReader();
    const item = reader && Zotero.Items.get(reader.itemID);
    if (item?.libraryID !== context.libraryID || item?.key !== context.attachmentKey || !context.scroll) return null;
    const view = this.pdfView(reader);
    const viewer = view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
    if (!viewer || index < 0 || index >= viewer.pagesCount) return null;
    const pv = viewer.getPageView(index);
    const rect = this.pageRect(pv);
    const virtualColumn = !pv?.div?.isConnected || viewer.scrollMode !== 0 || viewer.spreadMode !== 0;
    const width = rect?.width || (virtualColumn && pv?.viewport?.width);
    if (!(width > 0) || !Number.isFinite(width)) return null;
    const pageId = context.libraryID + '.' + context.attachmentKey + '.' + index;
    const offset = independent ? 0 : context.scroll.top;
    const focused = {...context, independent, virtualColumn, pageIndex:index, pageId, layers:[],
      pageLabel:String(view._getPageLabel?.(index) || index + 1),
      scroll:{...context.scroll, top:offset, pageWidth:width}};
    const range = {pageId, from:offset, to:offset + Math.max(1,(context.scroll.paneHeight || width) / width)};
    focused.layers = (virtualColumn ? this.virtualLayers(focused,range,viewer,view)
      : this.canvasLayers(focused,range)) || [];
    const primary = focused.layers.find(layer => layer.pageIndex === index);
    return primary ? {...focused, scroll:primary.scroll} : null;
  }

  // PDF.js can detach offscreen page nodes in single-page mode. Lay out
  // their viewport dimensions in a column for the independently browsing client.
  virtualLayers(context, range, viewer, view) {
    const rows = [];
    let y = 0;
    for (let index = 0; index < viewer.pagesCount; index++) {
      const size = viewer.getPageView(index)?.viewport;
      if (!Number.isFinite(size?.width) || !(size.width > 0) || !Number.isFinite(size.height) || !(size.height > 0)) return null;
      rows.push({index, y, width:size.width, height:size.height});
      y += size.height + 4;
    }
    const ref = rows[context.pageIndex];
    const top = ref.y + range.from * ref.width, bottom = ref.y + range.to * ref.width;
    const indices = new Set([context.pageIndex]);
    for (const row of rows) {
      if (row.y + row.height >= top && row.y <= bottom) {
        for (let i=Math.max(0,row.index-1); i<=Math.min(rows.length-1,row.index+1); i++) indices.add(i);
      }
    }
    if (top < 0) indices.add(0);
    if (bottom > y - 4) indices.add(rows.length - 1);
    for (const bound of this.getInkBounds?.(context.libraryID,context.attachmentKey) || []) {
      const row = rows[bound.pageIndex];
      if (!row) continue;
      const scale = (row.width * bound.referenceWidthRatio || context.scroll.paneWidth) / 800;
      if (row.y + bound.maxY * scale >= top && row.y + bound.minY * scale <= bottom) indices.add(row.index);
    }
    return [...indices].sort((a,b) => a-b).map(index => {
      const row = rows[index];
      return {pageIndex:index, pageLabel:String(view._getPageLabel?.(index) || index+1), height:row.height/row.width,
        scroll:{...context.scroll, top:(ref.y + context.scroll.top*ref.width-row.y)/row.width, pageWidth:row.width}};
    });
  }

  pagesIntersecting(viewer, top, bottom) {
    const count = viewer.pagesCount;
    const indices = new Set();
    const rects = new Map();
    const rectAt = index => {
      if (!rects.has(index)) {
        rects.set(index, this.pageRect(viewer.getPageView(index)));
      }
      return rects.get(index);
    };
    // In a single continuous column, both page tops and bottoms are
    // monotonic even in mixed-size PDFs. Most pans inspect O(log N + visible)
    // rectangles. Spreads and wrapped rows can have overlapping Y ranges.
    if (viewer.scrollMode === 0 && viewer.spreadMode === 0) {
      let low = 0;
      let high = count;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const rect = rectAt(mid);
        if (!rect || !rect.height) break;
        if (rect.bottom < top) low = mid + 1;
        else high = mid;
      }
      if (low === high) {
        // Always return adjacent edges in gaps, and the end page if the
        // viewport has moved entirely above or below the document.
        for (let index = Math.max(0, low - 1); index < count; index++) {
          const rect = rectAt(index);
          if (!rect?.height) continue;
          indices.add(index);
          if (rect.top > bottom) break;
        }
        return indices;
      }
    }

    let above = -1, below = -1;
    let aboveEdge = -Infinity, belowEdge = Infinity;
    for (let index = 0; index < count; index++) {
      const rect = rectAt(index);
      if (!rect?.height) continue;
      if (rect.bottom < top) {
        if (rect.bottom > aboveEdge) { above = index; aboveEdge = rect.bottom; }
      } else if (rect.top > bottom) {
        if (rect.top < belowEdge) { below = index; belowEdge = rect.top; }
      } else indices.add(index);
    }
    if (above >= 0) indices.add(above);
    if (below >= 0) indices.add(below);
    return indices;
  }

  describeLayers(viewer, view, item, indices, anchorY, paneWidth, paneHeight, top, bottom) {
    // Older notebooks may have handwriting several page heights beyond its
    // owner. Use actual stroke bounds to include those owners when scrolling.
    for (const bound of this.getInkBounds?.(item.libraryID, item.key) || []) {
      if (indices.has(bound.pageIndex) || bound.pageIndex >= viewer.pagesCount) continue;
      const pageView = viewer.getPageView(bound.pageIndex);
      const viewport = pageView?.viewport;
      if (bound.referenceWidthRatio > 0 && viewport?.width > 0 && bound.minY >= 0
          && bound.maxY * bound.referenceWidthRatio / 800 <= viewport.height / viewport.width) continue;
      const rect = this.pageRect(pageView);
      if (!rect) continue;
      const paper = pageView.div;
      const scale = rect.width * (bound.referenceWidthRatio || paneWidth / rect.width) / 800;
      if (bound.minY >= 0 && bound.maxY * scale <= rect.height) continue;
      const paperY = paper.ownerDocument.defaultView.mozInnerScreenY + rect.top;
      if (paperY + bound.maxY * scale >= top && paperY + bound.minY * scale <= bottom) indices.add(bound.pageIndex);
    }
    const layers = [];
    for (const pageIndex of [...indices].sort((a, b) => a - b)) {
      const pv = viewer.getPageView(pageIndex);
      const rect = this.pageRect(pv);
      if (!rect) continue;
      const page = pv.div;
      const pageY = page.ownerDocument.defaultView.mozInnerScreenY + rect.top;
      layers.push({
        pageIndex,
        pageLabel: String(view?._getPageLabel?.(pageIndex) || pageIndex + 1),
        height: rect.height / rect.width,
        scroll: {top: (anchorY - pageY) / rect.width, pageWidth: rect.width, paneWidth, paneHeight}
      });
    }
    return layers;
  }

  pageContext(reader, view = this.pdfView(reader)) {
    const pinned = this.lockedPages.get(reader);
    if (pinned) return pinned;
    const state = reader._internalReader?._state;
    const stats = state && (state.primary === false ? state.secondaryViewStats : state.primaryViewStats);
    const viewer = view?._iframeWindow?.PDFViewerApplication?.pdfViewer;
    // PDF.js updates its current page during scrolling; the reader's toolbar
    // statistics can follow a frame later at a page boundary.
    const pageIndex = viewer?.pagesCount ? viewer.currentPageNumber - 1 : stats?.pageIndex;
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return null;
    const item = Zotero.Items.get(reader.itemID);
    if (!item) return null;
    const parent = item.parentItem;
    const layers = this.pageLayers(reader, viewer, pageIndex, view, item);
    const current = layers.find(layer => layer.pageIndex === pageIndex);
    if (!current) return null;
    const first = viewer.getPageView(0);
    // Detached pages in single-page mode have PDF.js dimensions but no DOM
    // rectangle. A mounted page whose layout is inconsistent cannot be a base.
    const firstViewport = first?.viewport;
    const baseWidth = first?.div?.isConnected ? this.pageRect(first)?.width :
      (Number.isFinite(firstViewport?.height) && firstViewport.height > 0 ? firstViewport.width : null);
    return {
      libraryID: item.libraryID, attachmentKey: item.key,
      pageIndex, pageLabel: String((stats?.pageIndex === pageIndex ? stats.pageLabel : view?._getPageLabel?.(pageIndex)) || pageIndex + 1),
      title: (parent || item).getDisplayTitle() || item.getField("title") || item.key,
      locked: false, scroll: current?.scroll || null, layers, pageCount: viewer?.pagesCount || 0,
      stackForWeb:!!viewer && (viewer.scrollMode !== 0 || viewer.spreadMode !== 0),
      paperBaseWidth:Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : current.scroll.pageWidth
    };
  }

  element(doc, tag, text) {
    const el = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (text) el.textContent = text;
    return el;
  }

  control(doc, label, handler) {
    const button = this.element(doc, "button", label);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
  }

  mount(reader) {
    const browser = reader._iframe;
    const host = browser.parentElement;
    const doc = browser.ownerDocument;
    const sheet = this.element(doc, "link");
    sheet.rel = "stylesheet";
    sheet.href = this.rootURI + "reader.css";
    doc.documentElement.append(sheet);

    const splitter = this.element(doc, "div");
    splitter.className = "ink-reader-splitter";
    splitter.setAttribute("role", "separator");
    splitter.setAttribute("aria-orientation", "vertical");
    splitter.setAttribute("aria-label", "调整手写区宽度");
    splitter.tabIndex = 0;
    const panel = this.element(doc, "section");
    panel.className = "ink-reader-panel";
    panel.setAttribute("aria-label", "手写笔记");
    const bar = this.element(doc, "div");
    bar.className = "ink-reader-controls";
    const pages = this.control(doc, "手写页", () => this.showPages());
    const lock = this.control(doc, "锁定本页", () => {
      const context = this.pageContext(reader);
      if (!context) return;
      if (context.locked) this.lockedPages.delete(reader);
      else this.lockedPages.set(reader, {...context, locked: true});
      this.refresh(reader);
    });
    const pair = this.control(doc, "连接平板", () => this.showPairing());
    const close = this.control(doc, "×", () => {
      this.shown = false;
      this.refresh(reader);
    });
    close.title = "折叠手写区";
    close.setAttribute("aria-label", close.title);
    bar.append(pages, lock, pair, close);
    const drawer = this.element(doc, "div");
    drawer.className = "ink-reader-drawer";
    drawer.hidden = true;
    const iframe = this.element(doc, "iframe");
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.title = "手写画布";
    panel.append(bar, drawer, iframe);
    // Insert siblings. Moving Zotero's browser node would reload the open PDF.
    const style = host.style;
    const original = ["display", "flex-direction", "min-width"].map(key =>
      [key, style.getPropertyValue(key), style.getPropertyPriority(key)]);
    style.setProperty("display", "flex");
    style.setProperty("flex-direction", "row");
    style.setProperty("min-width", "0");
    browser.classList.add("ink-reader-pdf");
    browser.after(splitter, panel);
    this.pane = {reader, host, original, panel, sheet, splitter, lock, pages, pair, drawer, iframe, browser};
    this.resize(this.preferredWidth);
    this.installResize(splitter);
    if (this.pairing) pair.textContent = "平板连接";
    this.pane.unbind = this.bindEditor(iframe);
    iframe.src = this.rootURI + "web/index.html#desktop";
  }

  resize(width) {
    const {host, panel, splitter} = this.pane;
    const total = host.clientWidth || 800;
    const min = Math.min(245, Math.round(total * 0.45));
    const max = Math.max(min, total - Math.min(230, Math.round(total * 0.4)));
    const actual = Math.max(min, Math.min(max, width));
    panel.style.width = actual + "px";
    splitter.setAttribute("aria-valuenow", String(actual));
    return actual;
  }

  installResize(splitter) {
    let drag = null;
    const save = width => {
      this.preferredWidth = Math.round(width);
      Zotero.Prefs.set("paperink.paneWidth", this.preferredWidth);
    };
    splitter.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      drag = {x: event.clientX, width: this.pane.panel.clientWidth};
      splitter.setPointerCapture(event.pointerId);
    });
    splitter.addEventListener("pointermove", event => {
      if (drag) this.resize(drag.width + drag.x - event.clientX);
    });
    splitter.addEventListener("lostpointercapture", () => {
      if (drag && this.pane) save(this.pane.panel.clientWidth);
      drag = null;
    });
    splitter.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      save(this.resize(this.pane.panel.clientWidth + (event.key === "ArrowLeft" ? 24 : -24)));
    });
  }

  removePane() {
    const pane = this.pane;
    if (!pane) return;
    this.pane = null;
    pane.unbind?.();
    pane.panel.remove();
    pane.splitter.remove();
    pane.browser.classList.remove("ink-reader-pdf");
    for (const [key, value, priority] of pane.original) pane.host.style.setProperty(key, value, priority);
    pane.sheet.remove();
  }

  toggleDrawer(kind) {
    const pane = this.pane;
    if (!pane) return null;
    const drawer = pane.drawer;
    drawer.replaceChildren();
    const hide = !drawer.hidden && pane.drawerKind === kind;
    pane.drawerKind = hide ? null : kind;
    drawer.hidden = hide;
    return hide ? null : pane;
  }

  async showPages() {
    const pane = this.toggleDrawer("pages");
    if (!pane) return;
    const {reader, drawer} = pane;
    const context = this.pageContext(reader);
    if (!context) return;
    drawer.textContent = "正在读取手写页…";
    try {
      const pages = await this.getPages(context.libraryID, context.attachmentKey);
      if (this.pane !== pane || pane.drawerKind !== "pages") return;
      drawer.replaceChildren();
      if (!pages.length) drawer.textContent = "这篇 PDF 还没有手写页。";
      for (const {pageIndex, pageLabel} of pages) {
        drawer.append(this.control(drawer.ownerDocument, "第 " + (pageLabel || pageIndex + 1) + " 页", async () => {
          try {
            this.lockedPages.delete(reader);
            await reader.navigate({pageIndex});
            drawer.hidden = true;
            this.refresh(reader);
          } catch (error) { drawer.textContent = "无法跳转页码：" + error; }
        }));
      }
      if (this.accountStatus) {
        const line = this.element(drawer.ownerDocument, "p");
        pane.accountMessage = this.element(drawer.ownerDocument, "span");
        pane.retrySync = this.control(drawer.ownerDocument, "重试", () => this.retryAccountSync());
        line.append(pane.accountMessage, pane.retrySync);
        drawer.append(line);
        this.refreshAccountStatus(context);
      }
    } catch (error) { drawer.textContent = "读取手写页失败：" + error; }
  }

  refreshAccountStatus(context) {
    const pane = this.pane;
    if (!pane?.accountMessage?.isConnected) return;
    const status = this.accountStatus(context.libraryID);
    let message = "个人文库 · 笔迹随 Zotero 数据同步";
    if (!status) message = "群组文库 · 笔迹仅保存在本机";
    else if (status.lastError) message = "笔迹已保存在本机，同步笔记尚未就绪。";
    else if (status.pending) message = "正在整理 Zotero 同步笔记…";
    if (pane.accountMessage.textContent !== message) pane.accountMessage.textContent = message;
    pane.retrySync.hidden = !status?.lastError;
  }

  async showPairing() {
    if (this.pairPending) return;
    const pane = this.toggleDrawer("pair");
    if (!pane) return;
    const {drawer, pair} = pane;
    const doc = drawer.ownerDocument;
    drawer.textContent = "正在开启局域网连接…";
    try {
      if (!this.pairing) {
        this.pairPending = true;
        this.pairing = await this.startPairing();
      }
      if (this.pane !== pane || pane.drawerKind !== "pair") return;
      pair.textContent = "平板连接";
      const guidance = this.element(doc, "p", "平板连接同一局域网后，扫码或输入链接。");
      const qr = this.element(doc, "img");
      qr.src = this.pairing.qr;
      qr.alt = "平板配对二维码";
      const address = this.element(doc, "input");
      address.type = "text";
      address.readOnly = true;
      address.value = this.pairing.url;
      address.setAttribute("aria-label", "平板连接地址");
      address.addEventListener("focus", () => address.select());
      const networks = this.pairing.networks || [];
      const network = this.element(doc, "select");
      network.setAttribute("aria-label", "平板连接网络");
      for (const entry of networks) {
        network.append(this.element(doc, "option", entry.label));
      }
      network.addEventListener("change", () => {
        const entry = networks[network.selectedIndex];
        qr.src = entry.qr;
        address.value = entry.url;
      });
      const copy = this.control(doc, "复制链接", () => {
        Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(address.value);
        copy.textContent = "已复制";
      });
      const disconnect = this.control(doc, "关闭连接", async () => {
        disconnect.disabled = true;
        try {
          await this.stopPairing();
          this.pairing = null;
          drawer.hidden = true;
          pair.textContent = "连接平板";
        } catch (error) { drawer.textContent = "关闭连接失败：" + error; }
      });
      drawer.replaceChildren(guidance, ...(networks.length > 1 ? [network] : []), qr, address, copy, disconnect);
    } catch (error) {
      drawer.textContent = "无法开启平板连接：" + error;
      this.log(error);
    } finally { this.pairPending = false; }
  }
};
