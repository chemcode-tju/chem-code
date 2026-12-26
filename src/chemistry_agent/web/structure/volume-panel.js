/* VASP channel controls and metric-preserving lattice-plane sections. */
(function(root){
  'use strict';
  const $=id=>document.getElementById(id);
  const fmt=x=>String(Number(x.toPrecision(5)));
  const rgb=hex=>hex.slice(1).match(/../g).map(x=>parseInt(x,16));
  const blend=(a,b,t)=>a.map((v,i)=>Math.round(v+(b[i]-v)*t));
  class VolumePanel{
    constructor(app){
      this.app=app;this.canvas=$('volume-map');
      new ResizeObserver(()=>this.paint()).observe(this.canvas);
      $('volume-channel').onchange=()=>{this.channel();this.position();this.refresh();};
      $('volume-axis').onchange=()=>{this.position();this.refresh();};
      $('volume-view').onchange=()=>this.draw();
      $('volume-copy').onclick=()=>this.copy();
      $('volume-slice').oninput=()=>this.draw();
      $('volume-slice').onchange=()=>{if($('volume-guide').checked)this.app.render();};
      $('volume-guide').onchange=()=>this.app.render();
      for(const id of ['volume-visible','volume-level','volume-both','volume-atoms','volume-fine','volume-opacity','volume-plus','volume-minus'])
        $(id).onchange=()=>this.refresh();
      this.canvas.onpointermove=e=>this.probe(e);
      this.canvas.onpointerleave=()=>this.probe();
      this.canvas.onclick=e=>{
        if(!this.transform?.profile)return;
        $('volume-slice').value=this.sample(e);
        $('volume-guide').checked=true;this.refresh();
      };
      $('volume-level').onkeydown=e=>{if(e.key==='Enter')e.target.blur();};
    }
    clear(){
      this.frame=this.transform=null;
      clearTimeout(this.copyTimer);
      $('volume-copy').textContent='复制数据';
      this.canvas.width=this.canvas.height=0;
    }
    block(){
      return this.frame.volume.blocks[Number($('volume-channel').value)];
    }
    setup(frame){
      this.frame=frame;
      $('volume-channel').replaceChildren(...frame.volume.blocks.map((b,i)=>new Option(b.label,i)));
      $('volume-axis').value='2';$('volume-opacity').value=95;
      $('volume-view').value='slice';
      $('volume-visible').checked=$('volume-atoms').checked=true;
      $('volume-fine').checked=$('volume-guide').checked=false;
      this.channel();this.position();
    }
    channel(){
      const b=this.block();
      $('volume-level').value=fmt(StructureDensity.level(b));
      $('volume-both').checked=b.signed;
      $('volume-signed').hidden=!(b.min<0&&b.max>0);
    }
    position(){
      const count=this.block().size[Number($('volume-axis').value)];
      $('volume-slice').max=count-1;
      $('volume-slice').value=StructureDensity.initialPlane(this.block(),Number($('volume-axis').value));
    }
    settings(){
      if(!this.frame)return null;
      const el=$('volume-level');
      if(!Number.isFinite(el.valueAsNumber))el.value=fmt(StructureDensity.level(this.block()));
      if($('volume-both').checked&&el.valueAsNumber<0)el.value=-el.valueAsNumber;
      const axis=Number($('volume-axis').value),block=this.block();
      const plane=$('volume-guide').checked?{axis,depth:Number($('volume-slice').value)*block.steps[axis]/block.shape[axis]}:null;
      return {plane,channel:Number($('volume-channel').value),level:el.valueAsNumber,both:$('volume-both').checked,
        visible:$('volume-visible').checked,opacity:Number($('volume-opacity').value)/100,
        positive:parseInt($('volume-plus').value.slice(1),16),negative:parseInt($('volume-minus').value.slice(1),16),
        atoms:$('volume-atoms').checked,quality:$('volume-fine').checked?'fine':'auto'};
    }
    refresh(){
      this.app.render();this.draw();
    }
    draw(){
      if(!this.frame)return;
      const b=this.block(),config=this.settings();
      const mean=$('volume-view').value==='mean';
      $('volume-panel').toggleAttribute('data-profile',mean);
      this.canvas.setAttribute('aria-label',mean?'平面平均曲线':'晶胞切片');
      $('volume-copy').hidden=!mean;
      $('volume-unit').textContent=b.unit;
      $('volume-plus').hidden=b.max<=0;
      $('volume-minus').hidden=b.min>=0;
      const integral=Math.abs(b.integral)<1e-9?' ≈ 0':' = '+fmt(b.integral??0);
      $('volume-integral').textContent=b.integral==null?'':'∫ '+b.label+integral+(config.channel?' μB':' e');
      $('volume-size').textContent=this.frame.volume.kind+' · '+b.shape.join(' × ');
      let message=b.steps.some(n=>n>1)?'显示网格 · '+b.size.join(' × '):'';
      if(config.visible){
        const mesh=StructureIsoSurface.meshes(b,this.frame.cell,config);
        const resolution=mesh[0].step;
        if(!mesh.some(v=>v.triangles))message='当前阈值没有等值面';
        else if(resolution>1)message='等值面采样步长 · '+b.steps.map(s=>s*resolution).join(' × ');
      }
      $('volume-resolution').textContent=message;
      $('volume-depth').textContent='abc'[$('volume-axis').value]+' = '+fmt(
        Number($('volume-slice').value)*b.steps[$('volume-axis').value]/b.shape[$('volume-axis').value]);
      this.paint();
    }
    paint(){
      const c=this.canvas;
      if(!this.frame||!c.clientWidth||!c.clientHeight)return;
      const b=this.block(),axis=Number($('volume-axis').value),plane=Number($('volume-slice').value);
      if($('volume-view').value==='mean'){
        this.paintProfile(b,axis,plane);return;
      }
      const {axes,width,height,data}=StructureDensity.slice(b,axis,plane);
      const [a,v]=axes.map(i=>this.frame.cell[i]);
      const ax=Math.hypot(...a),vx=v.reduce((sum,x,j)=>sum+x*a[j],0)/ax;
      const vy=Math.sqrt(Math.max(0,v.reduce((sum,x)=>sum+x*x,0)-vx*vx));
      if(!ax||!vy)return;
      const image=document.createElement('canvas');
      // Slice levels follow the whole channel, so two planes are comparable.
      // Only the raster preview is resampled. The probe uses the stored grid.
      image.width=Math.min(1536,width);image.height=Math.min(1536,height);
      const paint=image.getContext('2d'),pixels=paint.createImageData(image.width,image.height);
      const signed=b.signed||(b.min<0&&$('volume-both').checked);
      const mag=Math.max(Math.abs(b.min),Math.abs(b.max))||1;
      const lo=signed?-mag:b.min,hi=signed?mag:b.max;
      const positive=rgb($('volume-plus').value),negative=rgb($('volume-minus').value);
      const dark=[25,38,57],light=[255,247,205],middle=[248,248,244];
      const table=Array.from({length:257},(_,i)=>{
        const t=i/256;
        if(signed)return t>.5?blend(middle,positive,t*2-1):blend(negative,middle,t*2);
        return t<.5?blend(dark,[26,154,150],t*2):blend([26,154,150],light,t*2-1);
      });
      for(let y=0;y<image.height;y++)for(let x=0;x<image.width;x++){
        const value=data[Math.floor(x/image.width*width)+width*Math.floor(y/image.height*height)];
        const k=Math.min(256,Math.max(0,Math.round(256*(value-lo)/(hi-lo||1))));
        const off=4*(x+y*image.width),color=table[k];
        pixels.data[off]=color[0];pixels.data[off+1]=color[1];pixels.data[off+2]=color[2];pixels.data[off+3]=255;
      }
      paint.putImageData(pixels,0,0);
      $('slice-high').textContent=fmt(hi);$('slice-low').textContent=fmt(lo);
      document.querySelector('.slice-scale i').style.background='linear-gradient(to top,'+
        [table[0],table[128],table[256]].map(rgb=>'rgb('+rgb.join(',')+')').join(',')+')';
      const dpr=window.devicePixelRatio||1,w=c.clientWidth,h=c.clientHeight;
      c.width=Math.round(w*dpr);c.height=Math.round(h*dpr);
      const ctx=c.getContext('2d'),s=Math.min((w-2)/(ax+Math.abs(vx)),(h-2)/vy);
      const x0=(w-(ax+vx)*s)/2,y0=(h+vy*s)/2;
      ctx.scale(dpr,dpr);
      ctx.transform(ax*s/image.width,0,vx*s/image.height,-vy*s/image.height,x0,y0);
      ctx.imageSmoothingEnabled=false;ctx.drawImage(image,0,0);
      this.transform={x0,y0,s,ax,vx,vy,width,height,axes,axis,plane,data};
      this.probe();
    }
    paintProfile(block,axis,plane){
      const {height,step,values}=StructureDensity.profile(block,this.frame.cell,axis);
      const c=this.canvas,w=c.clientWidth,h=c.clientHeight,dpr=window.devicePixelRatio||1;
      c.width=Math.round(w*dpr);c.height=Math.round(h*dpr);
      const ctx=c.getContext('2d'),css=getComputedStyle(c);
      const text=css.color,muted=css.getPropertyValue('--muted').trim(),border=css.getPropertyValue('--border').trim();
      let lo=Infinity,hi=-Infinity;
      for(const v of values){lo=Math.min(lo,v);hi=Math.max(hi,v);}
      if(lo===hi){const margin=Math.max(.01,Math.abs(lo)*.1);hi+=margin;lo-=margin;}
      ctx.scale(dpr,dpr);ctx.font='11px '+css.fontFamily;
      const label=v=>String(Number(v.toPrecision(4)));
      const left=Math.max(42,...[hi,lo].map(v=>ctx.measureText(label(v)).width+9)),right=w-12,top=14,bottom=h-22;
      const x=i=>left+(right-left)*i*step/height,y=v=>bottom-(bottom-top)*(v-lo)/(hi-lo);
      ctx.textAlign='right';ctx.fillStyle=muted;ctx.strokeStyle=border;
      for(const v of [lo,hi,lo<0&&hi>0?0:(lo+hi)/2]){
        if(v!==lo&&v!==hi&&Math.min(bottom-y(v),y(v)-top)<12)continue;
        ctx.beginPath();ctx.moveTo(left,y(v));ctx.lineTo(right,y(v));ctx.stroke();
        ctx.fillText(label(v),left-7,y(v)+3);
      }
      ctx.textAlign='left';ctx.fillText('0 Å',left,h-5);
      ctx.textAlign='right';ctx.fillText(label(height)+' Å',right,h-5);
      ctx.textAlign='center';ctx.fillText([block.label,block.unit].filter(Boolean).join(' · '),(left+right)/2,h-5);
      ctx.beginPath();ctx.strokeStyle=text;ctx.lineWidth=1.6;ctx.lineJoin='round';
      const indices=values.length>w*3?StructureMetrics.trace(values,null,left,right).line:values.keys();
      for(const i of indices)ctx.lineTo(x(i),y(values[i]));
      // Only the curve is periodically closed. Do not duplicate the origin
      // in the exported table or in the integral.
      ctx.lineTo(right,y(values[0]));ctx.stroke();
      const px=x(plane),py=y(values[plane]);
      ctx.strokeStyle=muted;ctx.lineWidth=1;ctx.setLineDash([3,3]);ctx.beginPath();
      ctx.moveTo(px,top);ctx.lineTo(px,bottom);ctx.stroke();ctx.setLineDash([]);
      ctx.fillStyle=text;ctx.beginPath();ctx.arc(px,py,3.5,0,Math.PI*2);ctx.fill();
      this.transform={profile:true,plane,values,left,right,step,height};this.probe();
    }
    sample(e){
      const {left,right,height,step,values}=this.transform;
      const fraction=(e.clientX-this.canvas.getBoundingClientRect().left-left)/(right-left);
      return Math.max(0,Math.min(values.length-1,Math.round(fraction*height/step)));
    }
    async copy(){
      const block=this.block(),axis=Number($('volume-axis').value);
      const {step,values}=StructureDensity.profile(block,this.frame.cell,axis);
      const lines=[['plane','index_0','fraction','distance_A','average','channel','unit'].join('\t')];
      const plane=['bc','ac','ab'][axis];
      for(const [i,v] of values.entries()){
        const k=i*block.steps[axis];
        lines.push([plane,k,k/block.shape[axis],i*step,v,block.label,block.unit||'1'].join('\t'));
      }
      const message=await StructureAnalysis.copy(lines.join('\n'));
      if(!this.frame||this.block()!==block)return;
      $('volume-copy').textContent=message;
      clearTimeout(this.copyTimer);
      this.copyTimer=setTimeout(()=>{$('volume-copy').textContent='复制数据';},1600);
    }
    probe(e){
      if(!this.transform||!this.frame)return;
      const {profile,x0,y0,s,ax,vx,vy,width,height,axes,axis,plane,data}=this.transform;
      const b=this.block(),out=$('volume-probe');
      if(profile){
        const i=e?this.sample(e):plane;
        out.textContent=fmt(i*this.transform.step)+' Å · '+fmt(this.transform.values[i])+' '+b.unit;
        return;
      }
      if(e){
        const rect=this.canvas.getBoundingClientRect();
        const py=(y0-e.clientY+rect.top)/(s*vy),px=((e.clientX-rect.left-x0)/s-py*vx)/ax;
        if(px>=0&&px<1&&py>=0&&py<1){
          const i=Math.floor(px*width),j=Math.floor(py*height),f=[];
          f[axes[0]]=i;f[axes[1]]=j;f[axis]=plane;
          const position=f.map((n,k)=>fmt(n*b.steps[k]/b.shape[k]));
          out.textContent='('+position.join(', ')+') · '+fmt(data[i+j*width])+' '+b.unit;return;
        }
      }
      out.textContent=b.label+' · '+fmt(b.min)+' … '+fmt(b.max)+' '+b.unit;
    }
  }
  root.StructureVolumePanel=VolumePanel;
})(window);
