/* Export the active WebGL view, without interface overlays. */
const StructureSnapshot = (() => {
  const encoder=new TextEncoder();
  const concat=parts=>{const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let offset=0;for(const p of parts){out.set(p,offset);offset+=p.length;}return out;};
  function crc32(bytes){let crc=0xffffffff;for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;}
  function pngDpi(bytes,dpi){
    const chunk=new Uint8Array(21),view=new DataView(chunk.buffer);view.setUint32(0,9);chunk.set(encoder.encode('pHYs'),4);
    view.setUint32(8,Math.round(dpi/0.0254));view.setUint32(12,Math.round(dpi/0.0254));chunk[16]=1;view.setUint32(17,crc32(chunk.slice(4,17)));
    // Canvas encoders may already include a density chunk. Keep only the new one.
    const parts=[bytes.slice(0,33),chunk];let p=33;
    while(p<bytes.length){const n=new DataView(bytes.buffer,bytes.byteOffset+p,4).getUint32(0)+12;const type=new TextDecoder().decode(bytes.slice(p+4,p+8));if(type!=='pHYs')parts.push(bytes.slice(p,p+n));p+=n;}
    return concat(parts);
  }
  function jpegDpi(bytes,dpi){
    const marker=new Uint8Array([255,224,0,16,74,70,73,70,0,1,1,1,dpi>>8,dpi&255,dpi>>8,dpi&255,0,0]);
    // Replace the existing JFIF segment rather than introducing conflicting metadata.
    if(bytes[2]===255&&bytes[3]===224&&new TextDecoder().decode(bytes.slice(6,11))==='JFIF\0')return concat([bytes.slice(0,2),marker,bytes.slice(4+(bytes[4]<<8|bytes[5]))]);
    return concat([bytes.slice(0,2),marker,bytes.slice(2)]);
  }
  function pdf(jpeg,width,height,dpi){
    const w=width*72/dpi,h=height*72/dpi;
    const commands=`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`;
    const objects=[encoder.encode('<< /Type /Catalog /Pages 2 0 R >>'),encoder.encode('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),encoder.encode(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`),concat([encoder.encode(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),jpeg,encoder.encode('\nendstream')]),encoder.encode(`<< /Length ${encoder.encode(commands).length} >>\nstream\n${commands}endstream`)];
    const parts=[encoder.encode('%PDF-1.4\n')],offsets=[0];let size=parts[0].length;
    objects.forEach((obj,i)=>{offsets.push(size);const data=concat([encoder.encode(`${i+1} 0 obj\n`),obj,encoder.encode('\nendobj\n')]);parts.push(data);size+=data.length;});
    parts.push(encoder.encode(`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n=>`${String(n).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));return concat(parts);
  }
  function cropBounds(data,width,height){
    let minX=width,minY=height,maxX=-1,maxY=-1;
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)if(data[(y*width+x)*4+3]>2){minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);}
    if(maxX<0)throw Error('当前视图没有可导出的原子或晶胞');
    return {x:minX,y:minY,width:maxX-minX+1,height:maxY-minY+1};
  }
  const hasScale=scene=>Number.isFinite(scene?.options.labData?.legend?.min);
  function scaleBar(ctx,scene,width,y,height){
    const {min,max,palette,field}=scene.options.labData.legend;
    const desc=StructureFields.describeKey(scene.frame,field);
    const label=StructureI18n.translate(desc,StructureI18n.language);
    const format=n=>String(Number(n.toPrecision(5)));
    const colors=StructureFields.ramps[palette];
    const length=Math.min(width*.78,height*7.8),left=(width-length)/2;
    const fontSize=Math.max(1,Math.floor(Math.min(height*.22,width/23)));
    ctx.font='500 '+fontSize+'px -apple-system,system-ui,sans-serif';
    ctx.textBaseline='middle';ctx.fillStyle='#192029';ctx.textAlign='center';
    ctx.fillText(label,width/2,y+height*.23,width*.94);
    const gradient=ctx.createLinearGradient(left,0,left+length,0);
    colors.forEach((c,i)=>gradient.addColorStop(i/(colors.length-1),'#'+c.toString(16).padStart(6,'0')));
    const middle=StructureFields.ramp(palette,.5);
    ctx.fillStyle=min===max?'#'+middle.toString(16).padStart(6,'0'):gradient;
    ctx.fillRect(left,y+height*.43,length,height*.12);
    ctx.fillStyle='#192029';
    for(const t of min===max?[.5]:[0,.5,1]){
      ctx.textAlign=t===0?'left':t===1?'right':'center';
      ctx.fillText(format(min+(max-min)*t),left+length*t,y+height*.76,length*.32);
    }
  }
  // ImageData expects straight alpha. The live viewer blends into a
  // premultiplied framebuffer, including semitransparent molecular surfaces.
  function straightAlpha(pixels){
    for(let i=0;i<pixels.length;i+=4){
      const alpha=pixels[i+3];
      if(!alpha||alpha===255)continue;
      for(let k=0;k<3;k++)pixels[i+k]=Math.min(255,Math.round(pixels[i+k]*255/alpha));
    }
    return pixels;
  }
  function dimensions(views,dpi,scene) {
    const width=Math.round(scene.width*dpi/96),height=Math.round(scene.height*dpi/96);
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||
       !Number.isFinite(scene.pixelRatio)||scene.pixelRatio<=0)throw Error('视图尺寸无效，请展开查看器。');
    const gl=views.panes[views.active].viewer.getRenderer().getContext();
    const dims=gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    if(!dims)throw Error('无法创建快照画布，请降低 DPI 或缩小视图。');
    const [x,y]=dims;
    const limit=Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),gl.getParameter(gl.MAX_TEXTURE_SIZE));
    if(width>Math.min(x,limit)||height>Math.min(y,limit))throw Error('快照尺寸超出显卡限制，请降低 DPI 或缩小视图。');
    return {width,height};
  }
  async function capture(views,{dpi,crop,transparent,format,legend=false,encodeOnly=false},scene=views.captureScene()) {
    if(legend&&!hasScale(scene.scene))throw Error('当前视图没有数值色标');
    const pixelRatio=scene.pixelRatio,scale=dpi/96;
    const {width,height}=dimensions(views,dpi,scene);
    const exported=views.exportPane(width/pixelRatio,height/pixelRatio,scene);
    const gl=exported.viewer.getRenderer().getContext();
    const w=gl.drawingBufferWidth,h=gl.drawingBufferHeight;
    if(!w||!h||Math.abs(w-width)>Math.ceil(pixelRatio)||Math.abs(h-height)>Math.ceil(pixelRatio))throw Error(`显卡未能创建 ${width}×${height} 的画布（实际 ${w}×${h}）`);
    const pixels=new Uint8Array(w*h*4);gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    // WebGL records failed readbacks as errors without throwing. Encoding the
    // untouched zeroed array would silently produce a blank scientific figure.
    if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)
      throw Error('显卡未能读取快照，请降低 DPI 或重新打开结构。');
    if(gl.getContextAttributes()?.premultipliedAlpha)straightAlpha(pixels);
    const raw=document.createElement('canvas');raw.width=w;raw.height=h;
    const ctx=raw.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error('无法创建快照画布，请降低 DPI 或缩小视图。');
    const image=ctx.createImageData(w,h);
    // WebGL readPixels is bottom-up; write explicitly top-down without browser canvas readback ambiguity.
    for(let y=0;y<h;y++)image.data.set(pixels.subarray((h-y-1)*w*4,(h-y)*w*4),y*w*4);
    ctx.putImageData(image,0,0);
    const rect=crop ? cropBounds(image.data,w,h) : {x:0,y:0,width:w,height:h};
    const band=legend?Math.ceil(Math.min(rect.width/5,rect.height*.22,60*scale)):0;
    const output=document.createElement('canvas');
    output.width=rect.width;output.height=rect.height+(crop?band:0);
    const painter=output.getContext('2d');
    if(!painter)throw Error('无法创建快照画布，请降低 DPI 或缩小视图。');
    if(!transparent||format!=='png'){painter.fillStyle='#fff';painter.fillRect(0,0,output.width,output.height);}
    // Preserve the aspect ratio and output dimensions of every movie frame.
    const available=output.height-band,drawWidth=rect.width*available/rect.height;
    painter.drawImage(raw,rect.x,rect.y,rect.width,rect.height,(output.width-drawWidth)/2,0,drawWidth,available);
    raw.width=raw.height=0;
    if(band)scaleBar(painter,scene.scene,output.width,available,band);
    // Encode once, sharing the blob with the preview. Keep image dimensions
    // independent of the temporary canvas so its backing store can be released.
    const type=format==='png'?'image/png':'image/jpeg',wOut=output.width,hOut=output.height;
    let imageBlob;
    try {
      imageBlob=await new Promise(resolve=>output.toBlob(resolve,type,.97));
    } finally {output.width=output.height=0;}
    if(!imageBlob?.size||imageBlob.type!==type)throw Error('无法编码快照，请降低 DPI 或缩小视图。');
    const encoded=new Uint8Array(await imageBlob.arrayBuffer());
    const bytes=format==='png'?pngDpi(encoded,dpi):format==='pdf'?pdf(encoded,wOut,hOut,dpi):jpegDpi(encoded,dpi);
    return {bytes,mime:format==='pdf'?'application/pdf':type,width:wOut,height:hOut,preview:encodeOnly?null:imageBlob};
  }
  return {dimensions,capture,straightAlpha,cropBounds,pngDpi,jpegDpi,pdf,hasScale,crc32};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=StructureSnapshot;
