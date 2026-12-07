const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

function installTestBridge() {
  window.requestAnimationFrame = callback => setTimeout(callback, 1);
  // Headless virtual time does not guarantee a compositor tick before DOM dump.
  window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback(); }
  };
  window.ops = [];
  window.inkBridge = {
    subscribe(receive, connection) { window.publish = receive; connection('connected'); },
    async submit(id, op) { window.ops.push({id, op}); }
  };
}

async function exerciseSeam() {
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  const canvas = document.querySelector('#ink');
  const input = document.querySelector('#input');
  const width = document.querySelector('#sheet').clientWidth;
  const layer = (index, top) => ({
    pageId:'1.EXAMPLE0.' + index, pageNumber:index + 1, pageLabel:String(index + 1),
    height:380 / width, scroll:{top:top / width, pageWidth:width, paneWidth:width},
    referenceWidthRatio:800 / width, strokes:[], canUndo:false, canRedo:false
  });
  const first = layer(0, 100), second = layer(1, -300);
  // A stroke anchored on page 1 extends into the visible top of page 2.
  first.strokes.push({id:'seam', color:'#ff0000', width:8, points:[[190,380,0.5],[210,445,0.5]]});
  const redPixels = () => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let i=0; i<data.length; i+=4) {
      if (data[i] > 240 && data[i+1] < 15 && data[i+2] < 15 && data[i+3] > 80) count++;
    }
    return count;
  };
  let revision=0;
  const show = current => window.publish({...current, title:'Fixture', layers:[first,second], revision:++revision});
  show(first);
  await settle();
  const before = redPixels();
  assert(before > 20, 'Fixture stroke must be visible');
  show(second);
  await settle();
  assert(redPixels() === before, 'Original page ink disappeared on active-page change');

  show(first);
  await settle();
  const rect = input.getBoundingClientRect();
  // Synthetic pointers have no native capture target.
  input.setPointerCapture = () => {};
  function pointer(type, x, y) {
    input.dispatchEvent(new PointerEvent(type, {
      clientX:rect.left + x, clientY:rect.top + y, pointerId:3, pointerType:'pen',
      button:0, buttons:type === 'pointerup' ? 0 : 1, pressure:0.5
    }));
  }
  pointer('pointerdown', 300, 355);
  pointer('pointerup', 315, 370);
  await settle();
  assert(window.ops[0]?.id === second.pageId, 'Ink should be saved under the page beneath the pen');
  assert(Math.abs(window.ops[0].op.stroke.points[0][1] - 55) < 1, 'Wrong page-local Y coordinate');

  first.canUndo = second.canUndo = true;
  second.strokes.push({id:'next', color:'#0000ff', width:6, points:[[197,4,0.5]]});
  show(first);
  await settle();
  document.querySelector('[data-tool="erase"]').click();
  pointer('pointerdown', 197, 304);
  pointer('pointerup', 197, 304);
  await settle();
  assert(window.ops.slice(-2).map(entry => entry.op.ids?.[0]).join() === 'seam,next',
    'Erasing a seam should hit ink stored on either page');
  document.querySelector('#undo').click();
  await settle();
  assert(window.ops.slice(-2).every(entry => entry.op.type === 'undo') &&
    window.ops.slice(-2).map(entry => entry.id).join() === [first.pageId,second.pageId].join(),
    'Undo should reverse the whole eraser gesture');
  second.strokes = [];
  show(first);
  await settle();
  document.querySelector('#zoom-in').click();
  input.dispatchEvent(new WheelEvent('wheel', {deltaY:1100}));
  await settle();
  assert(redPixels() === 0, 'Viewport was not panned away');
  document.querySelector('#center-canvas').click();
  await settle();
  assert(redPixels() === before, 'Return to center should restore aligned viewport');
}

