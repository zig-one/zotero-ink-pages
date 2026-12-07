const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');

const item = {id:3, libraryID:1, key:'WIDTHTST', getDisplayTitle:() => 'Synthetic calibration'};
const Reader = vm.runInNewContext(readFileSync(require.resolve('../addon/reader.js'),'utf8') + '\nInkReader;',
  {Zotero:{Items:{get:() => item}}});
const doc = {defaultView:{mozInnerScreenY:0}};

function paper(width, height, contentWidth = width, contentHeight = height, border = 0) {
  return {
    viewport:{width, height},
    div:{isConnected:true, clientWidth:contentWidth, clientHeight:contentHeight, ownerDocument:doc,
      getBoundingClientRect() {
        return {top:0, bottom:this.clientHeight+border, width:this.clientWidth+border, height:this.clientHeight+border};
      }}
  };
}

function fixture(pages, current=0) {
  const adapter = Object.create(Reader.prototype);
  adapter.preferredWidth = 1173;
  adapter.lockedPages = new WeakMap();
  const viewer = {pagesCount:pages.length, currentPageNumber:current+1, scrollMode:0, spreadMode:0,
    _getVisiblePages:() => ({views:[{id:current+1}]}), getPageView:index => pages[index],
    container:{clientHeight:600, ownerDocument:doc, getBoundingClientRect:() => ({top:0})}};
  const view = {_iframeWindow:{PDFViewerApplication:{pdfViewer:viewer}}};
  return () => adapter.pageContext({itemID:item.id,_internalReader:{_state:{}}},view);
}

test('reader waits for PDF content layout before calibrating pen coordinates', () => {
  const first = paper(720,880,0,0,12);
  const read = fixture([first]);
  assert.equal(read(),null,'A border-only 12px rectangle cannot initialize a 1173px-wide writing pane');
  first.div.clientWidth=12; first.div.clientHeight=12;
  assert.equal(read(),null,'A stale positive DOM box must agree with the PDF viewport');
  first.div.clientWidth=720; first.div.clientHeight=880;
  const ready=read();
  assert.equal(ready.scroll.pageWidth,732);
  assert.ok(ready.scroll.paneWidth/ready.scroll.pageWidth < 2);
});

test('only usable page geometry determines canonical web scale, including legitimate tiny pages and fractional layout', () => {
  const first=paper(12,12,0,0,12), next=paper(720.3,900.5,717,897);
  next.div.style={getPropertyValue:name=>name.startsWith('--scale-round-')?'4px':''};
  const read=fixture([first,next],1);
  assert.equal(read().paperBaseWidth,717,'The canonical base must not use a border-only first page');
  first.div.clientWidth=12; first.div.clientHeight=12;
  assert.equal(read().paperBaseWidth,24,'Genuinely small laid-out pages remain valid, including their borders');
  first.div.isConnected=false;
  first.viewport.width=Infinity;
  assert.equal(read().paperBaseWidth,717,'Discard invalid dimensions of a detached first page');
});
