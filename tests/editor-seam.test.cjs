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
  assert(!document.querySelector('#sheet img[src]') && document.getElementById('pdf-toggle')?.hidden,
    'The Zotero editor should keep its native reader and ink-only sidebar');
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
  assert(window.ops[0].op.stroke.width === 4, 'The native sidebar keeps its page-local default pen');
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

function runBrowser(t, exercise, hash, windowSize = '850,720') {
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
      '--window-size='+windowSize,'--virtual-time-budget=6000','--dump-dom',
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

async function exerciseEmbeddedPaper() {
  const assert = (ok, message) => { if (!ok) throw Error(message); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 45));
  const input = document.querySelector('#input');
  const ink = document.querySelector('#ink');
  const sheet = document.querySelector('#sheet');
  const sheetBox = () => sheet.getBoundingClientRect();
  const pageImage = n => sheet.querySelector('img[data-page="' + n + '"]');
  const mark = {id:'saved-margin',color:'#ff0000',width:16,points:[[100,1440,.5]]};
  const current = {pageId:'1.EXAMPLE0.0',pageNumber:1,pageLabel:'1',height:2.5,
    referenceWidthRatio:.5,scroll:{top:.2,pageWidth:1000,paneWidth:420},strokes:[mark]};
  let revision = 0;
  function publish() {
    const state = {...current,title:'Synthetic embedded PDF',pageCount:2,layers:[current],revision:++revision};
    window.publish(state);
    window.dispatchEvent(new CustomEvent('ink-pages-pdf-state',{detail:state}));
  }
  window.inkBridge.fetchPdfPage = async () => {
    // A paragraph line at 0.9 page widths down, level with the saved dot.
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="1000">' +
      '<rect width="400" height="1000" fill="white"/><rect x="20" y="359" width="360" height="3" fill="navy"/></svg>';
    return {count:2,image:new Blob([svg],{type:'image/svg+xml'})};
  };
  function paintedDot() {
    const {data} = ink.getContext('2d').getImageData(0,0,ink.width,ink.height);
    let count=0, x=0, y=0;
    for (let i=0; i<data.length; i+=4) {
      if (data[i]===255 && data[i+1]===0 && data[i+2]===0 && data[i+3]>80) {
        count++; x+=i/4%ink.width; y+=Math.floor(i/4/ink.width);
      }
    }
    if (!count) return null;
    const rect=sheetBox();
    return {x:rect.left+(x/count+.5)*rect.width/ink.width,y:rect.top+(y/count+.5)*rect.height/ink.height};
  }
  async function aligned() {
    for (let i=0;i<30;i++) {
      await settle();
      const img=pageImage(1);
      if (!img?.complete || !img.naturalWidth) continue;
      const rect=img.getBoundingClientRect(), dot=paintedDot();
      if (rect.width>0 && dot && Math.abs(dot.y-(rect.top+rect.width*.9))<1.6 &&
          Math.abs(dot.x-(rect.right+rect.width*.0625))<1.6) return rect;
    }
    throw Error('Raster page and existing right-margin ink did not align inside the same canvas');
  }

  window.dispatchEvent(new CustomEvent('ink-pages-pdf-connection',{detail:'connected'}));
  publish();
  const initial=await aligned();
  // Exercise actual DOM hit testing, not only direct dispatch on the input canvas.
  const penY=initial.top+initial.width*.65;
  const startX=initial.right-initial.width*.12, endX=initial.right+initial.width*.12;
  assert(document.elementFromPoint(startX,penY)===input && document.elementFromPoint(endX,penY)===input,
    'Both the PDF and writing margin must accept the same gesture');
  // Opt decorative layers into hit testing briefly to inspect the actual paint stack.
  const img=pageImage(1);
  img.style.pointerEvents=ink.style.pointerEvents='auto';
  const stack=document.elementsFromPoint(startX,penY);
  assert(stack.indexOf(ink)>=0 && stack.indexOf(img)>stack.indexOf(ink),
    'Ink drawn on paper should paint above the PDF image');
  img.style.pointerEvents=ink.style.pointerEvents='';
  input.setPointerCapture=()=>{};
  function draw(start,end,y) {
    for (const [type,x] of [['pointerdown',start],['pointermove',(start+end)/2],['pointerup',end]]) {
      input.dispatchEvent(new PointerEvent(type,{clientX:x,clientY:y,pointerId:7,pointerType:'pen',
        button:0,buttons:type==='pointerup'?0:1,pressure:.6}));
    }
  }
  draw(startX,endX,penY);
  await settle();
  const op=window.ops.at(-1);
  assert(op?.id===current.pageId && op.op.type==='add','Stroke crossing the paper edge should save once to its PDF page');
  const pts=op.op.stroke.points;
  assert(pts[0][0]<0 && pts.at(-1)[0]>0 && Math.abs(pts[0][1]-1040)<2,
    'On-paper and margin points must use the same stable page coordinates');
  current.strokes.push(op.op.stroke);

  current.scroll={...current.scroll,top:.3};
  publish();
  const scrolled=await aligned();
  assert(Math.abs(scrolled.top-initial.top+initial.width*.1)<1.6,'Page image should follow host scroll with the ink');
  input.dispatchEvent(new WheelEvent('wheel',{deltaX:29,deltaY:17}));
  const panned=await aligned();
  assert(Math.abs(panned.left-scrolled.left+29)<1.6 && Math.abs(panned.top-scrolled.top+17)<1.6,
    'Pan must translate the actual PDF and ink together in both directions');
  document.querySelector('#zoom-in').click();
  const zoomed=await aligned();
  assert(Math.abs(zoomed.width/panned.width-1.25)<.01,'Canvas zoom should resize the PDF image');
  const preHide=paintedDot();
  document.querySelector('#pdf-toggle').click(); await settle();
  const hidden=pageImage(1);
  assert(!hidden || !hidden.getClientRects().length,'Hiding original should remove only the PDF from the visible scene');
  const afterHide=paintedDot();
  assert(afterHide && Math.hypot(afterHide.x-preHide.x,afterHide.y-preHide.y)<1.6,'Toggling the paper moved or removed the ink');
  document.querySelector('#pdf-toggle').click();
  const restored=await aligned();
  assert(Math.abs(restored.width-zoomed.width)<1.6,'Showing the paper should preserve the zoom');
  document.querySelector('#center-canvas').click();
  const centered=await aligned();
  assert(Math.abs(centered.left-scrolled.left)<1.6 && Math.abs(centered.top-scrolled.top)<1.6,
    'Center should restore the whole paper-and-ink camera to the host reading position');
  let requestedFocus;
  window.inkBridge.setFocus = value => { requestedFocus=value; };
  document.getElementById('pdf-next').click();
  assert(requestedFocus?.attachment==='1.EXAMPLE0' && requestedFocus.pageIndex===1,
    'Next should request a new page for this client');
  const count=window.ops.length;
  draw(startX,endX,penY);
  await settle();
  assert(window.ops.length===count,'Page change in flight should not write onto stale geometry');
  const second={...current,pageId:'1.EXAMPLE0.1',pageNumber:2,pageLabel:'2',strokes:[]};
  window.publish({...second,layers:[second],pageCount:2,title:'Synthetic embedded PDF',independent:true,revision:++revision});
  await settle();
  assert(pageImage(2)?.naturalWidth>0 && document.getElementById('page-label').textContent.includes('2'),
    'Navigating should switch both the actual paper and drawing owner');
  draw(startX,endX,penY);
  await settle();
  assert(window.ops.at(-1)?.id===second.pageId,'Writing on an independently viewed page must use that page');
  document.getElementById('pdf-follow').click();
  assert(requestedFocus===null, 'Follow should request the desktop reading position');
  publish(); await aligned();
  window.dispatchEvent(new CustomEvent('ink-pages-pdf-connection',{detail:'closed'}));
  await settle();
  assert(!sheet.querySelector('img[src]'),'Closing the session should release the PDF images');
}

