// Account replicas contain one computer's history, keyed by a durable local
// installation ID. The numeric library ID is meaningful only on the host.
function inkID(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
}

function inkActor(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

// A calibration made against an empty PDF.js page can be dozens of times
// wider than the real paper. At a ratio of 32 even the old finest 2-unit nib
// spans 8% of the page. Keep that coordinate system for the centerline, but
// recover the legacy nib using a reference margin of 300 per 800 page units.
function penWidthFactor(referenceWidthRatio) {
  return referenceWidthRatio >= 32 ? 0.375 / referenceWidthRatio : 1;
}

function sourceStrokeWidth(stroke, referenceWidthRatio) {
  if (stroke.widthModel === undefined && [2, 4, 7, 11].includes(stroke.width)) {
    return stroke.width * penWidthFactor(referenceWidthRatio);
  }
  return stroke.width;
}

function validInkStroke(s) {
  return s && inkID(s.id) && typeof s.color === 'string' && /^#[a-f0-9]{6}$/i.test(s.color)
    && Number.isFinite(s.width) && s.width > 0 && s.width <= 100
    && (s.widthModel === undefined || s.widthModel === 'view-css-v1')
    && Array.isArray(s.points) && s.points.length > 0 && s.points.length <= 100000
    && s.points.every(p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)
      && p[2] >= 0 && p[2] <= 1);
}

function validInkErase(ids) {
  return Array.isArray(ids) && ids.length <= 100000 && ids.every(inkID);
}

function validInkHistory(snapshot) {
  const adds = new Set();
  return typeof snapshot.label === 'string'
    && (snapshot.referenceWidthRatio == null || Number.isFinite(snapshot.referenceWidthRatio) && snapshot.referenceWidthRatio > 0)
    && Array.isArray(snapshot.receipts) && snapshot.receipts.every(r => r && inkActor(r.actor) && inkID(r.id))
    && Array.isArray(snapshot.actions) && snapshot.actions.every(a => {
      if (!a || !inkActor(a.actor) || typeof a.active !== 'boolean'
          || (a.redo !== undefined && (!Number.isSafeInteger(a.redo) || a.redo < 0))
          || (a.order !== undefined && (!Number.isSafeInteger(a.order) || a.order < 0))) return false;
      if (a.type === 'erase') return validInkErase(a.ids);
      if (a.type !== 'add' || !validInkStroke(a.stroke) || adds.has(a.stroke.id)) return false;
      adds.add(a.stroke.id);
      return true;
    });
}

function ownSequence(page) {
  // Before account sync, revision counted local operations exclusively.
  return page.ownSequence ?? page.revision;
}

