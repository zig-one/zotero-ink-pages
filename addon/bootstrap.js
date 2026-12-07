var inkRuntime;
var inkScope = this;

function makeFiles() {
  const base = PathUtils.join(Zotero.DataDirectory.dir, 'ink-pages');
  const pathFor = id => PathUtils.join(base, id + '.json');
  async function listAll() {
    if (!await IOUtils.exists(base)) return [];
    return (await IOUtils.getChildren(base)).map(path => PathUtils.filename(path))
      .filter(name => /^\d+\.[A-Z0-9]{8}\.\d+\.json$/.test(name))
      .map(name => name.slice(0, -5));
  }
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
    listAll,
    async list(prefix) { return (await listAll()).filter(id => id.startsWith(prefix)); }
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
      if (message.method === 'state') reply.result = await store.state('desktop', message.since, message.viewport);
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
  for (const script of ['store.js', 'bridge.js', 'reader.js', 'account-sync.js']) {
    Services.scriptloader.loadSubScriptWithOptions(rootURI + script, {target:inkScope, ignoreCache:true});
  }
  const resources = Services.io.getProtocolHandler('resource').QueryInterface(Ci.nsIResProtocolHandler);
  resources.setSubstitutionWithFlags('ink-pages-assets', Services.io.newURI(rootURI),
    Ci.nsIResProtocolHandler.ALLOW_CONTENT_ACCESS);
  const assetRoot = 'resource://ink-pages-assets/';
  const files = makeFiles();
  const store = new InkStore(files, (context, viewport) => reader.canvasLayers(context, viewport),
    (context, pageIndex, browse) => reader.focusPage(context, pageIndex, browse));
  const log = message => Zotero.debug('[Ink Pages] ' + message);
  const account = new InkAccountSync({files, store, log, host:makeAccountHost()});
  store.onLocalWrite = id => account.pageChanged(id);
  const bridge = new InkBridge({
    getCurrentPage:() => store.active,
    getPdfView:() => {
      const active = reader.activeReader();
      const item = active && Zotero.Items.get(active.itemID);
      return item && {attachment:item.libraryID + '.' + item.key, view:reader.pdfView(active)};
    },
    rootURI:assetRoot, log, getState:(...args) => store.state(...args),
    submit:(...args) => store.submit(...args)
  });
  const reader = new InkReader({
    rootURI:assetRoot, log, selectPage:page => store.selectPage(page),
    getInkBounds:(library,key) => store.getInkBounds(library,key),
    getPages:(library,key) => store.pages(library,key),
    accountStatus:library => library === Zotero.Libraries.userLibraryID ? account.status() : null,
    retryAccountSync:() => account.retry(),
    bindEditor:frame => bindEditorFrame(frame,store),
    startPairing:() => bridge.start(), stopPairing:() => bridge.stop()
  });
  inkRuntime = {reader, bridge, store, resources, account};
  // Startup may run before the first library window exists.
  const current = inkRuntime;
  Zotero.initializationPromise.then(() => {
    if (current !== inkRuntime) return;
    reader.start();
    return account.start();
  }).catch(error => Zotero.logError(error));
}

async function shutdown() {
  const current = inkRuntime;
  inkRuntime = null;
  if (!current) return;
  try { current.reader.stop(); }
  finally {
    try {
      await current.account.stop();
    } finally {
      await current.bridge.stop();
      await current.store.tail;
      current.resources.setSubstitution('ink-pages-assets',null);
    }
  }
}
function install() {}
function uninstall() {}

