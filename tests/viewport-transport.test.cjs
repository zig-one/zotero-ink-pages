const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {webcrypto} = require('node:crypto');
const vm = require('node:vm');

test('panning reuses downloaded ink while acknowledging the latest camera range', async () => {
  const pageId = '1.EXAMPLE0.0';
  const stroke = {id:'saved',points:[[0,0,.5],[1,1,.8]]};
  const layer = {pageId,strokes:[stroke]};
  const queries = [], snapshots = [];
  const window = new EventTarget();
  let reply, seen;
  const first = new Promise(resolve => { seen = resolve; });
  // Stub only the network and the periodic timer. Explicit setViewport calls
  // still wake the same serialized refresh path used by the tablet browser.
  vm.runInNewContext(readFileSync(require.resolve('../addon/web/transport.js'),'utf8'), {
    window, document:new EventTarget(), location:{hash:'#token=demo'}, history:{replaceState(){}},
    sessionStorage:{getItem(){},setItem(){}}, crypto:webcrypto, URLSearchParams, AbortController,
    CustomEvent, performance, setTimeout:() => 1, clearTimeout(){},
    fetch:async url => {
      const query = new URL(url,'http://localhost').searchParams;
      queries.push(query);
      const partial = query.get('since') === 'ink/1';
      const viewport = query.has('anchor') ? {pageId,from:+query.get('from'),to:+query.get('to')} : null;
      const state = partial
        ? {viewportOnly:true,revision:'ink/2',inkRevision:'ink',pageId,viewport,layers:[{pageId}]}
        : {revision:'ink/1',inkRevision:'ink',pageId,layers:[layer],viewport};
      return {ok:true,status:200,json:async () => state};
    }
  });
  window.inkBridge.subscribe(state => {snapshots.push(state); (reply || seen)();}, () => {});
  await first;
  await new Promise(resolve => setImmediate(resolve));
  const second = new Promise(resolve => {reply = resolve;});
  window.inkBridge.setViewport({pageId,from:0.25,to:1.25});
  // A dropped revision would cause this fixture to return the full ink history.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries[1].get('since'),'ink/1');
  await second;
  assert.equal(snapshots[1].layers[0].strokes,snapshots[0].layers[0].strokes);
  assert.equal(snapshots[1].viewport.from,.25);
});
