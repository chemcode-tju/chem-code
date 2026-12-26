/* Charts draw at device resolution. The displayed trace may be decimated,
 * but hovering, frame seeks and CSV always use the original samples. */
(function(root){
  'use strict';
  const ui=s=>StructureI18n.translate(s,StructureI18n.language);
  const $=id=>document.getElementById('lab-'+id);
  const fmt=n=>Number.isFinite(n)?String(Number(n.toPrecision(4))):'—';
  // A small fluctuation on a large offset (e.g. a total energy) must not
  // collapse into five identical labels when rounded to four digits.
  function precision(lo,hi,steps){
    const range=hi-lo;
    if(!range)return fmt;
    const digits=Math.min(15,Math.max(4,2+Math.ceil(Math.log10(Math.max(Math.abs(lo),Math.abs(hi))*steps/range))));
    return n=>Number.isFinite(n)?String(Number(n.toPrecision(digits))):'—';
  }
  const hex=color=>'#'+color.toString(16).padStart(6,'0');
  function canvas(el){
    const {width:w,height:h}=el.getBoundingClientRect();
    if(!w||!h)return;
    const ratio=Math.min(3,window.devicePixelRatio||1);
    const context=el.getContext('2d');
    const css=getComputedStyle(el);
    const color=key=>css.getPropertyValue('--'+key).trim();
    el.width=Math.round(w*ratio);el.height=Math.round(h*ratio);
    context.setTransform(el.width/w,0,0,el.height/h,0,0);
    context.font='11px '+css.fontFamily;
    context.textBaseline='middle';
    const text=(value,x,y,align='left',c=color('muted'))=>{
      context.fillStyle=c;context.textAlign=align;
      context.fillText(value,x,y);
    };
    const line=(x,y,x2,y2,c=color('border'),width=1)=>{
      context.beginPath();context.strokeStyle=c;context.lineWidth=width;
      context.moveTo(x,y);context.lineTo(x2,y2);context.stroke();
    };
    return {context,text,line,color,w,h};
  }
  function histogram(field,legend,filter,frame){
    const histogram=$('hist');delete histogram.dataset.active;
    const view=canvas(histogram);if(!view)return;
    const {context:c,text,color,w,h}=view,stats=$('stats');
    stats.textContent='';
    if(!field)return;
    const values=field.values;
    if(field.category){
      const entries=new Map();
      for(const [i,x] of values.entries())if(x!=null&&x!==''&&!frame.atoms[i].virtual)
        entries.set(x,(entries.get(x)||0)+1);
      stats.textContent=entries.size+' '+ui('类');
      const groups=[...entries].sort((a,b)=>b[1]-a[1]).slice(0,Math.max(1,Math.min(10,Math.floor(w/49))));
      if(!groups.length)return;
      const step=w/groups.length;
      for(const [i,[name,count]] of groups.entries()){
        const y=(h-35)*count/groups[0][1];
        const tint=legend?.categories?.get(String(name));
        c.fillStyle=tint==null?color('muted'):hex(tint);
        c.globalAlpha=filter?.equals!=null&&String(name)!==String(filter.equals) ? .22:1;
        c.fillRect(step*i+4,h-18-y,step-8,y);c.globalAlpha=1;
        text(fmt(count),step*(i+.5),h-26-y,'center');
        text(String(name).slice(0,Math.floor(step/8)),step*(i+.5),h-7,'center');
      }
      histogram.dataset.active='';
      return groups.map(([name,count])=>({equals:String(name),count}));
    }
    let lo=Infinity,hi=-Infinity,total=0;
    for(let i=0;i<values.length;i++){
      const x=values[i];if(!Number.isFinite(x)||frame.atoms[i].virtual)continue;
      lo=Math.min(lo,x);hi=Math.max(hi,x);total++;
    }
    if(!total){text(ui('本帧没有有效数值'),w/2,h/2,'center');return;}
    const domain=legend||StructureFields.domain(values,{},frame.atoms);
    const bins=lo===hi?1:Math.max(2,Math.min(64,Math.floor(w/8),Math.ceil(Math.sqrt(total))*2));
    const counts=new Uint32Array(bins);
    const intervals=Array.from({length:bins},()=>({min:Infinity,max:-Infinity,count:0}));
    for(const [i,x] of values.entries())if(Number.isFinite(x)&&!frame.atoms[i].virtual){
      const bin=lo===hi?0:Math.min(bins-1,Math.floor((x-lo)/(hi-lo)*bins));
      const range=intervals[bin];
      counts[bin]++;range.count++;range.min=Math.min(range.min,x);range.max=Math.max(range.max,x);
    }
    const peak=Math.max(...counts),step=w/bins;
    for(const [i,n] of counts.entries()){
      const x=lo+(i+.5)*(hi-lo)/bins;
      const t=domain.min===domain.max?.5:(x-domain.min)/(domain.max-domain.min);
      c.fillStyle=hex(StructureFields.ramp(domain.palette,t));
      const y=n*(h-24)/peak;
      c.globalAlpha=filter&&(intervals[i].max<(filter.min??-Infinity)||intervals[i].min>(filter.max??Infinity))?.18:1;
      c.fillRect(i*step+1,h-19-y,Math.max(1,step-2),y);
    }
    c.globalAlpha=1;
    text(fmt(lo),0,h-6);
    if(lo!==hi){
      text(fmt(hi),w,h-6,'right');
      if(lo<0&&hi>0&&-lo/(hi-lo)>.18&&hi/(hi-lo)>.18)text('0',-lo/(hi-lo)*w,h-6,'center');
    }
    stats.textContent=total.toLocaleString()+' '+ui('有效值')+(field.unit?' · '+field.unit:'');
    histogram.dataset.active='';
    return intervals;
  }
  function section(frame,plane,viewer,selection){
    const el=$('cut'),surface=canvas(el);if(!surface)return;
    const {context:c,w,h,text,color}=surface;
    delete el.dataset.active;
    if(!plane){text(ui('启用切片以预览截面'),w/2,h/2,'center');return;}
    const {dot,vector}=StructureLayers;
    let l=Infinity,r=-Infinity,b=Infinity,t=-Infinity;
    const points=[];
    for(const i of viewer.visibleIndices){
      const a=frame.atoms[i],v=vector(a);
      const x=dot(v,plane.u),y=dot(v,plane.v),z=dot(v,plane.normal);
      l=Math.min(l,x);r=Math.max(r,x);b=Math.min(b,y);t=Math.max(t,y);
      points.push({x,y,z,i});
    }
    if(!points.length){text(ui('截面内没有可见原子'),w/2,h/2,'center');return;}
    const scale=Math.min((w-20)/Math.max(r-l,1),(h-20)/Math.max(t-b,1));
    const selected=new Set(selection);
    const palette=StructureAppearance.palette(viewer.scene.options.palette,$3Dmol.elementColors);
    if(points.length<30000)points.sort((a,b)=>a.z-b.z);
    for(const p of points){
      const atom=frame.atoms[p.i],rule=viewer.rules[p.i];
      p.x=w/2+(p.x-(r+l)*.5)*scale;
      p.y=h/2-(p.y-(b+t)*.5)*scale;
      const radius=Math.max(1.25,Math.min(8,StructureAppearance.radius(atom.elem)*rule.scale*scale*.8));
      c.beginPath();c.arc(p.x,p.y,radius,0,Math.PI*2);
      c.fillStyle=hex(rule.color??palette[atom.elem]??0x888888);c.fill();
      c.strokeStyle=selected.has(p.i)?color('text'):color('strong-border');
      c.lineWidth=selected.has(p.i)?2:.65;c.stroke();
    }
    el.dataset.active='';
    return points;
  }
  function nearest(axis,value){
    let lo=0,hi=axis.length-1;
    while(lo<hi){
      const k=Math.floor((lo+hi)/2);
      if(axis[k]<value)lo=k+1;else hi=k;
    }
    return lo&&value-axis[lo-1]<axis[lo]-value?lo-1:lo;
  }
  function curve(result,hover,index,message){
    const el=$('curve'),surface=canvas(el);if(!surface)return;
    const {context:c,w,h,text,line,color}=surface;
    const title=$('curve-title'),probe=$('probe');
    title.textContent=probe.textContent='';
    delete el.dataset.active;
    if(!result){
      text(message||ui('选择数据并绘制曲线'),w/2,h/2,'center');
      return;
    }
    const {values,axis,axisName,axisUnit,frames,label,unit,kind}=result;
    el.dataset.active='';
    const perFrame=result.field?.startsWith('@frame/');
    const caption=perFrame?ui('帧')+' · '+label:result.field&&!result.field.startsWith('@')?label:ui(label);
    const category=result.category!=null?' = '+result.category:'';
    title.textContent=(result.op==='count'?ui('数量')+' · ':'')+caption+category+(unit?' ('+unit+')':'');
    title.title=title.textContent;
    const cursor=hover??(frames?nearest(frames,index):0);
    const xLabel=ui(axisName)+(axisUnit?' ('+axisUnit+')':'');
    let min=Infinity,max=-Infinity;
    for(const v of values)if(Number.isFinite(v)){min=Math.min(min,v);max=Math.max(max,v);}
    let ticks=h>85?4:2;
    if(result.op==='count'){
      if(min===max){min=Math.max(0,min-1);max++;}
      const step=Math.max(1,Math.ceil((max-min)/ticks));
      ticks=Math.ceil((max-min)/step);
      max=min+ticks*step;
    }else if(min===max){const margin=Math.max(.01,Math.abs(min*.05));min-=margin;max+=margin;}
    const tick=precision(min,max,ticks),xTick=precision(axis[0],axis.at(-1),axis.length-1);
    const labels=Array.from({length:ticks+1},(_,k)=>min+(max-min)*k/ticks);
    const pad=Math.max(28,...labels.map(v=>c.measureText(tick(v)).width+10));
    const x0=axis[0],x1=axis.at(-1),right=w-8;
    probe.textContent=(frames?'#'+(frames[cursor]+1):'')+(!frames||result.timed?' '+xTick(axis[cursor])+' '+axisUnit:'')+' · '+tick(values[cursor])+(unit?' '+unit:'');
    probe.title=probe.textContent;
    el.setAttribute('aria-label',title.textContent+' · '+probe.textContent);
    const x=i=>x0===x1?(right+pad)/2:pad+(axis[i]-x0)/(x1-x0)*(right-pad);
    const y=v=>h-23-(h-33)*(v-min)/(max-min);
    for(const v of labels){
      line(pad,y(v),right,y(v));text(tick(v),pad-7,y(v),'right');
    }
    const a=xTick(x0),b=xTick(x1);
    const space=right-pad;
    if(x0===x1||c.measureText(a+b).width+12>space)text(xLabel,(pad+right)/2,h-7,'center');
    else{
      text(a,pad,h-7);text(b,right,h-7,'right');
      if(2*Math.max(c.measureText(a).width,c.measureText(b).width)+c.measureText(xLabel).width+16<space)
        text(xLabel,(pad+right)/2,h-7,'center');
    }
    const tint=color('text');
    c.beginPath();c.strokeStyle=tint;c.lineWidth=1.55;c.lineJoin='round';
    let last=-1,bin=-1,low=-1,high=-1;
    const flush=()=>{
      if(low<0)return;
      for(const i of low<high?[low,high]:[high,low])c.lineTo(x(i),y(values[i]));
      c.lineTo(x(last),y(values[last]));
      low=high=-1;
    };
    for(let i=0;i<values.length;i++){
      const v=values[i];
      if(!Number.isFinite(v)){
        flush();last=bin=-1;
        continue;
      }
      const pixel=Math.floor(x(i));
      if(bin!==pixel){
        flush();bin=pixel;low=high=i;
        if(last<0)c.moveTo(x(i),y(v));
        else c.lineTo(x(i),y(v));
      }
      if(v<values[low])low=i;
      if(v>values[high])high=i;
      last=i;
    }
    flush();c.stroke();
    for(let i=0;i<values.length;i++){
      if(!Number.isFinite(values[i]))continue;
      if(values.length<36||(!Number.isFinite(values[i-1])&&!Number.isFinite(values[i+1]))){
        c.fillStyle=tint;c.beginPath();c.arc(x(i),y(values[i]),2.1,0,Math.PI*2);c.fill();
      }
    }
    line(x(cursor),5,x(cursor),h-19,color('muted'));
    if(Number.isFinite(values[cursor])){
      c.fillStyle=tint;c.beginPath();c.arc(x(cursor),y(values[cursor]),4,0,Math.PI*2);c.fill();
      c.lineWidth=1.6;c.strokeStyle=color('surface');c.stroke();
    }
    return {cursor,seek:screen=>nearest(axis,x0+(screen-pad)*(x1-x0)/(right-pad))};
  }
  root.StructureLabCharts={histogram,section,curve,hex,fmt,ui};
})(window);