// All privileged note access stays in this host adapter. The account coordinator
// exchanges local commits with native Zotero notes in My Library.
function makeAccountHost() {
  const tag = 'ink-pages-sync-v1';
  const timers = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  let recognized = new Set();
  return {
    deviceId() {
      const pref = 'extensions.ink-pages.deviceID';
      let id = Zotero.Prefs.get(pref,true);
      if (!/^[a-f0-9]{32}$/.test(id || '')) {
        id = crypto.randomUUID().replaceAll('-','');
        Zotero.Prefs.set(pref,id,true);
      }
      return id;
    },
    libraryId:() => Zotero.Libraries.userLibraryID,
    setTimer:(fn,ms) => timers.setTimeout(fn,ms),
    clearTimer:id => timers.clearTimeout(id),
    encode(value) {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      let binary = '';
      for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
      return btoa(binary);
    },
    decode(encoded) {
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary,ch => ch.charCodeAt(0));
      return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    },
    async digest(encoded) {
      const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(encoded));
      return Array.from(new Uint8Array(hash),byte => byte.toString(16).padStart(2,'0')).join('');
    },
    async attachment(key) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID,key);
      if (!item || !item.isPDFAttachment() || item.deleted || item.parentItem?.deleted) return null;
      return item;
    },
    async notes() {
      const search = new Zotero.Search();
      search.libraryID = Zotero.Libraries.userLibraryID;
      search.addCondition('itemType','is','note');
      search.addCondition('tag','is',tag);
      const ids = await search.search();
      const notes = [];
      for (const id of ids) {
        const item = await Zotero.Items.getAsync(id);
        if (!item || item.deleted || item.parentItem?.deleted || item.libraryID !== search.libraryID || !item.isNote()) continue;
        await item.loadDataType('note');
        notes.push({key:item.key,html:item.getNote()});
      }
      recognized = new Set(ids);
      return notes;
    },
    async saveNotes(attachment, changes, obsolete, owner) {
      const library = Zotero.Libraries.userLibraryID;
      const keys = [];
      await Zotero.DB.executeTransaction(async () => {
        if (attachment.libraryID !== library || attachment.deleted || attachment.parentItem?.deleted ||
            !Zotero.Libraries.get(library).editable) throw new Error('Ink Pages attachment is unavailable');
        async function ownedNote(expected) {
          const note = expected && await Zotero.Items.getByLibraryAndKeyAsync(library,expected.key);
          if (!note || note.deleted || !note.isNote()) return null;
          await note.loadDataType('tags');
          if (!note.hasTag(tag)) return null;
          await note.loadDataType('note');
          const prefix = '<pre>InkPages/1:' + owner;
          const contents = note.getNote();
          const start = contents.indexOf(prefix);
          if (start === -1) return null;
          const header = [expected.sequence, expected.index, expected.count, expected.digest, expected.data].join(':');
          if (!contents.startsWith(prefix + header + '</pre>',start)) {
            // A native sync (or an editor) changed this slot after our scan.
            // Abort the transaction and reload its actual generation first.
            throw new Error('Ink Pages note changed during publication');
          }
          return note;
        }
        for (const change of changes) {
          let item = await ownedNote(change.old);
          if (!item) {
            item = new Zotero.Item('note');
            item.libraryID = library;
            item.addTag(tag);
          }
          // A PDF can itself be a top-level item. Native Zotero notes require
          // a regular parent, so standalone PDFs use tagged standalone notes.
          item.parentKey = attachment.parentKey || false;
          item.setNote(change.html);
          await item.save({notifierData:{inkPagesWriter:true},skipSelect:true});
          recognized.add(item.id);
          keys.push(item.key);
        }
        // Retire our own surplus chunks only after their replacement snapshot
        // is complete. The standard Zotero trash operation is reversible.
        for (const part of obsolete) {
          const item = await ownedNote(part);
          if (!item) continue;
          item.deleted = true;
          await item.save({notifierData:{inkPagesWriter:true},skipSelect:true});
          recognized.delete(item.id);
        }
      });
      return keys;
    },
    watch(changed) {
      const observer = Zotero.Notifier.registerObserver({
        notify(event,type,ids,extra) {
          if (!['add','modify','delete','trash','refresh'].includes(event)) return;
          for (const id of ids || []) {
            if (extra?.[id]?.inkPagesWriter) continue;
            if (recognized.has(Number(id))) { changed(); return; }
            if (event !== 'add' && event !== 'modify') continue;
            try {
              const item = Zotero.Items.get(id);
              if (item && item.libraryID === Zotero.Libraries.userLibraryID &&
                  ((item.isNote() && item.hasTag(tag)) || (event === 'add' && item.isPDFAttachment()))) {
                changed();
                return;
              }
            } catch { changed(); return; }
          }
        }
      }, ['item'], 'ink-pages-account');
      return () => Zotero.Notifier.unregisterObserver(observer);
    }
  };
}
