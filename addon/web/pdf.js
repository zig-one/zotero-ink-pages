// Paired browsers paint authenticated page images below the editor's two ink
// canvases. Ink and paper take their rectangles from the same camera.
(() => {
  'use strict';
  if (location.hash === '#desktop') return;
  const el = id => document.getElementById(id);
  const sheet = el('sheet'), paper = el('pdf-paper'), toggle = el('pdf-toggle');
  const message = el('pdf-message'), previous = el('pdf-prev'), next = el('pdf-next');
  const follow = el('pdf-follow'), number = el('pdf-number');
  let attachment = '', pageIndex = -1, count = 0, open = true, connected = true;
  // Restore the switch before the first scene can schedule a page download.
  try { open = sessionStorage.getItem('ink-pdf-hidden') !== '1'; } catch {}
  let wanted = [];
  // Only one image transfer competes with state/ink traffic. Supply a small
  // raster immediately and sharpen after the camera and pen have settled.
  const widths = [384, 768, 1200, 1800];
  const settleTime = 550;
  let inFlight = null, timer = null, wakeAt = Infinity, lastMotion = 0, preferCssUntil = 0;
  let lastFocus, stepTarget = null, focusChangedAt = -Infinity, previewAfter = 0;
  const entries = new Map();
  const contacts = new Set();

  function dispose(entry) {
    entry.controller?.abort();
    entry.paper.remove();
    if (entry.url) URL.revokeObjectURL(entry.url);
    entries.delete(entry.index);
  }

  function clear() {
    wanted = [];
    clearTimeout(timer);
    wakeAt = Infinity;
    lastFocus = undefined;
    stepTarget = null;
    focusChangedAt = -Infinity;
    previewAfter = 0;
    for (const entry of entries.values()) dispose(entry);
    message.hidden = true;
  }

  function getEntry(index) {
    let entry = entries.get(index);
    if (entry) return entry;
    const page = document.createElement('div');
    page.className = 'pdf-sheet';

    paper.append(page);
    entry = {index, paper:page, lastSeen:0, width:0, cssWidth:0, cssHeight:0, controller:null, url:null, error:false};
    entries.set(index, entry);
    return entry;
  }

  function showErrors() {
    const errors = wanted.filter(entry => entry.error);
    message.hidden = !errors.length;
    if (errors.length) message.querySelector('span').textContent = 'PDF 第 ' + (errors[0].index + 1) + ' 页载入失败';
  }

  async function load(entry, width) {
    const controller = new AbortController();
    const signal = controller.signal;
    entry.controller = controller;
    inFlight = entry;
    let newURL;
    try {
      let result, elapsed;
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) return;
        try {
          const started = performance.now();
          result = await window.inkBridge.fetchPdfPage(attachment, entry.index, signal, width);
          elapsed = performance.now() - started;
          break;
        } catch (error) {
          if (signal.aborted || attempt >= 3 || ![409,429].includes(error.status)) throw error;
          await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)));
        }
      }
      if (signal.aborted) return;
      // End-to-end latency includes time spent rendering on the computer.
      if ((elapsed >= 500 || result.image.size >= 16384) && result.image.size / Math.max(1, elapsed) < 256) {
        preferCssUntil = performance.now() + 30000;
      }

      // Decode offscreen so a failed or aborted refinement leaves the
      // previously displayed paper under the ink.
      const image = document.createElement('img');
      image.dataset.page = String(entry.index + 1);
      image.alt = 'PDF 第 ' + (entry.index + 1) + ' 页';
      image.draggable = false;
      newURL = URL.createObjectURL(result.image);
      image.src = newURL;
      await image.decode();
      if (signal.aborted) return;
      entry.paper.replaceChildren(image);
      if (entry.url) URL.revokeObjectURL(entry.url);
      entry.url = newURL;
      newURL = null;
      entry.width = width;
    } catch {
      if (!signal.aborted) entry.error = true;
    } finally {
      if (newURL) URL.revokeObjectURL(newURL);
      entry.controller = null;
      inFlight = null;
      showErrors();
      pump();
    }
  }

  function detailWidth(entry) {
    const economical = performance.now() < preferCssUntil || navigator.connection?.saveData;
    const density = economical ? 1 : Math.min(2, window.devicePixelRatio || 1);
    // Server bounds are width × (width * 3000 / 1800). Tall pages need
    // enough vertical resolution even when their projected width is small.
    const needed = Math.max(entry.cssWidth, entry.cssHeight * 0.6) * density;
    return widths.find(w => w >= needed * 0.9) || widths[widths.length - 1];
  }

  function wakeAtTime(at) {
    if (wakeAt <= at) return;
    clearTimeout(timer);
    wakeAt = at;
    timer = setTimeout(() => { wakeAt = Infinity; pump(); }, Math.max(0, Math.ceil(at - performance.now())));
  }

  function pump() {
    if (!open || !connected) return;
    const missing = wanted.find(entry => !entry.width && !entry.error);
    if (inFlight) {
      // A new blank page has priority over extra pixels for another page.
      if (missing && inFlight.width) inFlight.controller.abort();
      return;
    }
    if (missing) {
      if (performance.now() < previewAfter) wakeAtTime(previewAfter);
      else load(missing, widths[0]);
      return;
    }
    const refine = wanted.find(entry => !entry.error && entry.width && entry.width < detailWidth(entry));
    if (!refine || contacts.size) return;
    if (performance.now() < lastMotion + settleTime) wakeAtTime(lastMotion + settleTime);
    else load(refine, detailWidth(refine));
  }

  function moving() { lastMotion = performance.now(); }
  // Loading a missing page is still useful while the pen is down. Starting
  // the optional detail pass can wait until the stroke/gesture is complete.
  sheet.addEventListener('pointerdown', e => { contacts.add(e.pointerId); moving(); }, {passive:true});
  function release(e) {
    if (contacts.delete(e.pointerId)) { moving(); pump(); }
  }
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', () => { contacts.clear(); moving(); pump(); });
  sheet.addEventListener('wheel', moving, {passive:true});

  function render(scene) {
    const key = scene.attachment || '';
    if (key !== attachment) {
      clear();
      attachment = key;
    }
    pageIndex = scene.pageIndex;
    count = scene.pageCount;
    number.textContent = key && pageIndex >= 0 ? '第 ' + (pageIndex + 1) + ' / ' + (count || '…') + ' 页' : '';
    previous.disabled = !key || !connected || scene.locked || pageIndex <= 0;
    next.disabled = !key || !connected || scene.locked || pageIndex < 0 || pageIndex + 1 >= count;
    follow.disabled = !key || !connected;
    follow.setAttribute('aria-pressed', String(!!scene.following));
    if (!open || !connected || !key) return;
    const w = sheet.clientWidth, h = sheet.clientHeight;
    const visible = new Set();
    wanted = [];
    for (const frame of scene.frames) {
      const {index,left,top,width,height} = frame;
      if (!(width > 0 && height > 0) || left >= w || left + width <= 0 || top >= h || top + height <= 0) continue;
      visible.add(index);
      const entry = getEntry(index);
      entry.lastSeen = performance.now();
      const box = entry.paper;
      if (box.hidden || entry.cssWidth !== width || entry.cssHeight !== height ||
          entry.left !== left || entry.top !== top) {
        moving();
        entry.cssWidth = width;
        entry.cssHeight = height;
        entry.left = left;
        entry.top = top;
        box.hidden = false;
        box.style.width = width + 'px';
        box.style.height = height + 'px';
        box.style.transform = 'translate(' + left + 'px,' + top + 'px)';
      }
      wanted.push(entry);
    }
    wanted.sort((a,b) => Math.abs(a.index - pageIndex) - Math.abs(b.index - pageIndex));

    const focus = wanted[0]?.index;
    if (focus !== undefined && focus !== lastFocus) {
      // Skip transient pages while a fast fling is traversing the paper stack.
      const now = performance.now();
      previewAfter = focus !== stepTarget && now - focusChangedAt < 150 ? now + 100 : 0;
      if (focus === stepTarget) stepTarget = null;
      focusChangedAt = now;
      lastFocus = focus;
    }

    // Keep up to four offscreen images to make panning back across a seam cheap.
    const hidden = [];
    for (const entry of entries.values()) {
      if (visible.has(entry.index)) continue;
      entry.paper.hidden = true;
      entry.controller?.abort();
      if (entry.url) hidden.push(entry);
      else dispose(entry);
    }
    hidden.sort((a,b) => b.lastSeen - a.lastSeen).slice(4).forEach(dispose);
    showErrors();
    pump();
  }

  function step(target) {
    stepTarget = target;
    window.dispatchEvent(new CustomEvent('ink-paper-step', {detail:{pageIndex:target}}));
  }
  previous.onclick = () => step(pageIndex - 1);
  next.onclick = () => step(pageIndex + 1);
  follow.onclick = () => window.dispatchEvent(new Event('ink-paper-follow'));
  toggle.onclick = () => {
    open = !open;
    try { sessionStorage.setItem('ink-pdf-hidden', open ? '0' : '1'); } catch {}
    if (!open) clear();
    paper.hidden = !open;
    toggle.setAttribute('aria-pressed', String(open));
    toggle.textContent = open ? '隐藏 PDF' : '显示 PDF';
    window.dispatchEvent(new Event('ink-paper-visibility'));
  };
  message.querySelector('button').onclick = () => {
    for (const entry of wanted) entry.error = false;
    showErrors();
    pump();
  };
  window.addEventListener('ink-pages-pdf-connection', event => {
    connected = event.detail === 'connected';
    if (!connected) {
      clear();
      previous.disabled = next.disabled = follow.disabled = true;
    }
    window.dispatchEvent(new Event('ink-paper-visibility'));
  });
  window.inkPaper = {get visible() { return open; }, render};
  document.body.dataset.webEditor = '';
  previous.disabled = next.disabled = follow.disabled = true;
  el('paper-navigation').hidden = toggle.hidden = false;
  paper.hidden = !open;
  toggle.setAttribute('aria-pressed', String(open));
  toggle.textContent = open ? '隐藏 PDF' : '显示 PDF';
})();