// The filesystem adapter writes a complete page atomically. Mutations are serialized
// through the write acknowledgment so simultaneous devices cannot overwrite one another.
var InkStore = class {
  constructor(files, canvasLayers, focusPage) {
    this.files = files;
    this.canvasLayers = canvasLayers;
    this.focusPage = focusPage;
    this.clientViews = new Map();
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
      || context?.pageCount !== old?.pageCount || context?.paperBaseWidth !== old?.paperBaseWidth
      || context?.stackForWeb !== old?.stackForWeb;
    const moved = scroll?.top !== old?.scroll?.top || scroll?.pageWidth !== old?.scroll?.pageWidth
      || scroll?.paneWidth !== old?.scroll?.paneWidth || scroll?.paneHeight !== old?.scroll?.paneHeight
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

  visible(page, ratio) {
    const erased = new Set();
    const added = new Map();
    // Duplicate pre-sync backups may contain the very same stroke IDs.
    // Iterate remote histories in stable order; equal IDs are drawn once.
    for (const source of [page, ...(page.replicas || [])]) {
      const scale = source === page ? 1 : (source.referenceWidthRatio || ratio) / ratio;
      source.actions.forEach((action,index) => {
        if (!action.active) return;
        if (action.type === 'erase') {
          for (const id of action.ids) erased.add(id);
        } else if (!added.has(action.stroke.id)) {
          const width = sourceStrokeWidth(action.stroke, source.referenceWidthRatio) * scale;
          added.set(action.stroke.id, {stroke:action.stroke, width, scale, order:action.order ?? index + 1});
        }
      });
    }
    return [...added.values()].filter(a => !erased.has(a.stroke.id))
      .sort((a,b) => a.order - b.order || (a.stroke.id < b.stroke.id ? -1 : 1))
      .map(({stroke,width,scale}) => {
        if (scale === 1 && width === stroke.width) return stroke;
        const points = scale === 1 ? stroke.points : stroke.points.map(([x,y,p]) => [x*scale,y*scale,p]);
        return {...stroke, width, points};
      });
  }

  inkBounds(pageIndex, page) {
    let minY = Infinity, maxY = -Infinity;
    const ratio = page.referenceWidthRatio || 1;
    // Include undone ink: a later redo can make any stored stroke visible again.
    for (const source of [page, ...(page.replicas || [])]) {
      const scale = source === page ? 1 : (source.referenceWidthRatio || ratio) / ratio;
      for (const action of source.actions) {
        const stroke = action.stroke;
        if (!stroke) continue;
        const width = sourceStrokeWidth(stroke, source.referenceWidthRatio);
        for (const point of stroke.points) {
          minY = Math.min(minY, (point[1] - width) * scale);
          maxY = Math.max(maxY, (point[1] + width) * scale);
        }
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

  async state(actor, since, requestedView, focus) {
    await this.tail;
    let context = this.active;
    let version = String(this.contextVersion);
    const scrollVersion = this.scrollVersion;
    if (!context) return {pageId:null, revision:String(version), layers:[], strokes:[], canUndo:false, canRedo:false};
    const browse = !!focus && !context.locked && focus.attachment === context.libraryID + '.' + context.attachmentKey
      && Number.isSafeInteger(focus.pageIndex) && focus.pageIndex >= 0 && focus.pageIndex < context.pageCount;
    if (actor !== 'desktop' && (browse || context.stackForWeb)) {
      const focused = this.focusPage?.(context, browse ? focus.pageIndex : context.pageIndex, browse);
      if (focused) {
        context = focused;
        version += (browse ? '-p' : '-c') + focused.pageIndex;
      }
    }
    let viewport = null;
    let viewVersion = 0;
    let source = context.layers;
    if (requestedView?.pageId === context.pageId && Number.isFinite(requestedView.from)
        && Number.isFinite(requestedView.to) && requestedView.from < requestedView.to
        && Number.isFinite(requestedView.to - requestedView.from)) {
      // The reader resolves geometry against the active attachment. Client input
      // describes a viewing rectangle, never file names or a list of writable IDs.
      const resolved = this.canvasLayers?.(context, requestedView);
      if (resolved) {
        source = resolved;
        viewport = {pageId:context.pageId, from:requestedView.from, to:requestedView.to};
        const geometryKey = JSON.stringify([viewport, source]);
        let previous = this.clientViews.get(actor);
        if (previous?.geometryKey !== geometryKey) {
          previous = {geometryKey, version:(previous?.version || 0) + 1};
          this.clientViews.set(actor, previous);
        }
        viewVersion = previous.version;
      }
    }
    const geometries = [...(source || [])];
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
      const referenceWidthRatio = page.referenceWidthRatio || this.pageRatios.get(pageId) || 1;
      return {page, viewport:{
        pageId, pageNumber:geometry.pageIndex + 1, pageLabel:geometry.pageLabel, height:geometry.height,
        scroll:scroll || null, referenceWidthRatio, penWidthFactor:penWidthFactor(referenceWidthRatio)
      }};
    }));
    // The polling revision includes every loaded owner page; the neighbor can
    // be edited while the primary PDF page stays the same.
    const inkRevision = version + '/' + pages.map(({page,viewport}) => viewport.pageNumber + ':' + page.revision).join(',');
    const revision = inkRevision + '/' + scrollVersion + (viewport ? '~' + viewVersion : '');
    if (since === revision) return {revision};
    const partial = typeof since === 'string' && since.startsWith(inkRevision + '/');
    const layers = pages.map(({page,viewport}) => partial ? viewport : {
      ...viewport, strokes:this.visible(page,viewport.referenceWidthRatio), inkRevision:page.revision,
      canUndo:page.actions.some(a => a.actor === actor && a.active),
      canRedo:page.actions.some(a => a.actor === actor && a.redo)
    });
    const current = layers.find(layer => layer.pageId === context.pageId);
    const state = {...current, layers, inkRevision, revision, viewport};
    if (partial) return {...state, viewportOnly:true};
    return {...state, title:context.title, locked:context.locked, pageCount:context.pageCount,
      paperBaseWidth:context.paperBaseWidth, independent:!!context.independent};
  }

  async pages(library, key) {
    await this.tail;
    const prefix = this.id(library, key, 0).slice(0, -1);
    const result = [];
    for (const id of await this.files.list(prefix)) {
      const page = await this.load(id);
      if (this.visible(page,page.referenceWidthRatio || 1).length) {
        result.push({pageIndex: Number(id.slice(prefix.length)), pageLabel: page.label});
      }
    }
    return result.sort((a, b) => a.pageIndex - b.pageIndex);
  }

  async exportReplica(id, deviceId) {
    if (!inkID(deviceId) || !/^\d+\.[A-Z0-9]{8}\.\d+$/.test(id)) throw new Error('无效的同步标识');
    await this.tail;
    const page = await this.load(id);
    const sequence = ownSequence(page);
    if (!sequence) return null;
    return {
      deviceId, sequence, referenceWidthRatio:page.referenceWidthRatio || null,
      label:page.label, actions:page.actions, receipts:page.receipts
    };
  }

  importReplica(id, snapshot, localDeviceId) {
    return this.enqueue(async () => {
      if (typeof id !== 'string' || !/^\d+\.[A-Z0-9]{8}\.\d+$/.test(id) || !inkID(localDeviceId)
          || !snapshot || !inkID(snapshot.deviceId) || !Number.isSafeInteger(snapshot.sequence)
          || snapshot.sequence < 1) throw new Error('无效的同步标识');
      const old = await this.load(id);
      const own = snapshot.deviceId === localDeviceId;
      const replicas = old.replicas || [];
      const previous = own ? ownSequence(old) : replicas.find(r => r.deviceId === snapshot.deviceId)?.sequence || 0;
      if (snapshot.sequence <= previous) return false;
      if (!validInkHistory(snapshot)) throw new Error('无效的手写同步记录');

      // Keep local undo/redo and deduplication scoped to the writer. A received
      // snapshot supersedes only the earlier snapshot from that same writer.
      const next = {...old, revision:old.revision + 1, ownSequence:ownSequence(old)};
      if (own) {
        Object.assign(next,{actions:snapshot.actions, receipts:snapshot.receipts, ownSequence:snapshot.sequence,
          label:snapshot.label, referenceWidthRatio:snapshot.referenceWidthRatio || old.referenceWidthRatio});
        next.replicas = replicas.filter(r => r.deviceId !== localDeviceId);
      } else {
        next.replicas = [...replicas.filter(r => r.deviceId !== snapshot.deviceId), snapshot]
          .sort((a,b) => a.deviceId < b.deviceId ? -1 : 1);
        next.referenceWidthRatio ||= this.pageRatios.get(id) || snapshot.referenceWidthRatio || undefined;
        next.label ||= snapshot.label;
      }
      // Advance our logical paint order past every received stroke. Future
      // local strokes then paint on top, while concurrent strokes use ID ties.
      next.revision = snapshot.actions.reduce((max,a,i) => Math.max(max, a.order ?? i + 1, a.redo || 0), next.revision);
      await this.persist(id,next,true);
      return true;
    });
  }

  enqueue(fn) {
    const job = this.tail.then(fn);
    this.tail = job.catch(() => {});
    return job;
  }

  submit(actor, id, op, requestId) {
    return this.enqueue(() => this.write(actor, id, op, requestId));
  }

  async write(actor, id, op, requestId) {
    if (!this.grants.get(actor)?.has(id) || !inkID(requestId)) throw new Error('请重新连接此手写页');
    const old = await this.load(id);
    if (old.receipts.some(r => r.actor === actor && r.id === requestId)) return;
    const actions = old.actions.slice();
    if (op.type === 'add' || op.type === 'erase') {
      let payload;
      if (op.type === 'add') {
        const s = op.stroke;
        if (!validInkStroke(s)) throw new Error('笔迹数据无效');
        if (actions.some(a => a.stroke?.id === s.id)) throw new Error('笔迹编号重复');
        payload = {stroke: {id:s.id, color:s.color, width:s.width, points:s.points}};
        if (s.widthModel !== undefined) payload.stroke.widthModel = s.widthModel;
      } else {
        if (!validInkErase(op.ids)) throw new Error('擦除数据无效');
        payload = {ids: [...new Set(op.ids)]};
      }
      actions.forEach((a, i) => {
        if (a.actor === actor && a.redo) actions[i] = {...a, redo: 0};
      });
      actions.push({type:op.type, actor, active:true, order:old.revision + 1, ...payload});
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
    const next = {...old, label, actions, revision:old.revision + 1, ownSequence:ownSequence(old) + 1, receipts:[...old.receipts, {actor, id:requestId}]};
    const ratio = old.referenceWidthRatio || this.pageRatios.get(id);
    if (ratio) next.referenceWidthRatio = ratio;
    await this.persist(id,next,op.type === 'add');
    // The disk commit already succeeded. A failed sync wake-up is recoverable
    // from the page's ownSequence on the next scan.
    try { this.onLocalWrite?.(id); }
    catch (error) { if (typeof Zotero !== 'undefined') Zotero.logError(error); }
  }

  async persist(id,next,updateBounds) {
    await this.files.save(id, next);
    this.remember(id, next);
    const split = id.lastIndexOf('.') + 1;
    const bounds = this.boundsByDocument.get(id.slice(0,split));
    if (bounds && (updateBounds || !bounds.has(id))) {
      bounds.set(id, this.inkBounds(Number(id.slice(split)),next));
    }
    this.notify();
  }
};
