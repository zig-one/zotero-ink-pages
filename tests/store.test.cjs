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

test('a client can load and edit distant paper without changing another client’s viewport', async () => {
  const {files} = fixture();
  const item = {libraryID:1, key:context.attachmentKey};
  const readerSource = readFileSync(require.resolve('../addon/reader.js'),'utf8');
  const Reader = vm.runInNewContext(readerSource + '\nInkReader;', {Zotero:{Items:{get:() => item}}});
  const adapter = Object.create(Reader.prototype);
  const heights = [880, 460, 1120, 900, 640, 870, 710];
  const widths = [800, 720, 680, 820, 800, 900, 920];
  let top = -60;
  const boxes = heights.map((height,i) => {
    const box = {top, bottom:top+height, height, width:widths[i]};
    top = box.bottom + 13;
    return box;
  });
  const doc = {defaultView:{mozInnerScreenY:30}};
  const viewer = {
    pagesCount:boxes.length, currentPageNumber:1, scrollMode:0, spreadMode:0,
    container:{clientHeight:480, ownerDocument:doc, getBoundingClientRect:() => ({top:30})},
    _getVisiblePages:() => ({views:[{id:1}]}),
    getPageView:index => ({
      viewport:boxes[index],
      div:{isConnected:true, ownerDocument:doc, getBoundingClientRect:() => boxes[index]}
    })
  };
  const view = {_iframeWindow:{PDFViewerApplication:{pdfViewer:viewer}}};
  const nativeReader = {itemID:1};
  adapter.activeReader = () => nativeReader;
  adapter.pdfView = () => view;
  adapter.preferredWidth = 480;
  const store = new InkStore(files,(context,range) => adapter.canvasLayers(context, range),
    (context,index,browse) => adapter.focusPage(context,index,browse));
  const layers = adapter.pageLayers(nativeReader,viewer,0,view,item);
  store.selectPage({...context,...layers[0], pageCount:boxes.length, layers});
  const desk = await store.state('desktop');
  const tablet = await store.state('tablet');
  const farPageId = store.id(item.libraryID,item.key,5);
  const range = {
    pageId:desk.pageId, from:(boxes[5].top-boxes[0].top+20)/widths[0],
    to:(boxes[5].top-boxes[0].top+360)/widths[0]
  };
  assert.deepEqual(Array.from(desk.layers,l => l.pageNumber),[1,2]);
  const panned = await store.state('tablet',tablet.revision,range);
  assert.equal(panned.viewport.from,range.from);
  const far = panned.layers.find(l => l.pageId===farPageId);
  assert.ok(far, 'Page 6 should be exposed to the panned tablet');
  assert.equal(far.scroll.pageWidth,widths[5]);
  assert.ok(Math.abs(far.scroll.top - (30-boxes[5].top)/widths[5]) < 1e-10);
  assert.equal((await store.state('tablet',panned.revision,range)).revision,panned.revision);
  const slightlyMoved = {...range, from:range.from+.01, to:range.to+.01};
  const delta = await store.state('tablet',panned.revision,slightlyMoved);
  assert.equal(delta.viewportOnly,true);
  assert.equal(delta.viewport.from,slightlyMoved.from);
  await assert.rejects(store.submit('desktop',farPageId,stroke('unauthorized'),'req'));
  await store.submit('tablet',farPageId,stroke('here'),'req');
  assert.deepEqual(ids((await store.state('tablet',null,range)).layers.find(l=>l.pageId===farPageId)),['here']);
  assert.deepEqual(Object.keys(await store.state('desktop',desk.revision)),['revision']);
  for (const invalidRange of [{...range,to:range.from},{...range,pageId:farPageId}]) {
    const fallback = await store.state('tablet',null,invalidRange);
    assert.equal(fallback.viewport,null);
    assert.deepEqual(Array.from(fallback.layers,l => l.pageNumber),[1,2]);
  }
  const beyond = await store.state('tablet',null,{pageId:desk.pageId,from:1000,to:1000.75});
  assert.ok(beyond.layers.some(l => l.pageNumber===7),'The last page anchors free space beyond the PDF');
  // The PDF and drawing surface turn together on this client only.
  const focus = {attachment:'1.' + item.key,pageIndex:5};
  const local = await store.state('tablet',null,null,focus);
  assert.equal(local.independent,true);
  assert.equal(local.pageId,farPageId);
  assert.equal(local.scroll.top,0);
  assert.deepEqual(ids(local),['here']);
  assert.equal((await store.state('desktop')).pageNumber,1);
  assert.equal((await store.state('tablet',null,null,{...focus,attachment:'2.'+item.key})).pageNumber,1);
  assert.equal((await store.state('tablet',null,null,{...focus,pageIndex:20})).pageNumber,1);
  // Single-page layouts may detach page DOM; the web paper keeps a vertical
  // layout from page dimensions without navigating the desktop reader.
  viewer.scrollMode = 3;
  const single = await store.state('tablet',null,null,focus);
  assert.equal(single.pageNumber,6);
  assert.ok(single.layers.every(l => l.scroll.pageWidth===widths[l.pageNumber-1]));
  assert.equal(viewer.currentPageNumber,1);
  viewer.scrollMode = 0;
  // The host changed tabs before its regular context update. Stale geometry
  // requests cannot cause another attachment to leak into the current state.
  item.key = 'ZZ2CD345';
  assert.equal((await store.state('tablet',null,range)).viewport,null);
});
