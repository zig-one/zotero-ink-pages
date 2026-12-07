const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const storeSource = readFileSync(require.resolve('../addon/store.js'), 'utf8');
const InkStore = vm.runInNewContext(storeSource + '\nInkStore;');
const copy = value => JSON.parse(JSON.stringify(value));

// Real installations can assign different numeric IDs to the same account library.
function machine(libraryID, ratio, saved = new Map()) {
  const files = {
    read:async id => saved.get(id),
    save:async (id, page) => saved.set(id,copy(page)),
    list:async prefix => [...saved.keys()].filter(id => id.startsWith(prefix))
  };
  const store = new InkStore(files);
  store.selectPage({libraryID,attachmentKey:'AB2CD345',pageIndex:1,pageLabel:'ii',
    scroll:{top:0,pageWidth:1000,paneWidth:ratio * 1000},title:'Test',locked:false});
  return {store, saved, files, pageId:store.id(libraryID,'AB2CD345',1)};
}
const add = (id,x,y) => ({type:'add',stroke:{id,color:'#334455',width:4,points:[[x,y,.6]]}});
const normalized = state => Array.from(state.strokes,s => [
  s.id, s.width*state.referenceWidthRatio,
  s.points[0][0]*state.referenceWidthRatio, s.points[0][1]*state.referenceWidthRatio, s.points[0][2]
]);
const DESKTOP = 'desktop';

test('offline edits merge by source, preserve normalized geometry and local undo, and never echo', async () => {
  const a = machine(1,.5), b = machine(9,.25);
  const changes = [];
  a.store.onLocalWrite = id => changes.push(id);
  await Promise.all([a.store.state(DESKTOP),b.store.state(DESKTOP)]);
  await a.store.submit(DESKTOP,a.pageId,add('a',12,48),'write-a');
  await b.store.submit(DESKTOP,b.pageId,add('b',48,64),'write-b');
  const a1 = await a.store.exportReplica(a.pageId,'laptop');
  const b1 = await b.store.exportReplica(b.pageId,'desktop-pc');
  assert.equal(await b.store.importReplica(b.pageId,a1,'desktop-pc'),true);
  assert.equal(await a.store.importReplica(a.pageId,b1,'laptop'),true);
  const merged = [['a',2,6,24,.6],['b',1,12,16,.6]];
  assert.deepEqual(normalized(await a.store.state(DESKTOP)),merged);
  assert.deepEqual(normalized(await b.store.state(DESKTOP)),merged);
  assert.deepEqual(copy(await a.store.exportReplica(a.pageId,'laptop')),copy(a1));
  assert.deepEqual(changes,[a.pageId]);

  // Erase a foreign stroke on A while B undoes its own addition offline.
  await a.store.submit(DESKTOP,a.pageId,{type:'erase',ids:['b']},'erase-b');
  await b.store.submit(DESKTOP,b.pageId,{type:'undo'},'undo-b');
  const a2 = await a.store.exportReplica(a.pageId,'laptop');
  const b2 = await b.store.exportReplica(b.pageId,'desktop-pc');
  await b.store.importReplica(b.pageId,a2,'desktop-pc');
  await a.store.importReplica(a.pageId,b2,'laptop');
  await b.store.submit(DESKTOP,b.pageId,{type:'redo'},'redo-b');
  assert.deepEqual(normalized(await b.store.state(DESKTOP)),merged.slice(0,1));
  await a.store.submit(DESKTOP,a.pageId,{type:'undo'},'undo-erase-b');
  await a.store.importReplica(a.pageId,await b.store.exportReplica(b.pageId,'desktop-pc'),'laptop');
  await b.store.importReplica(b.pageId,await a.store.exportReplica(a.pageId,'laptop'),'desktop-pc');
  assert.deepEqual(normalized(await a.store.state(DESKTOP)),merged);
  assert.deepEqual(normalized(await b.store.state(DESKTOP)),merged);

  assert.equal(await a.store.importReplica(a.pageId,b1,'laptop'),false);
  const restarted = machine(1,.9,a.saved);
  assert.deepEqual(normalized(await restarted.store.state(DESKTOP)),merged);
});

test('format-1 migrations, remote-only pages, duplicates, self restore and retried undos', async () => {
  const a = machine(2,.5), b = machine(5,.25);
  a.saved.set(a.pageId,{
    format:1,revision:7,label:'ii',referenceWidthRatio:.5,
    actions:[{type:'add',actor:DESKTOP,active:true,stroke:add('legacy',12,48).stroke}],
    receipts:[{actor:DESKTOP,id:'legacy-write'}]
  });
  const old = await a.store.exportReplica(a.pageId,'computerA');
  assert.equal(old.sequence,7);
  await b.store.importReplica(b.pageId,old,'computerB');
  assert.equal(await b.store.exportReplica(b.pageId,'computerB'),null);
  assert.equal((await b.store.state(DESKTOP)).canUndo,false);
  assert.equal((await b.store.pages(5,'AB2CD345'))[0].pageIndex,1);

  // A manual copy from before account sync can already exist on both computers.
  await a.store.importReplica(a.pageId,{...old,deviceId:'computerB'},'computerA');
  assert.equal((await a.store.state(DESKTOP)).strokes.length,1);
  await a.store.submit(DESKTOP,a.pageId,{type:'erase',ids:['legacy']},'erase-legacy');
  await a.store.submit(DESKTOP,a.pageId,{type:'undo'},'undo-legacy');
  const current = await a.store.exportReplica(a.pageId,'computerA');
  const restore = machine(3,.7);
  await restore.store.importReplica(restore.pageId,current,'computerA');
  await restore.store.state(DESKTOP);
  await restore.store.submit(DESKTOP,restore.pageId,{type:'undo'},'undo-legacy');
  assert.equal((await restore.store.state(DESKTOP)).strokes.length,1);
  assert.deepEqual(copy(await restore.store.exportReplica(restore.pageId,'computerA')),copy(current));
});

test('incoming corruption or failed disk commits cannot wipe ink; local writes and incoming snapshots serialize', async () => {
  const a = machine(1,.5), b = machine(2,.8);
  await a.store.state(DESKTOP);
  await a.store.submit(DESKTOP,a.pageId,add('a',10,12),'a-write');
  const good = await a.store.exportReplica(a.pageId,'A');
  const bad = copy(good);
  bad.actions[0].stroke.points[0][0] = Infinity;
  await assert.rejects(b.store.importReplica(b.pageId,bad,'B'),/同步记录/);
  await assert.rejects(b.store.importReplica('../ink-pages/other',good,'B'),/同步标识/);
  const write = b.files.save;
  b.files.save = async () => {throw new Error('disk full')};
  await assert.rejects(b.store.importReplica(b.pageId,good,'B'),/disk full/);
  assert.equal((await b.store.state(DESKTOP)).strokes.length,0);
  b.files.save = write;
  await Promise.all([
    b.store.importReplica(b.pageId,good,'B'),
    b.store.submit(DESKTOP,b.pageId,add('b',4,8),'b-write'),
    b.store.importReplica(b.pageId,good,'B')
  ]);
  assert.equal((await b.store.state(DESKTOP)).strokes.length,2);
  assert.equal((await b.store.exportReplica(b.pageId,'B')).sequence,1);
});
