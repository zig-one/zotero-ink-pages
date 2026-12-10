const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');

const source = readFileSync(require.resolve('../addon/bridge.js'),'utf8');
const InkBridge = runInNewContext(source + '\nInkBridge', {
  Cu:{waiveXrays:value=>value, cloneInto:value=>value, createObjectIn:()=>({})},
  Uint8Array, URLSearchParams, atob
});

// A PDF.js page double records actual render sizes, including scale/rotation.
function fixture() {
  const renders = [];
  const canvas = () => ({
    getContext(){ return {canvas:this}; },
    toDataURL(){ return 'data:image/jpeg;base64,/9j/2Q=='; },
    toBlob(callback,mime,quality) {
      assert.equal(mime,'image/jpeg');
      assert.ok(quality > 0 && quality <= 1);
      callback(new Blob([Uint8Array.of(255,216,255,217)], {type:mime}));
    }
  });
  const pdf = {numPages:8, async getPage(number) {
    return {rotate:0,
      getViewport({scale,rotation}) {
        return {width:scale*(rotation ? 810 : 540),height:scale*(rotation ? 540 : 810)};
      },
      render({canvasContext}) {
        renders.push([number,canvasContext.canvas.width,canvasContext.canvas.height]);
        return {promise:Promise.resolve()};
      }
    };
  }};
  const win = {document:{createElementNS:canvas},PDFViewerApplication:{pdfDocument:pdf,pdfViewer:{pagesRotation:0}}};
  const bridge = new InkBridge({getCurrentPage:()=>({libraryID:1,attachmentKey:'DEMOPAGE'}),
    getPdfView:()=>({attachment:'1.DEMOPAGE',view:{_iframeWindow:win}}), log:()=>{}});
  const session = {previews:new Map(), previewJobs:new Map()};
  bridge.session = session;
  bridge.reply = (response,code,type,bytes) => Object.assign(response,{code,type,bytes});
  async function request(width, page=0) {
    const query = new URLSearchParams({attachment:'1.DEMOPAGE',page});
    if (width!==undefined) query.set('width',width);
    const response = {setHeader(){}};
    await bridge.preview(session,{queryString:query.toString()},response);
    return response;
  }
  return {bridge,session,renders,request,win};
}

test('first paint uses a small raster and does not reuse it for a sharper tier or different rotation',async()=>{
  const {request,renders,win} = fixture();
  const [first,second] = await Promise.all([request(384),request(384)]);
  assert.equal(first.code,200);
  assert.deepEqual(first.bytes,second.bytes);
  assert.deepEqual(renders,[[1,384,576]]);
  await request(700); // both CSS widths fit the same 768px tier
  await request(768);
  assert.deepEqual(renders,[[1,384,576],[1,768,1152]]);
  win.PDFViewerApplication.pdfViewer.pagesRotation=90;
  await request(384);
  assert.deepEqual(renders.at(-1),[1,384,256]);
  await request(); // older clients omit the tier
  assert.deepEqual(renders.at(-1),[1,1800,1200]);
});

test('render settings stay bounded and closing a session mid-render suppresses image bytes',async()=>{
  const {request,bridge,session,renders} = fixture();
  await assert.rejects(request('abc'),{status:400});
  await assert.rejects(request('-5'),{status:400});
  for(let page=0;page<8;page++) {
    for (const width of [384,1800]) await request(width,page);
  }
  assert.ok(session.previews.size <= 8);
  const last = request(1200,7);
  bridge.session=null;
  await assert.rejects(last,{status:410});
  assert.equal(renders.at(-1)[1],1200);
});