function runBrowser(t, exercise, hash) {
  const chrome = process.env.CHROME_BIN || 'google-chrome';
  if (spawnSync(chrome, ['--version']).error?.code === 'ENOENT') {
    return t.skip('Set CHROME_BIN to a Chromium executable for the browser test');
  }
  const source = path.resolve(__dirname, '../addon/web');
  const temp = mkdtempSync(path.join(tmpdir(), 'ink-editor-test-'));
  try {
    for (const name of ['app.js','style.css','pdf.js']) copyFileSync(path.join(source,name), path.join(temp,name));
    writeFileSync(path.join(temp,'transport.js'), '(' + installTestBridge + ')()');
    const html = readFileSync(path.join(source,'index.html'),'utf8')
      .replace('</body>', '<script>addEventListener("load",()=>(' + exercise
        + ')().then(()=>document.body.dataset.test="pass",err=>document.body.dataset.test=String(err)))</script></body>');
    writeFileSync(path.join(temp,'index.html'),html);
    const result = spawnSync(chrome, ['--headless=new','--disable-gpu','--no-first-run',
      '--window-size=850,720','--virtual-time-budget=6000','--dump-dom',
      '--user-data-dir='+path.join(temp,'profile'),pathToFileURL(path.join(temp,'index.html')).href + hash],
    {encoding:'utf8',timeout:20000});
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stdout.match(/<body[^>]*data-test="([^"]*)"/)?.[1], 'pass');
  } finally {
    rmSync(temp, {recursive:true, force:true, maxRetries:3});
  }
}

test('neighboring ink survives a page switch and new strokes use the PDF page under the pen', t => {
  runBrowser(t, exerciseSeam, '#desktop');
});

async function exercisePreview() {
  window.inkBridge.fetchPdfPage = async () => ({
    count:2, image:new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1000"></svg>'],
      {type:'image/svg+xml'})
  });
  const current = {pageId:'1.EXAMPLE0.0', pageNumber:1, pageCount:2, pageLabel:'1',
    referenceWidthRatio:0.5, scroll:{top:0.2,pageWidth:1000,paneWidth:420}, height:2.5,
    strokes:[{id:'mark',color:'#ff0000',width:12,points:[[100,800,0.5]]}]};
  let revision=0;
  async function check(top) {
    current.scroll = {...current.scroll, top};
    const state = {...current,title:'PDF alignment',layers:[current],revision:++revision};
    window.publish(state);
    window.dispatchEvent(new CustomEvent('ink-pages-pdf-state', {detail:state}));
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve=>setTimeout(resolve,35));
      const rect = window.inkPdfLayout()?.get(0);
      if (!rect) continue;
      const canvas=document.querySelector('#ink');
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      let count=0, sum=0;
      for (let i=0;i<pixels.length;i+=4) {
        if (pixels[i]===255 && pixels[i+1]===0 && pixels[i+3]>80) {
          sum+=Math.floor(i/4/canvas.width); count++;
        }
      }
      const expected = rect.top + rect.width * 0.5;
      if (count && Math.abs(sum/count-expected)<1.5) return;
    }
    throw Error('Tablet ink does not line up with its paragraph at scroll ' + top);
  }
  await check(0.2);
  await check(0.3);
}

test('in tablet split view ink follows the actual PDF preview at its rendered width', t => {
  runBrowser(t, exercisePreview, '');
});

