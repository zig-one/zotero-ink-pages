(() => {
  'use strict';
  const desktop = location.hash === '#desktop';
  const randomID = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
  let actor, token;
  if (!desktop) {
    const offered = new URLSearchParams(location.hash.slice(1)).get('token');
    actor = randomID();
    token = offered;
    try {
      actor = sessionStorage.getItem('ink-client') || actor;
      sessionStorage.setItem('ink-client', actor);
      if (offered) {
        sessionStorage.setItem('ink-token', offered);
        history.replaceState(null, '', location.pathname);
      } else token = sessionStorage.getItem('ink-token');
    } catch { /* Private browsing can disable storage. */ }
  }
  let seq = 0;
  const waiting = new Map();
  document.addEventListener('ink-pages-reply', event => {
    if (!desktop || typeof event.detail !== 'string') return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    if (data.channel !== 'ink-pages-reply') return;
    const reply = waiting.get(data.sequence);
    if (!reply) return;
    waiting.delete(data.sequence);
    data.error ? reply.reject(new Error(data.error)) : reply.resolve(data.result);
  });

  function callDesktop(message) {
    const sequence = ++seq;
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        waiting.delete(sequence);
        reject(new Error('Zotero 未响应'));
      }, 10000);
      waiting.set(sequence, {
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      document.dispatchEvent(new CustomEvent('ink-pages-request', {detail:JSON.stringify({...message, sequence, channel:'ink-pages'})}));
    });
  }

  let closed = false;
  async function request(message) {
    if (desktop) return callDesktop(message);
    const headers = {Authorization:'Bearer ' + token, 'X-Ink-Client':actor};
    const writing = message.method === 'submit';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10000);
    try {
      if (writing) headers['Content-Type'] = 'application/json';
      const query = new URLSearchParams({since:message.since || ''});
      if (message.focus) {
        query.set('document',message.focus.attachment);
        query.set('page',message.focus.pageIndex);
      }
      if (message.viewport) {
        query.set('anchor', message.viewport.pageId);
        query.set('from', message.viewport.from);
        query.set('to', message.viewport.to);
      }
      const url = writing ? '/api/op' : '/api/state?' + query;
      const response = await fetch(url, {
        method:writing ? 'POST' : 'GET', headers, cache:'no-store', signal:abort.signal,
        body:writing ? JSON.stringify({pageId:message.pageId, op:message.op, requestId:message.requestId}) : undefined
      });
      if (response.status === 401 || response.status === 403) closed = true;
      if (!response.ok) throw new Error(closed ? '连接已关闭，请重新扫码' : '请求失败 (' + response.status + ')');
      return response.status === 204 ? null : await response.json();
    } finally { clearTimeout(timer); }
  }

  let revision = null, lastState, status = 'connecting', listener, onStatus;
  let viewport = null, focus = null;
  let lastScrollTime = -Infinity;
  let tail = Promise.resolve();
  function enqueue(fn) {
    const job = tail.then(fn);
    tail = job.catch(() => {});
    return job;
  }
  function connection(next) {
    if (next !== status) {
      status = next;
      onStatus?.(next);
      if (!desktop) {
        window.dispatchEvent(new CustomEvent('ink-pages-pdf-connection',{detail:next}));
      }
    }
  }
  async function refresh() {
    try {
      const wanted = viewport, wantedFocus = focus;
      const state = await request({method:'state', since:revision, viewport:wanted, focus:wantedFocus});
      if (wanted !== viewport || wantedFocus !== focus) return;
      if (state && state.revision !== revision) {
        if (state.viewportOnly) {
          // A scroll update refers to the already-loaded ink and undo state.
          if (!lastState || lastState.pageId !== state.pageId || lastState.inkRevision !== state.inkRevision) {
            revision = null;
            return;
          }
          const layers = state.layers.map((position,i) => ({...lastState.layers[i], ...position}));
          lastState = {...lastState, layers, viewport:state.viewport, scroll:state.scroll,
            referenceWidthRatio:state.referenceWidthRatio, penWidthFactor:state.penWidthFactor, revision:state.revision};
          lastScrollTime = performance.now();
        } else {
          lastState = state;
          if (!state.independent) focus = null;
        }
        revision = state.revision;
        listener?.(lastState);
      }
      connection('connected');
    } catch (error) {
      connection(closed ? 'closed' : 'disconnected');
      throw error;
    }
  }
  let reading = false, changedDuringRead = false, pollTimer;
  function wake() {
    if (reading) { changedDuringRead = true; return; }
    clearTimeout(pollTimer);
    poll();
  }
  async function poll() {
    if (closed || reading) return;
    reading = true;
    try { await enqueue(refresh); } catch { /* Status is visible in the editor. */ }
    reading = false;
    let delay = 1100;
    if (status === 'connected' && !document.hidden) {
      // Desktop receives a local event on every viewport change. Tablet polling
      // speeds up during scrolling and returns to its idle cadence afterwards.
      delay = desktop ? 1000 : performance.now() - lastScrollTime < 700 ? 40 : 180;
    }
    if (!closed) pollTimer = setTimeout(poll, changedDuringRead ? 0 : delay);
    changedDuringRead = false;
  }
  const requestIDs = new WeakMap();
  let started = false;
  window.inkBridge = {
    setFocus(next) {
      focus = next;
      viewport = null;
      revision = null;
      if (started && !closed) wake();
    },
    setViewport(next) {
      if (next?.pageId === viewport?.pageId && next?.from === viewport?.from && next?.to === viewport?.to) return;
      viewport = next;
      // The server versions the acknowledged camera range separately from
      // the ink. Keep the last version so a pan can return just geometry.
      if (started && !closed) wake();
    },
    async fetchPdfPage(attachment, page, signal, width) {
      if (desktop || closed) throw new Error('请重新配对');
      const query = new URLSearchParams({attachment, page});
      if (width) query.set('width', width);
      const response = await fetch('/api/pdf-page?' + query, {
        headers:{Authorization:'Bearer ' + token, 'X-Ink-Client':actor}, cache:'no-store', signal
      });
      if (!response.ok) throw Object.assign(new Error('PDF 页面载入失败 (' + response.status + ')'), {status:response.status});
      return {image:await response.blob(), count:Number(response.headers.get('X-PDF-Page-Count'))};
    },
    subscribe(onState,onConnection) {
      listener = onState; onStatus = onConnection;
      onConnection(status);
      if (lastState) onState(lastState);
      if (!started) {
        started = true;
        if (desktop) document.addEventListener('ink-pages-changed', wake);
        if (!desktop || document.documentElement.getAttribute('data-ink-bridge') === 'ready') poll();
        else document.addEventListener('ink-pages-ready', poll, {once:true});
      }
    },
    submit(pageId,op) {
      if (!requestIDs.has(op)) requestIDs.set(op, randomID());
      const message = {method:'submit', pageId, op, requestId:requestIDs.get(op)};
      return enqueue(async () => {
        if (closed || status !== 'connected') throw new Error('请在连接恢复后继续书写');
        try {
          await request(message);
        } catch (error) {
          // Retry ambiguous transport failures with the original operation id.
          if (closed || !(error instanceof TypeError || error.name === 'AbortError')) throw error;
          await request(message);
        }
        await refresh();
      });
    }
  };
})();
