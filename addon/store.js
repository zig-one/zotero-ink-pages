// The filesystem adapter writes a complete page atomically. Mutations are serialized
// through the write acknowledgment so simultaneous devices cannot overwrite one another.
var InkStore = class {
  constructor(files) {
    this.files = files;
    this.tail = Promise.resolve();
    this.cache = new Map();
    this.active = null;
    this.contextVersion = 0;
    this.scrollVersion = 0;
    this.pageRatios = new Map();
    this.listeners = new Set();
    this.boundsByDocument = new Map();
    this.grants = new Map();
  }

  selectPage(context) {
    const pageId = context && this.id(context.libraryID, context.attachmentKey, context.pageIndex);
    const old = this.active;
    const scroll = context?.scroll;
    const metadataChanged = pageId !== (old?.pageId ?? null) || context?.locked !== old?.locked
      || context?.title !== old?.title || context?.pageLabel !== old?.pageLabel
      || context?.pageCount !== old?.pageCount;
    const moved = scroll?.top !== old?.scroll?.top || scroll?.pageWidth !== old?.scroll?.pageWidth
      || scroll?.paneWidth !== old?.scroll?.paneWidth
      || JSON.stringify(context?.layers) !== JSON.stringify(old?.layers);
    if (!metadataChanged && !moved) return;
    this.active = context && {...context, pageId};
    if (metadataChanged) this.contextVersion++;
    this.scrollVersion++;
    this.notify();
  }

  notify() {
    for (const listener of this.listeners) listener();
  }

  id(library, key, index) {
    if (!Number.isSafeInteger(library) || library < 0 || !/^[A-Z0-9]{8}$/.test(key)
        || !Number.isSafeInteger(index) || index < 0) throw new Error('无效的附件或页码');
    return [library, key, index].join('.');
  }

  remember(id, value) {
    this.cache.delete(id);
    this.cache.set(id, value);
    const limit = Math.max(12, (this.active?.layers?.length || 1) + 4);
    if (this.cache.size > limit) this.cache.delete(this.cache.keys().next().value);
    return value;
  }

  async load(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const data = await this.files.read(id);
    if (data && (data.format !== 1 || !Array.isArray(data.actions) || !Array.isArray(data.receipts))) {
      throw new Error('无法读取手写页文件');
    }
    return this.cache.get(id) || this.remember(id, data || { format: 1, label: '', actions: [], receipts: [], revision: 0 });
  }

  visible(actions) {
    const erased = new Set();
    for (const action of actions) {
      if (action.active && action.type === 'erase') {
        for (const id of action.ids) erased.add(id);
      }
    }
    return actions.filter(a => a.active && a.type === 'add' && !erased.has(a.stroke.id)).map(a => a.stroke);
  }

  inkBounds(pageIndex, page) {
    let minY = Infinity, maxY = -Infinity;
    // Include undone ink: a later redo can make any stored stroke visible again.
    for (const action of page.actions) {
      const stroke = action.stroke;
      if (!stroke) continue;
      for (const point of stroke.points) {
        minY = Math.min(minY, point[1] - stroke.width);
        maxY = Math.max(maxY, point[1] + stroke.width);
      }
    }
    return {pageIndex, minY, maxY, referenceWidthRatio:page.referenceWidthRatio};
  }

  getInkBounds(library, key) {
    const prefix = this.id(library, key, 0).slice(0,-1);
    if (!this.boundsByDocument.has(prefix)) {
      const bounds = new Map();
      this.boundsByDocument.set(prefix,bounds);
      // Read the small per-document index lazily from existing page files. A
      // remote stroke may extend into the viewport even when its owner is far away.
      this.files.list(prefix).then(async ids => {
        for (const id of ids) {
          if (bounds.has(id)) continue;
          const page = await this.load(id);
          if (!bounds.has(id)) {
            const bound = this.inkBounds(Number(id.slice(prefix.length)),page);
            bound.referenceWidthRatio ||= this.pageRatios.get(id);
            bounds.set(id,bound);
          }
        }
      }).catch(error => {
        this.boundsByDocument.delete(prefix);
        if (typeof Zotero !== 'undefined') Zotero.logError(error);
      });
    }
    return this.boundsByDocument.get(prefix).values();
  }

  async state(actor, since) {
    await this.tail;
    const context = this.active;
    const version = this.contextVersion;
    const scrollVersion = this.scrollVersion;
    if (!context) return {pageId:null, revision:String(version), layers:[], strokes:[], canUndo:false, canRedo:false};
    const geometries = [...(context.layers || [])];
    if (!geometries.some(g => g.pageIndex === context.pageIndex)) geometries.push(context);
    if (!this.grants.has(actor)) this.grants.set(actor, new Map());
    const pages = await Promise.all(geometries.map(async geometry => {
      const pageId = this.id(context.libraryID, context.attachmentKey, geometry.pageIndex);
      const page = await this.load(pageId);
      const scroll = geometry.scroll;
      if (scroll?.paneWidth > 0 && scroll.pageWidth > 0 && !this.pageRatios.has(pageId)) {
        const ratio = page.referenceWidthRatio || scroll.paneWidth / scroll.pageWidth;
        this.pageRatios.set(pageId, ratio);
        const existing = this.boundsByDocument.get(context.libraryID + '.' + context.attachmentKey + '.')?.get(pageId);
        if (existing) existing.referenceWidthRatio = ratio;
      }
      this.grants.get(actor).set(pageId,geometry.pageLabel);
      return {page, viewport:{
        pageId, pageNumber:geometry.pageIndex + 1, pageLabel:geometry.pageLabel, height:geometry.height,
        scroll:scroll || null, referenceWidthRatio:page.referenceWidthRatio || this.pageRatios.get(pageId) || 1
      }};
    }));
    // The polling revision includes every loaded owner page; the neighbor can
    // be edited while the primary PDF page stays the same.
    const inkRevision = version + '/' + pages.map(({page,viewport}) => viewport.pageNumber + ':' + page.revision).join(',');
    const revision = inkRevision + '/' + scrollVersion;
    if (since === revision) return {revision};
    const partial = typeof since === 'string' && since.startsWith(inkRevision + '/');
    const layers = pages.map(({page,viewport}) => partial ? viewport : {
      ...viewport, strokes:this.visible(page.actions), inkRevision:page.revision,
      canUndo:page.actions.some(a => a.actor === actor && a.active),
      canRedo:page.actions.some(a => a.actor === actor && a.redo)
    });
    const current = layers.find(layer => layer.pageId === context.pageId);
    const state = {...current, layers, inkRevision, revision};
    if (partial) return {...state, viewportOnly:true};
    return {...state, title:context.title, locked:context.locked, pageCount:context.pageCount};
  }

  async pages(library, key) {
    await this.tail;
    const prefix = this.id(library, key, 0).slice(0, -1);
    const result = [];
    for (const id of await this.files.list(prefix)) {
      const page = await this.load(id);
      if (this.visible(page.actions).length) {
        result.push({pageIndex: Number(id.slice(prefix.length)), pageLabel: page.label});
      }
    }
    return result.sort((a, b) => a.pageIndex - b.pageIndex);
  }

  submit(actor, id, op, requestId) {
    const job = this.tail.then(() => this.write(actor, id, op, requestId));
    this.tail = job.catch(() => {});
    return job;
  }

  async write(actor, id, op, requestId) {
    const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
    if (!this.grants.get(actor)?.has(id) || !validId(requestId)) throw new Error('请重新连接此手写页');
    const old = await this.load(id);
    if (old.receipts.some(r => r.actor === actor && r.id === requestId)) return;
    const actions = old.actions.slice();
    if (op.type === 'add' || op.type === 'erase') {
      let payload;
      if (op.type === 'add') {
        const s = op.stroke;
        if (!s || !validId(s.id) || !/^#[a-f0-9]{6}$/i.test(s.color)
            || !Number.isFinite(s.width) || s.width <= 0 || s.width > 100
            || !Array.isArray(s.points) || !s.points.length || s.points.length > 100000
            || !s.points.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)
              && p[2] >= 0 && p[2] <= 1)) throw new Error('笔迹数据无效');
        if (actions.some(a => a.stroke?.id === s.id)) throw new Error('笔迹编号重复');
        payload = {stroke: {id:s.id, color:s.color, width:s.width, points:s.points}};
      } else {
        if (!Array.isArray(op.ids) || op.ids.length > 100000 || !op.ids.every(validId)) throw new Error('擦除数据无效');
        payload = {ids: [...new Set(op.ids)]};
      }
      actions.forEach((a, i) => {
        if (a.actor === actor && a.redo) actions[i] = {...a, redo: 0};
      });
      actions.push({type:op.type, actor, active:true, ...payload});
    } else if (op.type === 'undo' || op.type === 'redo') {
      let index = -1;
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        if (a.actor !== actor) continue;
        if (op.type === 'undo' ? a.active : a.redo && a.redo > (actions[index]?.redo || 0)) index = i;
      }
      if (index >= 0) actions[index] = {...actions[index], active:op.type === 'redo', redo:op.type === 'undo' ? old.revision + 1 : 0};
    } else throw new Error('未知的画布操作');
    const label = this.grants.get(actor).get(id) || old.label || String(Number(id.split('.').pop()) + 1);
    const next = {...old, label, actions, revision:old.revision + 1, receipts:[...old.receipts, {actor, id:requestId}]};
    const ratio = old.referenceWidthRatio || this.pageRatios.get(id);
    if (ratio) next.referenceWidthRatio = ratio;
    await this.files.save(id, next);
    this.remember(id, next);
    const split = id.lastIndexOf('.') + 1;
    const bounds = this.boundsByDocument.get(id.slice(0,split));
    if (bounds && (op.type === 'add' || !bounds.has(id))) {
      bounds.set(id, this.inkBounds(Number(id.slice(split)),next));
    }
    this.notify();
  }
};
