// Native notes are the transport boundary. This adapter permits deliberately
// reordering, withholding and corrupting notes as during an interrupted sync.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {createHash} = require('node:crypto');
const syncSource = readFileSync(require.resolve('../addon/account-sync.js'),'utf8');
const InkAccountSync = vm.runInNewContext(syncSource + '\nInkAccountSync;');
const storeSource = readFileSync(require.resolve('../addon/store.js'),'utf8');
const InkStore = vm.runInNewContext(storeSource + '\nInkStore;');
const key = 'ABCD2345';

function device(deviceId, library = 1) {
  const saved = new Map(), notes = new Map(), errors = [];
  const timers = new Map();
  let timerId=0, noteKey=0, listener;
  const files = {
    read:async id => saved.get(id),
    save:async (id,value) => saved.set(id,structuredClone(value)),
    listAll:async () => [...saved.keys()],
    list:async prefix => [...saved.keys()].filter(id => id.startsWith(prefix))
  };
  const host = {
    writes:0, fail:false,
    deviceId:() => deviceId,
    libraryId:() => library,
    setTimer(fn) { timers.set(++timerId,fn); return timerId; },
    clearTimer(id) {timers.delete(id);},
    watch(fn) { listener=fn; return () => {listener=null;}; },
    digest:async bytes => createHash('sha256').update(bytes).digest('hex'),
    encode: value => Buffer.from(JSON.stringify(value),'utf8').toString('base64'),
    decode: value => JSON.parse(Buffer.from(value,'base64').toString('utf8')),
    attachment:async attachment => attachment===key ? {key} : null,
    notes:async () => [...notes].map(([key,html]) => ({key,html})),
    async saveNotes(target,changes,obsolete) {
      if (this.fail) throw new Error('simulated native save failure');
      this.writes++;
      const keys = changes.map(change => {
        const id=change.old?.key || deviceId + (++noteKey);
        notes.set(id,change.html);
        return id;
      });
      for (const part of obsolete) notes.delete(part.key);
      return keys;
    }
  };
  const store = new InkStore(files);
  const account = new InkAccountSync({files,host,store,log:error=>errors.push(String(error))});
  store.onLocalWrite=id => account.pageChanged(id);
  store.selectPage({libraryID:library,attachmentKey:key,pageIndex:0,pageLabel:'序',title:'Test'});
  const id=library+'.'+key+'.0';
  return {
    account, store, saved, notes, host, errors, id,
    async tick() {
      const entry=timers.entries().next().value;
      assert.ok(entry,'Expected scheduled reconciliation');
      timers.delete(entry[0]);
      entry[1]();
      await account.running;
    },
    changed() { listener(); },
    async add(strokeId,size=2) {
      await store.state('desktop');
      await store.submit('desktop',id,{type:'add',stroke:{id:strokeId,width:3,color:'#223344',
        points:Array.from({length:size},(_,i)=>[i,i+1,0.65])}},'req-'+strokeId);
    },
    async ids() {return Array.from((await store.state('desktop')).strokes,s=>s.id);}
  };
}

test('account sync migrates disk pages and tolerates incomplete, reordered and corrupt generations', async () => {
  const a=device('writer-a'), b=device('writer-b',11);
  await a.add('large',12000); // legacy local data, before starting the coordinator
  a.account.start();
  await a.tick();
  const first = [...a.notes];
  assert.ok(first.length >= 3,'Fixture must exceed several note payloads');
  assert.ok(first.every(([,html])=>Buffer.byteLength(html)<68000));
  b.account.start();
  const missing = first[0];
  for (const entry of first.slice(1).reverse()) b.notes.set(...entry);
  await b.tick();
  assert.deepEqual(await b.ids(),[]);
  assert.match(b.account.status().lastError,/尚未收齐/);

  b.notes.set(...missing);
  // Change a digit of an entire chunk (away from final padding bits).
  b.notes.set(missing[0],missing[1].replace(/(:[a-f0-9]{64}:)([A-Za-z0-9+/])/,(_,h,c)=>h+(c==='A'?'B':'A')));
  b.changed();
  await b.tick();
  assert.deepEqual(await b.ids(),[]);
  assert.match(b.account.status().lastError,/校验/);

  b.notes.set(...missing);
  b.changed();
  await b.tick();
  assert.deepEqual(await b.ids(),['large']);
  assert.equal(b.host.writes,0,'Only the origin publishes this replica');
  assert.equal(b.account.status().lastError,'');
  await a.add('second');
  await a.tick();
  const next = [...a.notes];
  assert.equal(first[0][0],next[0][0],'Update should reuse writer-owned native note keys');
  b.notes.set(...next[0]); // new chunk 0 plus old remaining chunks
  b.changed(); await b.tick();
  assert.deepEqual(await b.ids(),['large'],'Partial generation must preserve last complete state');
  for (const entry of next.slice(1).reverse()) b.notes.set(...entry);
  b.changed(); await b.tick();
  assert.deepEqual(await b.ids(),['large','second']);
  assert.equal(b.host.writes,0);
  await Promise.all([a.account.stop(),b.account.stop()]);
});

test('failed publication retries after restart; other libraries are never published', async () => {
  const a = device('writer');
  await a.add('local');
  a.saved.set('17.'+key+'.0',a.saved.get(a.id));
  a.host.fail=true; a.account.start(); await a.tick();
  assert.equal(a.notes.size,0);
  assert.ok(a.account.status().lastError);
  await a.account.stop(); // a failed final write still leaves the local file intact
  a.host.fail=false; a.account.start(); await a.tick();
  assert.equal(a.host.writes,1);
  assert.equal(a.notes.size,1);
  a.changed(); await a.tick();
  assert.equal(a.host.writes,1,'Identical generation must not trigger repeated native note writes');
  assert.deepEqual(await a.ids(),['local']);
  await a.account.stop();
});

test('one writer shrinking a snapshot retires only its own surplus note chunks', async () => {
  const a=device('writer');
  await a.add('large',11000);
  a.account.start(); await a.tick();
  assert.ok(a.notes.size>1);
  a.notes.set('unrelated','<p>A normal note</p>');
  const local=await a.store.exportReplica(a.id,'writer');
  a.store.exportReplica=async()=>({...local,sequence:local.sequence+1,actions:[],receipts:[]});
  a.account.pageChanged(a.id); await a.tick();
  assert.equal(a.notes.size,2);
  assert.ok(a.notes.has('unrelated'));
  await a.account.stop();
});
