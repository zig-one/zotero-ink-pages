// The paired web reader requests page images from the already-open Zotero PDF.
// The editor embedded in Zotero keeps its native PDF reader.
(() => {
  'use strict';
  if (location.hash === '#desktop') return;
  const el = id => document.getElementById(id);
  const pane = el('pdf-pane'), scroll = el('pdf-scroll'), toggle = el('pdf-toggle');
  const primary = el('pdf-current'), before = el('pdf-before'), after = el('pdf-after');
  const message = el('pdf-message');
  let attachment = '', state = null, index = -1, count = 0, follow = true, open = true;
  let generation = 0, controller = new AbortController();
  const images = new Map();
  let layoutFrame = 0;
  function layoutChanged() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      window.dispatchEvent(new Event('ink-pdf-layout'));
    });
  }
  window.inkPdfLayout = () => {
    if (!follow || !open || !state?.pageId || matchMedia('(max-width:640px)').matches) return null;
    const sheetTop = el('sheet').getBoundingClientRect().top;
    const pages = new Map();
    for (const img of [before, primary, after]) {
      if (img.hidden || !img.complete || !img.naturalWidth) continue;
      const {top, width, height} = img.getBoundingClientRect();
      pages.set(Number(img.dataset.page) - 1, {top:top-sheetTop,width,height});
    }
    return pages.size ? pages : null;
  };
  scroll.addEventListener('scroll',layoutChanged,{passive:true});

  function buttons() {
    el('pdf-number').textContent = index < 0 ? '' : '第 ' + (index + 1) + ' / ' + (count || '…') + ' 页';
    el('pdf-prev').disabled = index <= 0;
    el('pdf-next').disabled = index < 0 || index + 1 >= count;
    el('pdf-follow').setAttribute('aria-pressed', String(follow));
    el('pdf-independent').hidden = follow;
    layoutChanged();
  }

  function align() {
    layoutChanged();
    if (!follow || !open || primary.hidden || !state) return;
    const width = primary.getBoundingClientRect().width;
    const y = Number.isFinite(state.scroll?.top) ? state.scroll.top : 0;
    const origin = primary.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    scroll.scrollTop = Math.max(0, origin + y * width);
  }
  new ResizeObserver(align).observe(scroll);

  function hideImage(img) {
    img.removeAttribute('src');
    delete img.dataset.page;
    img.hidden = true;
  }
  function resetCache() {
    generation++;
    controller.abort();
    controller = new AbortController();
    [primary, before, after].forEach(hideImage);
    for (const entry of images.values()) if (entry.url) URL.revokeObjectURL(entry.url);
    images.clear();
    count = 0;
    index = -1;
  }
  async function imageFor(page) {
    if (images.has(page)) return images.get(page).load;
    const entry = {};
    const signal = controller.signal;
    entry.load = window.inkBridge.fetchPdfPage(attachment, page, signal).then(result => {
      if (signal.aborted) throw new DOMException('切换文献', 'AbortError');
      count = result.count;
      entry.url = URL.createObjectURL(result.image);
      return entry.url;
    }).catch(error => {
      if (images.get(page) === entry) images.delete(page);
      throw error;
    });
    images.set(page, entry);
    return entry.load;
  }

  async function showImage(img, page, ticket) {
    if (page < 0 || (count && page >= count)) return;
    let url;
    // Rapid scrolling can briefly fill the desktop renderer with requests for
    // pages that just left the viewport. Retry only while this page is wanted.
    for (let attempt = 0; ticket === generation; attempt++) {
      try { url = await imageFor(page); break; }
      catch (error) {
        if (attempt >= 3 || ![409,429].includes(error.status)) throw error;
        await new Promise(resolve => setTimeout(resolve, 180 * (attempt + 1)));
      }
    }
    if (ticket !== generation) return;
    img.onload = () => { if (ticket === generation) align(); };
    img.src = url;
    img.dataset.page = String(page + 1);
    img.hidden = false;
  }
  function trimCache() {
    for (const [page, entry] of images) {
      if (Math.abs(page - index) > 2 && entry.url) {
        images.delete(page);
        URL.revokeObjectURL(entry.url);
      }
    }
  }
  async function display(page) {
    const ticket = ++generation;
    index = page;
    [before, after].forEach(hideImage);
    buttons();
    if (page < 0 || !open) return;
    // When crossing a page boundary the next image is normally in the cache.
    if (!images.get(page)?.url) {
      hideImage(primary);
      message.textContent = '正在载入 PDF…';
      message.hidden = false;
    }
    try {
      await showImage(primary, page, ticket);
      if (ticket !== generation) return;
      message.hidden = true;
      buttons();
      if (follow) {
        await Promise.allSettled([showImage(before, page - 1, ticket), showImage(after, page + 1, ticket)]);
      } else scroll.scrollTop = 0;
      if (ticket === generation) { align(); trimCache(); }
    } catch (error) {
      if (ticket !== generation || error.name === 'AbortError') return;
      hideImage(primary);
      const retry = document.createElement('button');
      retry.textContent = '重试';
      retry.onclick = () => display(index);
      message.replaceChildren(document.createTextNode('PDF 页面载入失败。'), retry);
      message.hidden = false;
    }
  }

  function update(next) {
    state = next;
    const active = state?.pageId || '';
    const key = active.slice(0, active.lastIndexOf('.'));
    if (key !== attachment) {
      resetCache();
      attachment = key;
      follow = true;
    }
    if (!key) {
      message.textContent = '等待电脑打开 PDF';
      message.hidden = false;
      buttons();
      return;
    }
    if (Number.isInteger(next.pageCount) && next.pageCount > 0) count = next.pageCount;
    const page = follow || index < 0 ? next.pageNumber - 1 : index;
    if (open && page !== index) display(page);
    else align();
  }
  el('pdf-prev').onclick = () => { follow = false; display(index - 1); };
  el('pdf-next').onclick = () => { follow = false; display(index + 1); };
  el('pdf-follow').onclick = () => {
    follow = !follow;
    if (state?.pageId) display(follow ? state.pageNumber - 1 : index);
    else buttons();
  };
  toggle.onclick = () => {
    open = !open;
    pane.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? '收起 PDF' : '显示 PDF';
    layoutChanged();
    if (open && state?.pageId) display(follow || index < 0 ? state.pageNumber - 1 : index);
  };
  window.addEventListener('ink-pages-pdf-state', event => update(event.detail));
  window.addEventListener('ink-pages-pdf-connection', event => {
    if (event.detail === 'closed' || event.detail === 'disconnected') {
      resetCache();
      attachment = '';
      state = null;
      buttons();
      message.hidden = false;
      message.textContent = '等待连接到 Zotero';
    }
  });
  pane.hidden = toggle.hidden = false;
  buttons();
})();
