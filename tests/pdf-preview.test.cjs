const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');

const source = readFileSync(require.resolve('../addon/web/pdf.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

// A controlled transfer and decoder let the test move the camera while images
// are in flight, including the interval before a sharpening pass is displayed.
function preview(t, dpr = 2, storage = new Map()) {
  t.mock.timers.enable({apis:['Date', 'setTimeout']});
  class Element extends EventTarget {
    constructor() {
      super();
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.clientWidth = 1000;
      this.clientHeight = 600;
    }
    append(node) { this.children.push(node); node.parent = this; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); }
    replaceChildren(...nodes) {
      this.children.slice().forEach(n => n.remove());
      nodes.forEach(n => this.append(n));
    }
    removeAttribute(key) { delete this[key]; }
    setAttribute(key,value) { this[key] = value; }
    querySelector(name) { return this[name] ||= new Element(); }
    decode() { return Promise.resolve(); }
  }
  const elements = new Map();
  const document = {
    body:new Element(), createElement:() => new Element(),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id,new Element());
      return elements.get(id);
    }
  };
  const requests = [], urls = new Set(), win = new EventTarget();
  win.devicePixelRatio = dpr;
  win.inkBridge = { fetchPdfPage: (attachment,index,signal,width) => new Promise((resolve,reject) => {
    requests.push({attachment,index,signal,width,done:(bytes = 300) => resolve({image:new Blob([new Uint8Array(bytes)])}),
      fail:() => reject(new Error('network error'))});
    signal.addEventListener('abort',() => reject(new Error('aborted')),{once:true});
  }) };
  let seq = 0;
  const URL = {createObjectURL() {const url = 'blob:test-' + (++seq); urls.add(url); return url;},
    revokeObjectURL(url) {urls.delete(url);}};
  vm.runInNewContext(source,{window:win,location:{hash:''},document,URL,AbortController,Event,CustomEvent,
    sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    setTimeout,clearTimeout,performance:{now:Date.now},devicePixelRatio:dpr,navigator:{}});
  const frame = (index, width) => ({index,width,height:width*1.4,top:0,left:0});
  const render = (index,width,attachment='1.SYNTHPDF') => win.inkPaper.render({
    attachment,pageIndex:index,pageCount:50,locked:false,following:true,frames:[frame(index,width)]});
  const img = () => document.getElementById('pdf-paper').children.find(n => !n.hidden)?.children[0];
  return {requests, urls, win, document, img, render,
    async settle() {t.mock.timers.tick(1000); await flush();}};
}

test('first paint uses a small page; idle and zoom upgrades preserve the decoded paper', async t => {
  const q = preview(t);
  q.render(3, 620);
  assert.equal(q.requests[0].width,384,'first paint should request 384 pixels, not the legacy 1800px image');
  q.requests[0].done();
  await flush();
  const low = q.img().src;
  assert.ok(low);
  assert.equal(q.requests.length,1,'refinement must wait for a stable camera');
  await q.settle();
  const refine = q.requests.at(-1);
  assert.ok(refine.width >= 768);
  assert.equal(q.img().src,low,'preview remains on screen during the detail download');
  refine.done();
  await flush();
  assert.notEqual(q.img().src,low);
  assert.ok(!q.urls.has(low),'release the superseded preview');
  const count = q.requests.length;
  q.render(3,300);
  await q.settle();
  assert.equal(q.requests.length,count,'zooming out reuses the sharp image');
});

test('fast turns cancel obsolete work; an upgrade failure retains readable ink background', async t => {
  const q = preview(t,1);
  q.render(0,640);
  q.requests[0].done(); await flush(); await q.settle();
  const firstURL = q.img().src, oldTransfer = q.requests.at(-1);
  q.render(1,640);
  await flush();
  assert.equal(oldTransfer.signal.aborted,true);
  const newPreview = q.requests.at(-1);
  assert.deepEqual([newPreview.index,newPreview.width],[1,384]);
  newPreview.done(); await flush(); await q.settle();
  const secondURL = q.img().src;
  q.requests.at(-1).fail(); await flush();
  assert.equal(q.img().src,secondURL);
  assert.ok(q.urls.has(secondURL));
  q.render(0,640); await flush();
  assert.equal(q.img().src,firstURL,'returning should immediately reuse the decoded page');
  q.win.dispatchEvent(new CustomEvent('ink-pages-pdf-connection',{detail:'closed'}));
  assert.equal(q.urls.size,0);
});

test('a slow transfer caps automatic detail at CSS resolution and pen-down defers it', async t => {
  const q = preview(t,2);
  q.render(0,620);
  t.mock.timers.tick(800);
  const down = Object.assign(new Event('pointerdown'),{pointerId:7});
  q.document.getElementById('sheet').dispatchEvent(down);
  q.requests[0].done(16384);
  await flush(); await q.settle();
  assert.equal(q.requests.length,1,'leave the link free for ink until pen-up');
  q.win.dispatchEvent(Object.assign(new Event('pointerup'),{pointerId:7}));
  for (let i=0; i<20; i++) q.render(0,620);
  await q.settle();
  assert.deepEqual(q.requests.map(r => r.width),[384,768],'avoid full Retina resolution on slow link');
  q.requests[1].done();
  await flush();
  q.render(0,1250);
  await q.settle();
  assert.equal(q.requests.at(-1).width,1200,'zooming in should request legible detail');
  q.requests.at(-1).done();
  await flush();
});

test('flinging through pages sends the settled page instead of every transient frame', async t => {
  const q = preview(t);
  q.render(0,600);
  for (let i=1; i<=9; i++) {
    t.mock.timers.tick(20);
    q.render(i,600);
    await flush();
  }
  assert.ok(q.requests[0].signal.aborted);
  t.mock.timers.tick(120);
  await flush();
  assert.deepEqual(q.requests.map(r => r.index),[0,9]);
  q.requests[1].done(); await flush();
});

test('hide aborts the active image and blocks page loads through navigation and reconnect', async t => {
  const storage = new Map();
  const q = preview(t,1,storage);
  q.render(0,640);
  q.document.getElementById('pdf-toggle').onclick();
  assert.equal(q.requests[0].signal.aborted,true);
  assert.equal(storage.get('ink-pdf-hidden'),'1');
  q.render(2,1100);
  q.win.dispatchEvent(new CustomEvent('ink-pages-pdf-connection',{detail:'connected'}));
  q.render(0,800,'1.OTHERPDF');
  await q.settle();
  assert.equal(q.requests.length,1);
  q.document.getElementById('pdf-toggle').onclick();
  q.render(0,800,'1.OTHERPDF');
  assert.equal(q.requests.length,2);
});

test('refreshing a hidden tab makes no PDF requests before explicitly showing it', async t => {
  const q = preview(t,1,new Map([['ink-pdf-hidden','1']]));
  q.render(0,620);
  await q.settle();
  assert.equal(q.requests.length,0);
  assert.equal(q.document.getElementById('pdf-toggle').textContent,'显示 PDF');
});
