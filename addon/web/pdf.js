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
  let wanted = [];
  let running = 0;
  const entries = new Map();

  function dispose(entry) {
    entry.controller?.abort();
    entry.paper.remove();
    entry.image.removeAttribute('src');
    if (entry.url) URL.revokeObjectURL(entry.url);
    entries.delete(entry.index);
  }

  function clear() {
    wanted = [];
    for (const entry of entries.values()) dispose(entry);
    message.hidden = true;
  }

  function getEntry(index) {
    let entry = entries.get(index);
    if (entry) return entry;
    const page = document.createElement('div');
    page.className = 'pdf-sheet';
    const image = document.createElement('img');
    image.alt = 'PDF 第 ' + (index + 1) + ' 页';
    image.dataset.page = String(index + 1);
    image.draggable = false;
    image.hidden = true;
    page.append(image);
    paper.append(page);
    entry = {index, paper:page, image, lastSeen:0, controller:null, url:null, error:false};
    entries.set(index, entry);
    return entry;
  }

  function showErrors() {
    const errors = wanted.filter(entry => entry.error);
    message.hidden = !errors.length;
    if (errors.length) message.querySelector('span').textContent = 'PDF 第 ' + (errors[0].index + 1) + ' 页载入失败';
  }

  async function load(entry) {
    const controller = new AbortController();
    entry.controller = controller;
    running++;
    try {
      let result;
      for (let attempt = 0; ; attempt++) {
        if (controller.signal.aborted) return;
        try {
          result = await window.inkBridge.fetchPdfPage(attachment, entry.index, controller.signal);
          break;
        } catch (error) {
          if (attempt >= 3 || ![409,429].includes(error.status)) throw error;
          await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)));
        }
      }
      if (controller.signal.aborted || entries.get(entry.index) !== entry) return;
      entry.url = URL.createObjectURL(result.image);
      entry.image.src = entry.url;
      await entry.image.decode();
      if (!controller.signal.aborted) entry.image.hidden = false;
    } catch {
      if (!controller.signal.aborted) {
        entry.error = true;
        if (entry.url) URL.revokeObjectURL(entry.url);
        entry.url = null;
        entry.image.removeAttribute('src');
      }
    } finally {
      entry.controller = null;
      running--;
      showErrors();
      pump();
    }
  }

  function pump() {
    if (!open || !connected) return;
    for (const entry of wanted) {
      if (running >= 2) break;
      if (!entry.url && !entry.controller && !entry.error) load(entry);
    }
  }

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
      box.hidden = false;
      box.style.width = width + 'px';
      box.style.height = height + 'px';
      box.style.transform = 'translate(' + left + 'px,' + top + 'px)';
      wanted.push(entry);
    }
    wanted.sort((a,b) => Math.abs(a.index - pageIndex) - Math.abs(b.index - pageIndex));

    // Keep up to four offscreen images to make panning back across a seam cheap.
    const hidden = [];
    for (const entry of entries.values()) {
      if (visible.has(entry.index)) continue;
      entry.paper.hidden = true;
      if (entry.url && !entry.controller) hidden.push(entry);
      else dispose(entry);
    }
    hidden.sort((a,b) => b.lastSeen - a.lastSeen).slice(4).forEach(dispose);
    showErrors();
    pump();
  }

  function step(target) {
    window.dispatchEvent(new CustomEvent('ink-paper-step', {detail:{pageIndex:target}}));
  }
  previous.onclick = () => step(pageIndex - 1);
  next.onclick = () => step(pageIndex + 1);
  follow.onclick = () => window.dispatchEvent(new Event('ink-paper-follow'));
  toggle.onclick = () => {
    open = !open;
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
  el('paper-navigation').hidden = paper.hidden = toggle.hidden = false;
})();