for (const [device, size] of [['wide','850,720'],['narrow','390,820']]) {
  test(device + ' web canvas embeds PDF and keeps ink registered while drawing, scrolling, panning and zooming', t => {
    runBrowser(t, exerciseEmbeddedPaper, '', size);
  });
}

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

async function exerciseWebNib() {
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  const input = document.getElementById('input');
  const ink = document.getElementById('ink');
  input.setPointerCapture = () => {};
  window.inkBridge.fetchPdfPage = async () => ({
    image:new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="600" height="850"/>'], {type:'image/svg+xml'})
  });

  const box = input.getBoundingClientRect();
  const x = Math.floor(box.width / 2), y = Math.floor(box.height / 2);
  // Sum the alpha coverage perpendicular to a straight stroke, including
  // antialiased edge pixels; convert device pixels back to CSS pixels.
  function thickness(canvas) {
    const dpr = canvas.height / box.height;
    const stripe = canvas.getContext('2d').getImageData(
      Math.round(x * canvas.width / box.width), Math.round((y - 16) * dpr), 1, Math.round(32 * dpr)).data;
    let coverage = 0;
    for (let i = 3; i < stripe.length; i += 4) coverage += stripe[i] / 255;
    return coverage / dpr;
  }
  function near(actual, expected, description) {
    if (Math.abs(actual - expected) > 0.25) throw Error(description + ': expected ' + expected + ', got ' + actual);
  }
  function pointer(type, dx, pressure) {
    input.dispatchEvent(new PointerEvent(type,{clientX:box.left+x+dx, clientY:box.top+y,
      pointerId:7, pointerType:'pen', button:0, buttons:type === 'pointerup' ? 0 : 1, pressure}));
  }
  async function line(pressure) {
    pointer('pointerdown',-30,pressure);
    pointer('pointermove',30,pressure);
    await settle();
    const width = thickness(input);
    pointer('pointerup',30,0);
    await settle();
    return {width, stroke:window.ops.at(-1).op.stroke};
  }

  let revision = 0;
  for (const [index, ratio] of [2.4, 0.4].entries()) {
    const layer = {pageId:'1.EXAMPLE0.'+index,pageNumber:index+1,pageLabel:String(index+1),height:1.5,
      referenceWidthRatio:ratio,scroll:{top:0,pageWidth:800,paneWidth:800*ratio},strokes:[]};
    const publish = () => window.publish({...layer,layers:[layer],pageCount:2,revision:++revision});
    document.querySelector('#center-canvas').click();
    publish();
    await settle();
    const fresh = await line(.5);
    near(fresh.width,1.5,'Default web pen width at page calibration ' + ratio);

    // Exercise disk/account replay with the existing page-local width format.
    layer.strokes = [fresh.stroke];
    publish();
    await settle();
    near(thickness(ink),fresh.width,'Committed and previewed widths');
    const historical = {...fresh.stroke,width:4};
    const points = historical.points;
    const scale = 60 / (points.at(-1)[0] - points[0][0]);
    layer.strokes = [historical];
    publish();
    await settle();
    near(thickness(ink),4*scale,'Legacy page-local width');
    input.dispatchEvent(new WheelEvent('wheel',{ctrlKey:true,deltaY:-300*Math.log(2),
      clientX:box.left+x,clientY:box.top+y}));
    await settle();
    near(thickness(ink),8*scale,'Old ink should magnify with the PDF');
    near((await line(.5)).width,1.5,'New pen width while writing at 200%');
    const light = await line(.2), heavy = await line(.9);
    if (heavy.width <= light.width * 1.8) throw Error('Lost pressure variation');
  }

  document.querySelector('#styles').click();
  document.querySelector('#widths button').click();
  if ((await line(.5)).width >= 1.35) throw Error('The thinnest preset should permit finer handwriting');
}

test('web pen keeps a fine input width across page calibrations and writing zoom; saved ink scales with paper', t => {
  runBrowser(t, exerciseWebNib, '');
});