async function exerciseUnboundedViewport() {
  const settle = () => new Promise(resolve => setTimeout(resolve, 80));
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  const input = document.getElementById('input');
  const ink = document.getElementById('ink');
  const width = input.clientWidth;
  const pageHeights = [870, 515, 780, 655, 930, 605, 910];
  const tops = [];
  let bottom = 0;
  const layout = pageHeights.map((height, i) => {
    const top = bottom;
    tops.push(top);
    bottom += height + 12;
    return {
      pageId:'1.EXAMPLE0.' + i, pageNumber:i + 1, pageLabel:String(i + 1),
      height:height / width,
      scroll:{top:-top / width, pageWidth:width, paneWidth:width},
      referenceWidthRatio:800 / width, strokes:[], canUndo:false, canRedo:false
    };
  });
  layout[5].strokes = [{id:'far-mark', color:'#ff0000', width:12, points:[[250,155,0.5]]}];
  const context = { ...layout[0], title:'Variable page sizes', pageCount:layout.length };
  let revision = 1;
  const emit = (layers, viewport = null) => {
    window.publish({...context, viewport, layers, revision:revision++});
  };
  // Model the host serving only the PDF's visible layer(s), plus the layers
  // actually requested by this client. Unknown page heights cannot be guessed
  // from page 1; the alternating heights exercise document-relative geometry.
  let acknowledge;
  const firstAcknowledgement = new Promise(resolve => { acknowledge = resolve; });
  window.inkBridge.setViewport = async viewport => {
    if (!viewport) { emit(layout.slice(0, 2)); return; }
    assert(viewport.pageId === context.pageId, 'Viewport must refer to the selected PDF page');
    const from = viewport.from * width, to = viewport.to * width;
    assert(Number.isFinite(from) && Number.isFinite(to) && to > from, 'Invalid drawing viewport');
    const hits = layout.filter((layer,i) => tops[i] <= to && tops[i] + pageHeights[i] >= from);
    if (to <= 0) hits.push(layout[0]);
    if (from >= bottom - 12) hits.push(layout.at(-1));
    await firstAcknowledgement;
    emit([...new Set([layout[0],layout[1],...hits])], viewport);
  };
  emit(layout.slice(0, 2));

  async function pan(x, y) {
    input.dispatchEvent(new WheelEvent('wheel', {deltaX:x, deltaY:y}));
    await settle();
  }
  async function dot(x, y) {
    const rect = input.getBoundingClientRect();
    input.setPointerCapture = () => {};
    for (const type of ['pointerdown','pointerup']) {
      input.dispatchEvent(new PointerEvent(type, {
        clientX:rect.left+x, clientY:rect.top+y, pointerId:1, pointerType:'pen',
        pressure:.5, button:0, buttons:type==='pointerup'?0:1
      }));
    }
    await settle();
    return window.ops.at(-1);
  }
  await pan(0,tops[5]);
  await dot(290,190);
  assert(window.ops.every(op => op.id === layout[5].pageId),
    'A gesture before the new viewport arrives must not use stale page ownership');
  acknowledge();
  await settle();
  const ratio = ink.width / width;
  const pixel = ink.getContext('2d').getImageData(Math.round(250*ratio),Math.round(155*ratio),1,1).data;
  assert(pixel[0]>240 && pixel[1]<20 && pixel[3]>80, 'Ink on page 6 must appear when the drawing viewport reaches it');
  const far = await dot(280,210);
  assert(far?.id===layout[5].pageId, 'Drawing should anchor to page 6, independently of the PDF scroll');
  const firstPoint = far.op.stroke.points[0];
  assert(Math.abs(firstPoint[0]-280)<1 && Math.abs(firstPoint[1]-210)<1, 'Stroke has incorrect page-relative position');

  await pan(20000,bottom-tops[5]+12000);
  const after = await dot(280,210);
  assert(after?.id===layout.at(-1).pageId, 'Ink beyond the last PDF page must anchor to that page');
  assert(after.op.stroke.points[0][0]>20000 && after.op.stroke.points[0][1]>12000,
    'Ink coordinates were clipped to the edges of the document');
  await pan(-40000,-bottom-24000);
  const before = await dot(280,210);
  assert(before?.id===layout[0].pageId && before.op.stroke.points[0][0]<-19000 && before.op.stroke.points[0][1]<-11000,
    'Ink above and left of the first page must remain writable');
  document.getElementById('center-canvas').click();
  await settle();
  const centered = await dot(280,210);
  assert(centered?.id===layout[0].pageId && Math.abs(centered.op.stroke.points[0][1]-210)<1,
    'Returning to center should recover the computer reading position');

  context.locked = true;
  emit(layout.slice(0,2));
  await pan(0,tops[1]+130);
  const locked = await dot(250,155);
  assert(locked?.id===context.pageId && locked.op.stroke.points[0][1]>pageHeights[0],
    'The locked page must own new ink written in its extended space');
}

test('panning across the document loads distant pages and preserves unlimited space beyond the paper', t => {
  runBrowser(t, exerciseUnboundedViewport, '#desktop');
});
