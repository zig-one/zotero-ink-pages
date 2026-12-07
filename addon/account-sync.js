// Zotero data sync transports ordinary notes. A page has one independent
// snapshot per installation; only its writer updates that snapshot's chunks.
var InkAccountSync = class {
  constructor({files, store, host, log}) {
    Object.assign(this, {files, store, host, log});
    this.dirty = new Set();
    this.known = new Map();
    this.applied = new Map();
    this.checked = new Set();
    this.needsScan = true;
    this.lastError = '';
    this.active = false;
    this.timer = null;
    this.running = null;
  }

  start() {
    if (this.active) return;
    this.device = this.host.deviceId();
    this.library = this.host.libraryId();
    this.active = true;
    this.unwatch = this.host.watch(() => this.rescan());
    this.schedule(0);
  }

  pageChanged(id) {
    if (!this.active || !this.parts(id)) return;
    this.dirty.add(id);
    this.schedule(900);
  }

  retry() {
    this.checked.clear();
    this.rescan();
  }

  rescan() {
    this.needsScan = true;
    this.schedule(400);
  }

  status() {
    return {pending:!!(this.running || this.timer !== null || this.dirty.size || this.needsScan), lastError:this.lastError};
  }

  schedule(delay) {
    if (!this.active || this.running || this.timer !== null) return;
    this.timer = this.host.setTimer(() => {
      this.timer = null;
      this.run();
    }, delay);
  }

  run() {
    if (this.running) return this.running;
    this.running = this.flush().catch(error => {
      this.needsScan = true;
      this.lastError = '笔迹暂未全部写入或读取同步笔记，将自动重试。';
      this.log('Ink Pages account sync: ' + error);
    }).finally(() => {
      this.running = null;
      if (this.dirty.size || this.needsScan) this.schedule(this.lastError ? 30000 : 900);
    });
    return this.running;
  }

  async stop() {
    this.active = false;
    this.unwatch?.();
    if (this.timer !== null) this.host.clearTimer(this.timer);
    this.timer = null;
    if (this.running) await this.running;
    if (this.device && (this.dirty.size || this.needsScan)) await this.run();
  }

  parts(id) {
    const m = /^(\d+)\.([A-Z0-9]{8})\.(\d+)$/.exec(id);
    if (m && Number(m[1]) === this.library && Number.isSafeInteger(Number(m[3]))) {
      return {attachment:m[2], page:Number(m[3])};
    }
    return null;
  }

  // The ASCII payload survives Zotero's note wrapper, JSON export and sync.
  // The title remains a useful label in the library. Parse as data, never HTML.
  parse(note) {
    const m = /<pre>InkPages\/1:([A-Z0-9]{8}):(\d+):([a-zA-Z0-9_-]{1,100}):(\d+):(\d+):(\d+):([a-f0-9]{64}):([A-Za-z0-9+/=]+)<\/pre>/.exec(note.html);
    if (!m) return null;
    const [, attachment, page, device, seq, index, count, digest, data] = m;
    const id = this.library + '.' + attachment + '.' + page;
    const n = Number(count), i = Number(index), sequence = Number(seq);
    if (!this.parts(id) || !Number.isSafeInteger(n) || !Number.isSafeInteger(i) ||
        i >= n || !Number.isSafeInteger(sequence) || data.length > 65536) return null;
    return {id, device, sequence, index:i, count:n, digest, data, key:note.key};
  }

  async scan() {
    const notes = await this.host.notes();
    const previous = this.known;
    this.known = new Map();
    const groups = new Map();
    for (const note of notes) {
      const part = this.parse(note);
      if (!part) continue;
      const stream = part.id + '/' + part.device;
      if (!groups.has(stream)) groups.set(stream,new Map());
      const versions = groups.get(stream);
      const versionKey = [part.sequence,part.count,part.digest].join(':');
      if (!versions.has(versionKey)) versions.set(versionKey,new Map());
      versions.get(versionKey).set(part.index, part);
      if (part.device === this.device) {
        if (!this.known.has(part.id)) this.known.set(part.id,new Map());
        const slots = this.known.get(part.id);
        if (!slots.has(part.index) || slots.get(part.index).sequence < part.sequence) slots.set(part.index,part);
      }
    }
    let problem = '';
    for (const [stream, versions] of groups) {
      const ordered = [...versions.values()].sort((a,b) => b.values().next().value.sequence - a.values().next().value.sequence);
      for (const chunks of ordered) {
        const part = chunks.values().next().value;
        if (chunks.size !== part.count) {
          problem = '部分同步笔记尚未收齐，请等待 Zotero 同步完成。';
          continue;
        }
        if (this.applied.get(stream) === part.digest) break;
        const target = this.parts(part.id);
        if (!await this.host.attachment(target.attachment)) break;
        try {
          const encoded = Array.from({length:part.count}, (_,i) => chunks.get(i).data).join('');
          if (await this.host.digest(encoded) !== part.digest) throw new Error('Invalid Ink Pages snapshot checksum');
          const snapshot = this.host.decode(encoded);
          if (!snapshot || snapshot.deviceId !== part.device || snapshot.sequence !== part.sequence) {
            throw new Error('Invalid Ink Pages snapshot header');
          }
          await this.store.importReplica(part.id, snapshot, this.device);
          this.applied.set(stream, part.digest);
        } catch (error) {
          this.log('Ink Pages snapshot skipped: ' + error);
          problem = '部分同步笔记未通过校验，本机已保存的笔迹仍可使用。';
        }
        break;
      }
    }
    for (const id of await this.files.listAll()) {
      if (!this.parts(id)) continue;
      // Native sync events may describe a different page. Re-encode locally
      // saved pages only on startup, after an edit, or if their own notes changed.
      if (!this.checked.has(id) || !this.sameSlots(previous.get(id),this.known.get(id))) {
        this.dirty.add(id);
      }
    }
    return problem;
  }

  sameSlots(before, after) {
    if (before === after) return true;
    if (!before || !after || before.size !== after.size) return false;
    for (const [index, slot] of before) {
      const other = after.get(index);
      if (!other || slot.key !== other.key || slot.digest !== other.digest || slot.data !== other.data ||
          slot.sequence !== other.sequence || slot.count !== other.count) return false;
    }
    return true;
  }

  async publish(id) {
    const {attachment, page} = this.parts(id);
    const target = await this.host.attachment(attachment);
    if (!target) { this.checked.delete(id); return; }
    const snapshot = await this.store.exportReplica(id,this.device);
    if (!snapshot) { this.checked.add(id); return; }
    const slots = this.known.get(id) || new Map();
    const encoded = this.host.encode(snapshot);
    const digest = await this.host.digest(encoded);
    const count = Math.ceil(encoded.length / 65536);
    // A partially downloaded own-device generation may be newer than local.
    // Preserve it until the remaining notes arrive.
    if ([...slots.values()].some(slot => slot.sequence > snapshot.sequence)) return;
    let obsolete = [...slots.values()].filter(slot => slot.index >= count);
    if (obsolete.length) {
      // Trash only chunks of a complete, intact previous snapshot. An
      // incomplete download or a manually altered fragment stays untouched.
      const all = [...slots.values()].sort((a,b) => a.index-b.index);
      const old = all[0];
      if (all.length !== old.count || !all.every((part,i) => part.index === i &&
          part.count === old.count && part.digest === old.digest && part.sequence === old.sequence) ||
          await this.host.digest(all.map(part => part.data).join('')) !== old.digest) obsolete = [];
    }
    const changes = [];
    for (let i = 0; i < count; i++) {
      const data = encoded.slice(i * 65536, (i + 1) * 65536);
      const old = slots.get(i);
      if (old?.digest === digest && old.data === data && old.count === count) continue;
      const header = [attachment,page,this.device,snapshot.sequence,i,count,digest].join(':');
      const html = '<p>Ink Pages · 第 ' + (page + 1) + ' 页 · ' + (i + 1) + '/' + count + '</p>' +
        '<p>手写笔迹同步数据，由 Ink Pages 自动维护。</p><pre>InkPages/1:' + header + ':' + data + '</pre>';
      changes.push({old, html, index:i, count, sequence:snapshot.sequence, digest, data});
    }
    if (!changes.length && !obsolete.length) { this.checked.add(id); return; }
    const owner = attachment + ':' + page + ':' + this.device + ':';
    const keys = await this.host.saveNotes(target,changes,obsolete,owner);
    for (const part of obsolete) slots.delete(part.index);
    changes.forEach(({index,count,sequence,digest,data},i) => {
      slots.set(index,{index,count,sequence,digest,data,key:keys[i]});
    });
    this.known.set(id,slots);
    this.applied.set(id + '/' + this.device,digest);
    this.checked.add(id);
  }

  async flush() {
    let problem = '';
    if (this.needsScan) {
      this.needsScan = false;
      problem = await this.scan();
    }
    const dirty = [...this.dirty];
    for (const id of dirty) {
      this.dirty.delete(id);
      try { await this.publish(id); }
      catch (error) {
        this.dirty.add(id);
        this.log('Ink Pages note write failed: ' + error);
        problem = '笔迹已保存在本机，写入 Zotero 同步笔记失败，将自动重试。';
      }
    }
    this.lastError = problem;
    if (problem) this.needsScan = true;
  }
};
