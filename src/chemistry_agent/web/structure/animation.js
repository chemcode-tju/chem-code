/* Atom Lens frame-by-frame rendering, with a browser-only lossless PNG sink.
 * https://www.w3.org/TR/png-3/ (11.3.6). Only consume our own canvas frames. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const snapshot=node?require('./snapshot.js'):StructureSnapshot;
  const maxBytes=128*1024*1024;
  const maxFrames=1000;
  const encoder=new TextEncoder(),decoder=new TextDecoder();
  function chunk(type,fields,payload=new Uint8Array()){
    const size=fields.length*4+payload.length,bytes=new Uint8Array(size+12);
    const view=new DataView(bytes.buffer);
    view.setUint32(0,size);
    bytes.set(encoder.encode(type),4);
    fields.forEach((value,i)=>view.setUint32(8+i*4,value));
    bytes.set(payload,8+fields.length*4);
    view.setUint32(size+8,snapshot.crc32(bytes.subarray(4,size+8)));
    return bytes;
  }
  class Animation {
    constructor({start,end,stride,fps,speed},frameCount) {
      if(![start,end,stride,fps].every(Number.isSafeInteger)||start<0||end>=frameCount||end<start||
         stride<1||stride>10000||fps<1||fps>120||![.25,.5,1,2,5,10].includes(speed))
        throw Error('请填写有效的已加载帧范围、帧率和间隔');
      this.total=Math.floor((end-start)/stride)+1;
      if(this.total>maxFrames)throw Error('动画最多导出 1000 帧，请缩小范围或增大间隔。');
      // Two uint16 fields. Every supported speed is an exact multiple of 1/4.
      this.delay=(stride*4)*65536+fps*speed*4;
      this.frames=0;this.sequence=0;this.size=0;
      this.parts=[];
    }
    append(bytes) {
      if(this.size+bytes.byteLength>maxBytes)throw Error('动画超过 128 MiB，请减小分辨率或帧数。');
      this.size+=bytes.byteLength;
      this.parts.push(bytes);
    }
    add(bytes) {
      if(this.frames>=this.total||bytes.length<45)throw Error('动画帧数据无效。');
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      if(view.getUint32(0)!==0x89504e47||view.getUint32(12)!==0x49484452)throw Error('动画帧数据无效。');
      const width=view.getUint32(16),height=view.getUint32(20);
      if(!this.frames){
        this.header=bytes.slice(16,29);
        this.append(bytes.subarray(0,33));
        this.append(chunk('acTL',[this.total,0]));
      }else if(!this.header.every((byte,i)=>bytes[16+i]===byte))throw Error('动画帧尺寸或色彩格式改变。');
      // Every frame replaces the whole preceding image. No blending or disposal.
      const control=chunk('fcTL',[this.sequence++,width,height,0,0,this.delay],new Uint8Array(2));
      let data=false;
      for(let offset=33;offset<bytes.length;){
        const end=offset+view.getUint32(offset)+12;
        if(end>bytes.length)throw Error('动画帧数据无效。');
        const type=decoder.decode(bytes.subarray(offset+4,offset+8));
        if(type==='IDAT'){
          if(!data){this.append(control);data=true;}
          this.append(this.frames===0?bytes.subarray(offset,end):
            chunk('fdAT',[this.sequence++],bytes.subarray(offset+8,end-4)));
        }else if(type==='IEND')break;
        else if(!this.frames&&!data)this.append(bytes.subarray(offset,end));
        offset=end;
      }
      if(!data)throw Error('动画帧数据无效。');
      this.frames++;
    }
    finish() {
      if(this.frames!==this.total)throw Error('动画帧数据无效。');
      this.append(chunk('IEND',[]));
      return new Blob(this.parts,{type:'image/apng'});
    }
  }
  if(node){module.exports={Animation};return;}

  const dialog=$('animation-dialog'),result=$('animation-result'),save=$('animation-save');
  let busy=false,cancelled=false;
  $('animation-export').onclick=()=>{
    if(!doc||!views||busy)return;
    const data=views.scene.options.labData;
    $('animation-legend').parentElement.hidden=!snapshot.hasScale(views.scene);
    $('animation-freeze').parentElement.hidden=!(snapshot.hasScale(views.scene)||data?.sizeDomain||data?.arrowStats);
    stop();$('animation-start').value=1;$('animation-end').value=doc.count;
    $('animation-start').max=$('animation-end').max=doc.count;
    $('animation-rate').value=playback.fps;$('animation-stride').value=playback.step;
    $('animation-name').value=$('filename').textContent.replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N}_ .()\-]/gu,'_')+'-trajectory';
    result.textContent='';dialog.showModal();
  };
  function cancel(){
    if(!busy){dialog.close();return;}
    cancelled=true;result.textContent='正在取消…';
  }
  $('animation-close').onclick=cancel;
  dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
  dialog.addEventListener('close',()=>{if(!dialog.open)cancelled=true;});
  save.onclick=async()=>{
    if(busy||!doc||!dialog.open)return;
    const start=Number($('animation-start').value)-1,end=Number($('animation-end').value)-1;
    const stride=Number($('animation-stride').value),fps=Number($('animation-rate').value),speed=Number($('animation-speed').value);
    const exportDoc=doc,generation=readGeneration;
    const name=$('animation-name').value.trim().replace(/[^\p{L}\p{N}_ .()\-]/gu,'_').replace(/^[. ]+|[. ]+$/g,'')||'trajectory';
    function check(){
      if(cancelled||!dialog.open)throw Error('已取消导出');
      if(doc!==exportDoc||readGeneration!==generation)throw Error('结构文件在导出期间改变，请重新导出');
    }
    try{
      const job=new Animation({start,end,stride,fps,speed},doc.count);
      const settings=sceneSettings(),capture=views.captureScene();
      const edge=Number($('animation-edge').value)||Math.max(capture.width,capture.height);
      if(!(edge>0&&edge<=3840))throw Error('动画长边不能超过 3840 px。');
      const dpi=96*edge/Math.max(capture.width,capture.height);
      const legend=$('animation-legend').checked&&!$('animation-legend').parentElement.hidden;
      const lab=settings.lab&&$('animation-freeze').checked?
        {...settings.lab,mapping:StructureFieldRender.freeze(settings.lab.mapping,capture.scene.options.labData)}:settings.lab;
      busy=true;cancelled=false;save.disabled=$('animation-fields').disabled=true;
      $('animation-close').textContent='取消导出';result.textContent='正在生成预览…';
      const read=exportDoc.seriesReader(end,stride);
      for(let index=start;index<=end;index+=stride){
        check();
        const record=await read(index);
        check();
        const scene=StructureScene.build(record.frame,lab?{...settings,lab:{...lab,index}}:settings);
        const issue=scene.options.labData?.errors?.[0];
        if(issue)throw Error(StructureI18n.translate('帧',StructureI18n.language)+' '+(index+1)+' · '+issue);
        const image=await snapshot.capture(views,{dpi,crop:false,transparent:false,format:'png',legend,encodeOnly:true},{...capture,scene});
        check();
        job.add(image.bytes);
        result.textContent='渲染 '+job.frames+' / '+job.total;
        await new Promise(resolve=>setTimeout(resolve,0));
      }
      check();
      StructureDownloads.download(name+'.apng',job.finish());
      result.textContent='已开始下载';
    }catch(error){result.textContent=error.message;}
    finally{
      busy=false;save.disabled=$('animation-fields').disabled=false;
      $('animation-close').textContent='关闭';
      if(doc===exportDoc)views?.releaseExport();
    }
  };
})(globalThis);
