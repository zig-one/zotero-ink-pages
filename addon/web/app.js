"use strict";

(() => {
  const byId = id => document.getElementById(id);
  const sheet = byId("sheet");
  const paper = byId("ink");
  const input = byId("input");
  const base = paper.getContext("2d");
  const overlay = input.getContext("2d");
  const colors = [
    ["#293936", "墨黑"], ["#116958", "青绿"], ["#3965ad", "靛蓝"],
    ["#b3473d", "朱红"], ["#946517", "赭黄"], ["#8356a2", "紫罗兰"]
  ];
  const webPaper = window.inkPaper;
  // The tablet palette selects a tip in CSS pixels at normal pressure.
  // Desktop keeps its existing palette in page-local units.
  const widths = webPaper ? [0.75, 1.5, 2.5, 4] : [2, 4, 7, 11];
  const connectionText = {
    connected: "已连接", connecting: "连接中", disconnected: "连接中断", closed: "会话已关闭"
  };
  let page = { pageId: null, title: "", strokes: [] };
  let connection = "connecting";
  let activeTool = "pen";
  let color = colors[0][0];
  let width = widths[1];
  let logicalWidth = 1;
  let logicalHeight = 1;
  let resolution = 1;
  let view = { x: 0, y: 0, zoom: 1 };
  const rememberedViews = new Map();
  let focusPending = false;
  let requestedViewport = null;

  const history = {undo: [], redo: []};
  const layers = () => page.layers?.length ? page.layers : [page];
  const documentKey = state => state.pageId?.replace(/\.\d+$/, "");

  // World units are shared by both devices. Local pan stays separate from the
  // reader's scroll so that new viewport samples never accumulate rounding error.
  function transform(layer = page) {
    const scroll = layer.scroll;
    if (!(scroll?.pageWidth > 0 && scroll.paneWidth > 0 && Number.isFinite(scroll.top))) {
      return {x: view.x, y: view.y, scale: logicalWidth / 800 * view.zoom};
    }
    // Margin coordinates are the existing file format: x=0 is the gutter.
    // The PDF lives to its left, in negative x. Use one document scale for
    // every page, including sheets with different widths, on all web devices.
    let width = scroll.pageWidth * logicalWidth / scroll.paneWidth;
    let gutter = 0;
    if (webPaper) {
      const reference = page.paperBaseWidth || page.scroll?.pageWidth || scroll.pageWidth;
      const inset = Math.min(16, logicalWidth * 0.04);
      const paperWidth = logicalWidth * (logicalWidth < 560 ? 0.74 : 0.65);
      width = scroll.pageWidth * paperWidth / reference;
      gutter = inset + paperWidth;
    }
    const top = -scroll.top * width;
    const height = layer.height * width;
    const ratio = layer.referenceWidthRatio > 0 ? layer.referenceWidthRatio : scroll.paneWidth / scroll.pageWidth;
    return {
      x:view.x + gutter * view.zoom, y:view.y + top * view.zoom, scale:width * ratio * view.zoom / 800,
      pageWidth:width * view.zoom, height:height * view.zoom
    };
  }

  function layerFrames() {
    return layers().map(layer => ({layer, transform: transform(layer)}));
  }

  // Select the page underneath the pointer. In the gap choose the nearest
  // page edge; in a spread equally close edges favor the active reader page.
  function pageUnderPointer(frames, y) {
    let best = frames.find(frame => frame.layer.pageId === page.pageId) || frames[0];
    if (page.locked) return best;
    let minimum = Infinity;
    for (const frame of frames) {
      const {layer, transform: t} = frame;
      if (!(t.height > 0)) continue;
      const distance = Math.max(t.y - y, y - t.y - t.height, 0);
      if (distance < minimum || (distance === minimum && layer.pageId === page.pageId)) {
        minimum = distance;
        best = frame;
      }
    }
    return best;
  }

  function frozenGesture() {
    return gesture?.frames && gesture.document === documentKey(page);
  }

  function worldPoint(position, t = transform()) {
    return [(position[0] - t.x) / t.scale, (position[1] - t.y) / t.scale];
  }
  const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
  const gesturePoints = new Map();
  let gesture = null;
  let pinch = null;
  let lastPenTime = -Infinity;
  let dirtyBase = true;
  let frame = 0;
  const pending = [];
  let submitting = false;

  function strokeId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }

  function drawStroke(ctx, stroke) {
    const pts = stroke.points;
    if (!pts.length) return;
    const lineWidth = pressure => stroke.width * (0.25 + 1.5 * pressure);
    ctx.strokeStyle = ctx.fillStyle = stroke.color;
    ctx.lineJoin = ctx.lineCap = "round";
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], lineWidth(pts[0][2]) / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1], curr = pts[i];
      ctx.lineWidth = lineWidth((prev[2] + curr[2]) / 2);
      ctx.beginPath();
      ctx.moveTo(prev[0], prev[1]);
      ctx.lineTo(curr[0], curr[1]);
      ctx.stroke();
    }
  }

  function visibleStrokes(layer) {
    const strokes = new Map(layer.strokes.map(s => [s.id, s]));
    for (const entry of pending) {
      if (entry.pageId !== layer.pageId) continue;
      const op = entry.op;
      if (op.type === "add") strokes.set(op.stroke.id, op.stroke);
      if (op.type === "erase") for (const id of op.ids) strokes.delete(id);
    }
    return strokes;
  }

  function clearLayer(ctx) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  function applyTransform(ctx, t) {
    ctx.setTransform(t.scale * resolution, 0, 0, t.scale * resolution,
      t.x * resolution, t.y * resolution);
  }

  function covers(range, from, to) {
    return range?.pageId === page.pageId && range.from <= from && range.to >= to;
  }

  // The reader's visible pages are enough in follow mode. When the camera
  // moves independently, ask for the pages under this client's view. Units
  // are widths of the current PDF page, measured down from its top.
  function syncViewport() {
    if (!window.inkBridge?.setViewport) return;
    const t = transform();
    let next = null;
    if (!page.locked && page.pageId && t.pageWidth > 0) {
      const from = -t.y / t.pageWidth;
      const to = (logicalHeight - t.y) / t.pageWidth;
      const scroll = page.scroll;
      // A tall tablet can see beyond the desktop sheet even at default zoom.
      // Allow a CSS pixel for subpixel differences between the two frame edges.
      const extraHeight = scroll.paneHeight > 0 && (
        from < scroll.top - 1 / t.pageWidth ||
        to > scroll.top + scroll.paneHeight / scroll.pageWidth + 1 / t.pageWidth
      );
      if (view.y !== 0 || view.zoom !== 1 || extraHeight) {
        if (covers(requestedViewport, from, to)) return;
        const margin = (to - from) / 2;
        next = {pageId:page.pageId, from:from - margin, to:to + margin};
      }
    }
    if (!next && !requestedViewport) return;
    requestedViewport = next;
    window.inkBridge.setViewport(next);
    updateStatus();
  }

  function drawPageGuides(frames) {
    base.save();
    base.setTransform(resolution, 0, 0, resolution, 0, 0);
    base.strokeStyle = "#b0c3b7";
    base.fillStyle = "#526b5e";
    base.lineWidth = 1;
    base.font = "11px system-ui, sans-serif";
    const rows = new Map();
    for (const {layer, transform:t} of frames) {
      const y = Math.round(t.y);
      if (!(t.height > 0) || y < 0 || y >= logicalHeight) continue;
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push(layer.pageLabel || layer.pageNumber);
    }
    for (const [y, labels] of rows) {
      base.beginPath();
      base.moveTo(0, y + 0.5);
      base.lineTo(logicalWidth, y + 0.5);
      base.stroke();
      base.fillText("第 " + labels.join("、") + " 页", 8, y + 14);
    }
    base.restore();
  }

  function repaint(redrawBase = false) {
    dirtyBase ||= redrawBase;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const frozen = frozenGesture();
      if (dirtyBase) {
        clearLayer(base);
        const frames = frozen ? gesture.frames : layerFrames();
        if (webPaper) {
          const inView = view.y && !page.locked && frames.length
            ? pageUnderPointer(frames, logicalHeight / 2).layer : page;
          webPaper.render({
            attachment:documentKey(page), pageIndex:inView.pageNumber - 1, pageCount:page.pageCount,
            locked:page.locked || focusPending, following:!page.independent,
            frames:frames.map(({layer,transform:t}) => ({
              index:layer.pageNumber - 1, left:t.x - t.pageWidth, top:t.y, width:t.pageWidth, height:t.height
            }))
          });
        }
        drawPageGuides(frames);
        for (const {layer, transform: t} of frames) {
          applyTransform(base, t);
          const erased = frozen ? gesture.erased?.get(layer.pageId) : null;
          for (const [id, stroke] of visibleStrokes(layer)) {
            if (!erased?.has(id)) drawStroke(base, stroke);
          }
        }
        dirtyBase = false;
      }
      clearLayer(overlay);
      if (frozen && gesture.tool === "pen") {
        applyTransform(overlay, gesture.transform);
        drawStroke(overlay, gesture.stroke);
      }
    });
  }

  function renderView() {
    byId("zoom-reset").textContent = Math.round(view.zoom * 100) + "%";
    const t = frozenGesture() ? gesture.transform : transform();
    const dot = 20 * t.scale;
    sheet.style.backgroundSize = dot + "px " + dot + "px";
    sheet.style.backgroundPosition = (t.x % dot) + "px " + (t.y % dot) + "px";
    syncViewport();
    repaint(true);
  }

  function fitCanvas() {
    const box = sheet.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const ratio = box.width / logicalWidth;
    logicalWidth = box.width;
    logicalHeight = box.height;
    resolution = Math.min(window.devicePixelRatio || 1, 3);
    for (const c of [paper, input]) {
      c.width = Math.round(logicalWidth * resolution);
      c.height = Math.round(logicalHeight * resolution);
    }
    view.x *= ratio;
    view.y *= ratio;
    renderView();
  }

  function zoomAt(nextZoom, screen, world = worldPoint(screen)) {
    view.zoom = clamp(nextZoom, 0.2, 8);
    const t = transform();
    view.x += screen[0] - (world[0] * t.scale + t.x);
    view.y += screen[1] - (world[1] * t.scale + t.y);
    renderView();
  }

  function setTool(tool) {
    activeTool = tool;
    sheet.dataset.tool = tool;
    for (const button of document.querySelectorAll("button[data-tool]"))
      button.setAttribute("aria-pressed", String(button.dataset.tool === tool));
  }

  function setPanel(open) {
    byId("pen-options").hidden = !open;
    byId("styles").setAttribute("aria-expanded", String(open));
  }

  function choice(container, label, render, apply, selected) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(selected));
    const mark = document.createElement("span");
    render(mark);
    button.append(mark);
    button.addEventListener("click", () => {
      for (const b of container.children) b.setAttribute("aria-pressed", String(b === button));
      apply();
      setTool("pen");
    });
    container.append(button);
  }

  for (const [value, label] of colors) {
    choice(byId("colors"), label, s => s.style.setProperty("--swatch", value), () => {
      color = value;
      document.documentElement.style.setProperty("--ink", value);
    }, value === color);
  }
  for (const value of widths) {
    choice(byId("widths"), "粗细 " + value + (webPaper ? " px" : ""),
      s => s.style.setProperty("--width", (webPaper ? value : value/1.7) + "px"),
      () => { width = value; }, value === width);
  }
  for (const button of document.querySelectorAll("button[data-tool]"))
    button.onclick = () => { setTool(button.dataset.tool); setPanel(false); };
  byId("styles").onclick = () => setPanel(byId("pen-options").hidden);
  document.addEventListener("pointerdown", e => {
    if (!e.target.closest("#styles, #pen-options")) setPanel(false);
  });

  function updateStatus() {
    const failed = pending.filter(entry => entry.error);
    const saving = pending.some(entry => !entry.error);
    const ready = connection === "connected";
    const status = byId("status");
    status.dataset.status = failed.length ? "error" : connection;
    const t = transform();
    const loading = requestedViewport && !covers(page.viewport, -t.y / t.pageWidth, (logicalHeight - t.y) / t.pageWidth);
    status.querySelector("b").textContent = failed.length ? "保存失败"
      : saving && ready ? "保存中" : loading && ready ? "正在加载画布" : connectionText[connection];
    byId("undo").disabled = !ready || !historyTarget("undo") || saving || failed.length > 0;
    byId("redo").disabled = !ready || !historyTarget("redo") || saving || failed.length > 0;
    const notice = byId("notice");
    notice.hidden = !failed.length && !["disconnected", "closed"].includes(connection);
    byId("retry").hidden = !failed.length || !ready;
    if (connection === "closed") notice.querySelector("span").textContent = "连接已关闭。请从 Zotero 重新配对。";
    else if (connection === "disconnected") notice.querySelector("span").textContent = "连接已中断，恢复连接后可继续书写。";
    else if (failed.length) notice.querySelector("span").textContent = failed.length + " 个操作尚未保存。" + failed[0].error;
  }

  async function savePending() {
    if (submitting || !pending.length || pending[0].error) return;
    submitting = true;
    try {
      // If a write fails, later operations retain their order until the retry succeeds.
      while (pending.length) {
        const entry = pending[0];
        try {
          await window.inkBridge.submit(entry.pageId, entry.op);
        } catch (err) {
          entry.error = String(err?.message || err);
          break;
        }
        if (pending[0] === entry) pending.shift();
        repaint(true);
      }
    } finally {
      submitting = false;
      repaint(true);
      updateStatus();
    }
  }

  function commit(pageId, op) {
    const entry = { pageId, op, error: "" };
    pending.push(entry);
    updateStatus();
    savePending();
    repaint(true);
  }
  byId("retry").onclick = () => {
    if (pending.length) pending[0].error = "";
    updateStatus();
    savePending();
  };
  function historyTarget(command) {
    const pages = layers();
    const flag = command === "undo" ? "canUndo" : "canRedo";
    const recent = history[command].findLast(group => group.every(id =>
      pages.some(layer => layer.pageId === id && layer[flag])));
    if (recent) return recent;
    const target = pages.find(layer => layer.pageId === page.pageId && layer[flag]) || pages.find(layer => layer[flag]);
    return target && [target.pageId];
  }

  function edit(operations) {
    if (!operations.length) return;
    history.undo.push(operations.map(([id]) => id));
    history.redo.length = 0;
    for (const [id, op] of operations) commit(id, op);
  }

  for (const command of ["undo", "redo"]) {
    byId(command).onclick = () => {
      const group = historyTarget(command);
      if (!group) return;
      const i = history[command].lastIndexOf(group);
      if (i >= 0) history[command].splice(i, 1);
      history[command === "undo" ? "redo" : "undo"].push(group);
      for (const id of group) commit(id, {type: command});
    };
  }

  function screenPoint(e) {
    const b = input.getBoundingClientRect();
    return [e.clientX - b.left, e.clientY - b.top];
  }

  function pressurePoint(e) {
    const xy = worldPoint(screenPoint(e), gesture.transform);
    const pressure = e.pointerType === "pen" && e.pressure > 0 ? clamp(e.pressure, 0, 1) : 0.5;
    // Old high-ratio pages can project one local unit to hundreds of CSS
    // pixels. Keep fine pen movements below a tenth of an input pixel.
    const digits = Math.max(2, Math.min(12, Math.ceil(Math.log10(gesture.transform.scale * 10))));
    return [Number(xy[0].toFixed(digits)), Number(xy[1].toFixed(digits)), Math.round(pressure * 1000) / 1000];
  }

  function distanceToSegment(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const length = dx*dx + dy*dy;
    const t = length ? clamp(((p[0]-a[0])*dx + (p[1]-a[1])*dy) / length, 0, 1) : 0;
    return Math.hypot(p[0] - a[0] - t*dx, p[1] - a[1] - t*dy);
  }

  function eraseAt(position) {
    for (const candidate of gesture.candidates) {
      const {pageId, strokes, transform: t} = candidate;
      const point = worldPoint(position, t);
      const erased = gesture.erased.get(pageId);
      for (const [id, stroke] of strokes) {
        if (erased.has(id)) continue;
        const pts = stroke.points;
        const radius = 8 / t.scale + stroke.width / 2;
        if (pts.some((p, i) => distanceToSegment(point, pts[Math.max(i-1, 0)], p) <= radius)) {
          erased.add(id);
          repaint(true);
        }
      }
    }
  }

  function finishGesture(commitChanges) {
    if (!gesture) return;
    const current = gesture;
    gesture = null;
    if (commitChanges && current.tool === "pen") {
      edit([[current.pageId, {type: "add", stroke: current.stroke}]]);
    } else if (commitChanges && current.tool === "erase") {
      const operations = [];
      for (const [id, strokes] of current.erased) {
        if (strokes.size) operations.push([id, {type: "erase", ids: Array.from(strokes)}]);
      }
      edit(operations);
    }
    renderView();
  }

  function pinchMetrics() {
    const [a, b] = Array.from(gesturePoints.values()).slice(0, 2);
    return {
      center: [(a[0] + b[0])/2, (a[1] + b[1])/2],
      distance: Math.max(1, Math.hypot(a[0]-b[0], a[1]-b[1]))
    };
  }

  input.addEventListener("contextmenu", e => e.preventDefault());
  input.addEventListener("pointerdown", e => {
    if (e.button !== 0 && e.button !== 1 && !(e.pointerType === "pen" && e.button === 5)) return;
    if (e.pointerType === "touch" && (gesture?.pointerType === "pen" || performance.now() - lastPenTime < 450)) return;
    if (e.pointerType === "pen") {
      lastPenTime = performance.now();
      if (gesture?.pointerType === "touch") finishGesture(false);
      gesturePoints.clear();
      pinch = null;
    }
    const position = screenPoint(e);
    if (e.pointerType === "touch" && gesturePoints.size < 2) gesturePoints.set(e.pointerId, position);
    input.setPointerCapture(e.pointerId);
    if (gesturePoints.size === 2) {
      if (!pinch) {
        finishGesture(false);
        const metrics = pinchMetrics();
        pinch = { zoom: view.zoom, world: worldPoint(metrics.center), distance: metrics.distance };
      }
      return;
    }
    if (gesture || pinch) return;
    const tool = e.button === 1 ? "pan" : e.button === 5 ? "erase" : activeTool;
    if (tool !== "pan" && (!page.pageId || focusPending || connection !== "connected")) return;
    if (tool !== "pan" && requestedViewport) {
      const t = transform();
      const y = (position[1] - t.y) / t.pageWidth;
      if (!covers(page.viewport, y, y)) return;
    }
    const frames = layerFrames();
    const owner = pageUnderPointer(frames, position[1]);
    gesture = {
      pageId: owner.layer.pageId, document: documentKey(page), id: e.pointerId,
      pointerType: e.pointerType, tool, position, transform: owner.transform,
      frames: tool === "pan" ? null : frames
    };
    if (tool === "pen") {
      // Convert once using the same frozen transform as the points. After
      // pen-up, the stored width zooms with the page on every client.
      const factor = webPaper ? 1 / owner.transform.scale : owner.layer.penWidthFactor || 1;
      gesture.stroke = {id:strokeId(), color, width:Math.min(100, width * factor),
        widthModel:"view-css-v1", points:[pressurePoint(e)]};
      repaint();
    } else if (tool === "erase") {
      gesture.candidates = frames.map(({layer, transform: t}) => ({
        pageId: layer.pageId, strokes: visibleStrokes(layer), transform: t
      }));
      gesture.erased = new Map(frames.map(({layer}) => [layer.pageId, new Set()]));
      eraseAt(position);
    }
  });

  function addSamples(e) {
    const stroke = gesture.stroke;
    const pts = stroke.points;
    const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
    for (const event of events.length ? events : [e]) {
      const p = pressurePoint(event);
      const last = pts[pts.length - 1];
      if (p[0] === last[0] && p[1] === last[1]) continue;
      if (e.type === "pointerup" && e.pointerType === "pen" && !event.pressure) p[2] = last[2];
      // Keep a long continuous gesture one undoable stroke within the transfer budget.
      if (pts.length >= 12000) {
        for (let i = 1; i < 6000; i++) pts[i] = pts[i * 2];
        pts[6000] = pts[11999];
        pts.length = 6001;
      }
      pts.push(p);
    }
    repaint();
  }

  input.addEventListener("pointermove", e => {
    const pos = screenPoint(e);
    if (gesturePoints.has(e.pointerId)) gesturePoints.set(e.pointerId, pos);
    if (pinch && gesturePoints.size === 2) {
      const metrics = pinchMetrics();
      zoomAt(pinch.zoom * metrics.distance / pinch.distance, metrics.center, pinch.world);
      return;
    }
    if (gesture?.id !== e.pointerId) return;
    if (gesture.tool === "pen") addSamples(e);
    else if (gesture.tool === "erase") eraseAt(pos);
    else {
      view.x += pos[0] - gesture.position[0];
      view.y += pos[1] - gesture.position[1];
      gesture.position = pos;
      renderView();
    }
  });
  function lift(e) {
    if (e.pointerType === "pen") lastPenTime = performance.now();
    gesturePoints.delete(e.pointerId);
    if (gesturePoints.size < 2) pinch = null;
    if (gesture?.id !== e.pointerId) return;
    if (e.type === "pointerup" && gesture.tool === "pen") addSamples(e);
    finishGesture(e.type !== "pointercancel");
  }
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"])
    input.addEventListener(event, lift);

  input.addEventListener("wheel", e => {
    e.preventDefault();
    if (gesture || pinch) return;
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? logicalHeight : 1;
    if (e.ctrlKey || e.metaKey) zoomAt(view.zoom * Math.exp(-e.deltaY * factor / 300), screenPoint(e));
    else {
      view.x -= (e.shiftKey ? e.deltaY : e.deltaX) * factor;
      view.y -= (e.shiftKey ? 0 : e.deltaY) * factor;
      renderView();
    }
  }, { passive: false });
  byId("zoom-in").onclick = () => zoomAt(view.zoom * 1.25, [logicalWidth/2, logicalHeight/2]);
  byId("zoom-out").onclick = () => zoomAt(view.zoom / 1.25, [logicalWidth/2, logicalHeight/2]);
  function centerCanvas() {
    if (webPaper && (page.independent || focusPending)) {
      focusPending = true;
      window.inkBridge.setFocus(null);
    }
    view = {x: 0, y: 0, zoom: 1};
    renderView();
  }
  byId("zoom-reset").onclick = centerCanvas;
  byId("center-canvas").onclick = centerCanvas;
  document.addEventListener("keydown", e => {
    if (e.altKey || e.isComposing || e.target.closest("input,textarea,[contenteditable]")) return;
    const key = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && (key === "z" || key === "y")) {
      e.preventDefault();
      byId(key === "y" || e.shiftKey ? "redo" : "undo").click();
    } else if (!e.ctrlKey && !e.metaKey) {
      if (key === "escape") setPanel(false);
      if (["p", "e", "h"].includes(key)) setTool({p:"pen", e:"erase", h:"pan"}[key]);
    }
  });

  function receiveState(next) {
    if (!next) return;
    const changedPage = next.pageId !== page.pageId;
    focusPending = false;
    const previousDocument = documentKey(page);
    const nextDocument = documentKey(next);
    if (previousDocument !== nextDocument) {
      // Keep one pan/zoom across page boundaries in the same document.
      if (gesture?.tool === "pan") finishGesture(false);
      pinch = null;
      if (previousDocument) rememberedViews.set(previousDocument, { ...view });
      view = { ...(rememberedViews.get(nextDocument) || { x: 0, y: 0, zoom: 1 }) };
    }
    const moved = changedPage || next.scroll?.top !== page.scroll?.top
      || next.scroll?.pageWidth !== page.scroll?.pageWidth || next.scroll?.paneWidth !== page.scroll?.paneWidth
      || next.scroll?.paneHeight !== page.scroll?.paneHeight
      || next.referenceWidthRatio !== page.referenceWidthRatio || next.locked !== page.locked;
    const redraw = next.revision !== page.revision;
    page = { ...next, strokes: next.strokes || [] };
    byId("title").textContent = page.title || "手写笔记";
    byId("title").title = page.title || "";
    byId("page-label").textContent = page.pageId ? "第 " + (page.pageLabel || page.pageNumber) + " 页" : "等待打开 PDF";
    byId("lock-label").hidden = !page.locked;
    if (moved) renderView();
    else if (redraw) repaint(true);
    updateStatus();
  }

  window.addEventListener("ink-paper-step", e => {
    if (!webPaper || page.locked || gesture || !page.pageId) return;
    const index = e.detail?.pageIndex;
    if (!Number.isInteger(index) || index < 0 || index >= page.pageCount) return;
    focusPending = true;
    view = {x:0, y:0, zoom:1};
    requestedViewport = null;
    window.inkBridge.setViewport?.(null);
    window.inkBridge.setFocus({attachment:documentKey(page), pageIndex:index});
    repaint(true);
  });
  window.addEventListener("ink-paper-follow", centerCanvas);
  window.addEventListener("ink-paper-visibility", () => repaint(true));
  new ResizeObserver(fitCanvas).observe(sheet);
  if (window.inkBridge) window.inkBridge.subscribe(receiveState, status => {
    connection = status;
    if (status === "closed") {
      finishGesture(false);
      pending.length = 0;
      receiveState({ pageId: null, strokes: [] });
    }
    updateStatus();
  });
  else {
    connection = "disconnected";
    updateStatus();
  }
})();
