const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const storeSource = readFileSync(require.resolve('../addon/store.js'), 'utf8');
const InkStore = vm.runInNewContext(storeSource + '\nInkStore;');
const context = {libraryID:1, attachmentKey:'AB2CD345', pageIndex:2, pageLabel:'iii', title:'Test', locked:false};
const stroke = id => ({type:'add',stroke:{id,color:'#345678',width:4,points:[[1,2,.2],[2,4,.8]]}});
function fixture() {
  const saved = new Map();
  const files = {
    read:async id => saved.get(id),
    save:async (id,data) => saved.set(id,JSON.parse(JSON.stringify(data))),
    list:async prefix => [...saved.keys()].filter(id => id.startsWith(prefix))
  };
  const store = new InkStore(files);
  store.selectPage(context);
  return {store,files};
}
const ids = state => Array.from(state.strokes, s => s.id);

test('concurrent strokes, retry, independent undo and overlapping erasures', async () => {
  const {store} = fixture();
  const {pageId} = await store.state('desktop');
  await store.state('tablet');
  await Promise.all([
    store.submit('desktop',pageId,stroke('a'),'req1'),
    store.submit('tablet',pageId,stroke('b'),'req2')
  ]);
  await store.submit('tablet',pageId,stroke('b'),'req2');
  assert.deepEqual(ids(await store.state('desktop')),['a','b']);
  await store.submit('desktop',pageId,{type:'undo'},'req3');
  assert.deepEqual(ids(await store.state('desktop')),['b']);
  await store.submit('desktop',pageId,{type:'redo'},'req4');
  for (const actor of ['desktop','tablet']) await store.submit(actor,pageId,{type:'erase',ids:['a']},'erase');
  await store.submit('desktop',pageId,{type:'undo'},'undo-erase');
  assert.deepEqual(ids(await store.state('desktop')),['b']);
  await store.submit('tablet',pageId,{type:'undo'},'undo-erase');
  assert.deepEqual(ids(await store.state('desktop')),['a','b']);
});

test('late stroke lands on original page; attachment and library keys remain independent', async () => {
  const {store,files} = fixture();
  const {pageId} = await store.state('desktop');
  store.selectPage({...context,pageIndex:3});
  await store.submit('desktop',pageId,stroke('oldpage'),'req');
  assert.deepEqual(ids(await store.state('desktop')),[]);
  const restart = new InkStore(files);
  restart.selectPage(context);
  assert.deepEqual(ids(await restart.state('desktop')),['oldpage']);
  const [entry] = await restart.pages(1,context.attachmentKey);
  assert.equal(entry.pageIndex,2);
  assert.equal(entry.pageLabel,'iii');
  for (const other of [{attachmentKey:'ZZ2CD345'},{libraryID:5}]) {
    restart.selectPage({...context,...other});
    assert.deepEqual(ids(await restart.state('desktop')),[]);
  }
});

test('persistence failure leaves previous revision and retry is safe', async () => {
  const {store,files} = fixture();
  const before = await store.state('desktop');
  const save = files.save;
  files.save=async () => {throw new Error('disk full')};
  await assert.rejects(store.submit('desktop',before.pageId,stroke('a'),'req'),/disk full/);
  assert.equal((await store.state('desktop')).revision,before.revision);
  files.save=save;
  await store.submit('desktop',before.pageId,stroke('a'),'req');
  assert.deepEqual(ids(await store.state('desktop')),['a']);
  await assert.rejects(store.submit('unpaired',before.pageId,stroke('b'),'x'));
});

test('scrolling sends a small viewport update, and editing it persists the page scale', async () => {
  const {store, files} = fixture();
  const scroll = {top:0.2, pageWidth:900, paneWidth:450};
  store.selectPage({...context, scroll});
  const before = await store.state('tablet');
  assert.equal(before.referenceWidthRatio, 0.5);
  await store.submit('tablet', before.pageId, stroke('a'), 'first');
  const drawn = await store.state('tablet', before.revision);
  assert.deepEqual(ids(drawn), ['a']);
  const moved = {top:0.4, pageWidth:1200, paneWidth:450};
  store.selectPage({...context, scroll:moved});
  const delta = await store.state('tablet', drawn.revision);
  assert.equal(delta.viewportOnly, true);
  assert.equal(delta.strokes, undefined);
  assert.equal(delta.scroll.top, 0.4);
  assert.equal(delta.referenceWidthRatio, 0.5);
  assert.equal(delta.inkRevision, drawn.inkRevision);
  const unchanged = await store.state('tablet', delta.revision);
  assert.deepEqual(Object.keys(unchanged), ['revision']);
  const restart = new InkStore(files);
  restart.selectPage({...context, scroll:moved});
  const restored = await restart.state('tablet');
  assert.equal(restored.referenceWidthRatio, 0.5);
  assert.deepEqual(ids(restored), ['a']);
  store.selectPage({...context, pageIndex:3, scroll:moved});
  const nextPage = await store.state('tablet', delta.revision);
  assert.deepEqual(ids(nextPage), []);
  assert.equal(nextPage.viewportOnly, undefined);
});

test('crossing ink remains available after the PDF reader changes its current page', async () => {
  const {store} = fixture();
  const one = {pageIndex:0, pageLabel:'1', height:1.4, scroll:{top:1.2,pageWidth:900,paneWidth:420}};
  const two = {pageIndex:1, pageLabel:'2', height:1.4, scroll:{...one.scroll,top:-0.2}};
  const layers = [one,two];
  store.selectPage({...context,...one,layers});
  const first = await store.state('desktop');
  await store.submit('desktop',first.pageId,stroke('crossing'),'seam');
  store.selectPage({...context,...two,layers});
  const next = await store.state('tablet');
  assert.deepEqual(ids(next.layers.find(l => l.pageId === first.pageId)),['crossing']);
  await store.submit('tablet', first.pageId, stroke('neighbor'), 'adjacent');
  const update = await store.state('desktop',next.revision);
  assert.deepEqual(ids(update.layers[0]),['crossing','neighbor']);
});

test('an older page can supply ink several page heights away after a restart', async () => {
  const {store,files} = fixture();
  const scroll = {top:0,pageWidth:900,paneWidth:450};
  store.selectPage({...context,pageIndex:0,scroll});
  const {pageId} = await store.state('desktop');
  const op = stroke('long');
  op.stroke.points = [[20,-200,.5],[25,8400,.9]];
  await store.submit('desktop',pageId,op,'long-stroke');
  const restarted = new InkStore(files);
  const bounds = () => Array.from(restarted.getInkBounds(1,context.attachmentKey));
  bounds();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bounds()[0].pageIndex,0);
  assert.ok(bounds()[0].minY <= -200 && bounds()[0].maxY >= 8400);
  assert.equal(bounds()[0].referenceWidthRatio,.5);
  const far = {pageIndex:4,pageLabel:'5',scroll};
  restarted.selectPage({...context,...far,layers:[
    {pageIndex:0,pageLabel:'1',scroll:{...scroll,top:5.2}},far
  ]});
  const shared = await restarted.state('tablet');
  assert.deepEqual(ids(shared.layers[0]),['long']);
  assert.deepEqual(ids(shared),[]);
});
