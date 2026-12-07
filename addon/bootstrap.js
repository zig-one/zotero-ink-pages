var inkRuntime;
var inkScope = this;

function makeFiles() {
  const base = PathUtils.join(Zotero.DataDirectory.dir, 'ink-pages');
  const pathFor = id => PathUtils.join(base, id + '.json');
  return {
    async read(id) {
      try { return await IOUtils.readJSON(pathFor(id)); }
      catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
    },
    async save(id, page) {
      await IOUtils.makeDirectory(base, {ignoreExisting:true});
      const path = pathFor(id);
      await IOUtils.writeJSON(path, page, {tmpPath:path + '.tmp', flush:true});
    },
    async list(prefix) {
      if (!await IOUtils.exists(base)) return [];
      return (await IOUtils.getChildren(base)).map(path => PathUtils.filename(path))
        .filter(name => name.startsWith(prefix) && /^\d+\.json$/.test(name.slice(prefix.length)))
        .map(name => name.slice(0, -5));
    }
  };
}

// Each editor can submit only through the particular window bound to its frame.
function bindEditorFrame(frame, store) {
  const host = frame.ownerDocument.defaultView;
  let doc;
  async function receive(event) {
    const source = event.currentTarget;
    if (source !== doc || source !== frame.contentDocument || typeof event.detail !== 'string') return;
    let message;
    try { message = JSON.parse(event.detail); } catch { return; }
    if (message.channel !== 'ink-pages' || !Number.isSafeInteger(message.sequence)) return;
    const reply = {channel:'ink-pages-reply', sequence:message.sequence};
    try {
      if (message.method === 'state') reply.result = await store.state('desktop', message.since);
      else if (message.method === 'submit') {
        await store.submit('desktop', message.pageId, message.op, message.requestId);
        reply.result = {ok:true};
      } else return;
    } catch (error) {
      Zotero.logError(error);
      reply.error = String(error.message || error);
    }
    if (source === doc && source === frame.contentDocument) {
      source.dispatchEvent(new source.defaultView.CustomEvent('ink-pages-reply', {detail:JSON.stringify(reply)}));
    }
  }
  function connect() {
    const next = frame.contentDocument;
    if (!next || next.readyState !== 'complete' ||
        next.documentURI !== 'resource://ink-pages-assets/web/index.html#desktop') return;
    host.clearInterval(probe);
    doc = next;
    doc.addEventListener('ink-pages-request', receive, false, true);
    store.listeners.add(wakeEditor);
    doc.documentElement.setAttribute('data-ink-bridge', 'ready');
    doc.dispatchEvent(new doc.defaultView.CustomEvent('ink-pages-ready'));
  }
  function wakeEditor() {
    if (doc && doc === frame.contentDocument) {
      doc.dispatchEvent(new doc.defaultView.CustomEvent('ink-pages-changed'));
    }
  }
  // Gecko chrome windows don't reliably receive load events from sandboxed
  // content iframes. Bind to the actual document after it replaces about:blank.
  const probe = host.setInterval(connect, 80);
  return () => {
    host.clearInterval(probe);
    store.listeners.delete(wakeEditor);
    doc?.removeEventListener('ink-pages-request', receive);
    doc = null;
  };
}

function startup({rootURI}) {
  for (const script of ['store.js', 'bridge.js', 'reader.js']) {
    Services.scriptloader.loadSubScriptWithOptions(rootURI + script, {target:inkScope, ignoreCache:true});
  }
  const resources = Services.io.getProtocolHandler('resource').QueryInterface(Ci.nsIResProtocolHandler);
  resources.setSubstitutionWithFlags('ink-pages-assets', Services.io.newURI(rootURI),
    Ci.nsIResProtocolHandler.ALLOW_CONTENT_ACCESS);
  const assetRoot = 'resource://ink-pages-assets/';
  const store = new InkStore(makeFiles());
  const log = message => Zotero.debug('[Ink Pages] ' + message);
  const bridge = new InkBridge({
    getCurrentPage:() => store.active,
    getPdfView:() => {
      const active = reader.activeReader();
      const item = active && Zotero.Items.get(active.itemID);
      return item && {attachment:item.libraryID + '.' + item.key, view:reader.pdfView(active)};
    },
    rootURI:assetRoot, log, getState:(actor,since) => store.state(actor,since),
    submit:(...args) => store.submit(...args)
  });
  const reader = new InkReader({
    rootURI:assetRoot, log, selectPage:page => store.selectPage(page),
    getInkBounds:(library,key) => store.getInkBounds(library,key),
    getPages:(library,key) => store.pages(library,key),
    bindEditor:frame => bindEditorFrame(frame,store),
    startPairing:() => bridge.start(), stopPairing:() => bridge.stop()
  });
  inkRuntime = {reader, bridge, store, resources};
  // Startup may run before the first library window exists.
  const current = inkRuntime;
  Zotero.initializationPromise.then(() => {
    if (current === inkRuntime) reader.start();
  }).catch(error => Zotero.logError(error));
}

async function shutdown() {
  const current = inkRuntime;
  inkRuntime = null;
  if (!current) return;
  try { current.reader.stop(); }
  finally { await current.bridge.stop(); await current.store.tail; current.resources.setSubstitution('ink-pages-assets',null); }
}
function install() {}
function uninstall() {}
