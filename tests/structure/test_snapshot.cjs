const assert=require('node:assert/strict');
const S=require('../../src/chemistry_agent/web/structure/snapshot.js');
const test=require('node:test');
test('a failed GPU read cannot turn into a blank encoded snapshot',async()=>{
  for(const lost of [false,true]){
    const gl={MAX_TEXTURE_SIZE:1,MAX_RENDERBUFFER_SIZE:2,MAX_VIEWPORT_DIMS:3,
      getParameter:id=>id===3?[1024,1024]:1024,drawingBufferWidth:50,drawingBufferHeight:50,
      readPixels(){},NO_ERROR:0,getError:()=>lost?0:0x505,isContextLost:()=>lost,getContextAttributes:()=>null};
    const viewer={getRenderer:()=>({getContext:()=>gl})};
    const views={active:0,panes:[{viewer}],exportPane:()=>({viewer})};
    await assert.rejects(S.capture(views,{dpi:96},{width:50,height:50,pixelRatio:1}),/显卡|快照/);
  }
});
test('the renderer limit is checked before allocation without a fixed DPI or pixel threshold',async()=>{
  const gl={MAX_TEXTURE_SIZE:1,MAX_RENDERBUFFER_SIZE:2,MAX_VIEWPORT_DIMS:3,getParameter:id=>id===3?[16384,16384]:8192};
  const viewer={getRenderer:()=>({getContext:()=>gl})};
  const views={active:0,panes:[{viewer}],exportPane(){throw Error('allocation attempted');}};
  for(const size of [{width:1920,height:1080},{width:0,height:100},{width:100,height:0}]){
    await assert.rejects(S.capture(views,{dpi:600},{...size,pixelRatio:1}),/DPI|尺寸/);
  }
  await assert.rejects(S.capture(views,{dpi:300},{width:1920,height:1080,pixelRatio:2}),/allocation attempted/);
  gl.getParameter=id=>id===3?[16384,16384]:16384;
  await assert.rejects(S.capture(views,{dpi:600},{width:1920,height:1080,pixelRatio:1}),/allocation attempted/);
});
const pixels=new Uint8Array(10*8*4);pixels[(2*10+3)*4+3]=255;pixels[(6*10+8)*4+3]=255;
assert.deepEqual(S.cropBounds(pixels,10,8),{x:3,y:2,width:6,height:5});
assert.throws(()=>S.cropBounds(new Uint8Array(4),1,1),/没有/);
const png=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=','base64'));
const result=S.pngDpi(png,300);assert.equal(new DataView(result.buffer).getUint32(41),11811);
const jpeg=S.jpegDpi(new Uint8Array([255,216,255,217]),300);assert.equal(new DataView(jpeg.buffer).getUint16(14),300);
const pdf=Buffer.from(S.pdf(new Uint8Array([255,216,255,217]),600,1200,300)).toString();
assert.ok(pdf.includes('/MediaBox [0 0 144 288]'));assert.ok(pdf.includes('xref\n0 6'));console.log('Snapshot tight crop, PNG/JPEG density and PDF page size passed.');
