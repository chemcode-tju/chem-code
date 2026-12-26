/* Source-coordinate paths. Stable IDs are resolved in each decoded frame.
 * Only the displayed path is translated to follow the current image. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const fields=node?require('./fields.js'):root.StructureFields;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const layers=node?require('./layers.js'):root.StructureLayers;
  const {sub,vector,dot,cross}=layers;
  const add=(v,w)=>v.map((x,k)=>x+w[k]);
  const length=v=>Math.hypot(...v);
  const unit=v=>{const size=length(v);return v.map(x=>x/size);};
  const palette=[0x10ada8,0xef804b,0xa486ed,0xe8558e,0x9bb839,0x438ddb];
  const ramp=[0x6651d9,0x3579df,0x09afa6,0x94c951,0xffb634,0xe85832];
  function colorAt(f){
    const n=Math.max(0,Math.min(1,f))*(ramp.length-1),i=Math.min(ramp.length-2,Math.floor(n));
    let value=0;
    for(const k of [0,8,16]){
      const a=(ramp[i]>>k)&255,b=(ramp[i+1]>>k)&255;
      value|=Math.round(a+(n-i)*(b-a))<<k;
    }
    return value;
  }
  function closest(frame,i,element,image){
    let hit=null;
    const p=vector(frame.atoms[i]);
    for(let j=0;j<frame.atoms.length;j++){
      const atom=frame.atoms[j];
      if(j===i||atom.virtual||atom.elem!==element)continue;
      const distance=length(image(sub(vector(atom),p)));
      if(!hit||distance<hit.distance)hit={atom:j+1,id:atom.id,distance};
    }
    return hit;
  }
  class Trail{
    constructor(source,selected,total,spec){
      if(!selected.length||selected.length>64)throw Error('轨迹线需要选择 1–64 个原子');
      if(total<2)throw Error('轨迹线至少需要两帧');
      this.source=source;this.selected=selected.slice();this.spec=spec;
      this.stride=Math.max(1,Math.ceil((total-1)*selected.length/4000));
      this.frames=[];this.times=[];this.points=selected.map(()=>[]);
      this.lengths=selected.map(()=>0);this.guides=selected.map(()=>[]);
      if(spec.siteElement)this.sites=selected.map(()=>[]);
    }
    add(frame,ids,index,keep,time){
      const image=fields.image(frame,this.spec.periodic),current=ids.map(i=>metrics.position(frame,i));
      if(this.previous){
        for(let i=0;i<ids.length;i++){
          const d=image(sub(current[i],this.previous[i]));
          this.lengths[i]+=length(d);
          this.unwrapped[i]=add(this.unwrapped[i],d);
        }
      }else this.unwrapped=current;
      this.previous=current;
      if(!keep){
        // Record only ambiguous intermediate images. This lets a growing
        // line end on the exact live atom even with very coarse sampling.
        if(this.spec.periodic)for(let k=0;k<ids.length;k++){
          const list=this.guides[k],last=list[list.length-1],points=this.points[k];
          const base=last?.index>this.frames[this.frames.length-1]?last.point:points[points.length-1];
          const estimate=add(base,image(sub(current[k],base)));
          if(length(sub(estimate,this.unwrapped[k]))>1e-6)list.push({index,point:this.unwrapped[k]});
        }
        return;
      }
      this.frames.push(index);this.times.push(time);
      this.points.forEach((path,k)=>{
        path.push(this.unwrapped[k]);
        if(this.sites)this.sites[k].push(closest(frame,ids[k],this.spec.siteElement,image));
      });
    }
    result(){
      const {source,selected,stride,frames,points,lengths,guides,times,sites,spec}=this;
      const timed=times.every((t,k)=>Number.isFinite(t.time)&&t.unit===times[0].unit&&(!k||t.time>times[k-1].time));
      return {kind:'trails',selected,source,stride,frames,points,lengths,guides,sites,
        displacement:points.map(path=>length(sub(path[path.length-1],path[0]))),
        times:timed?times.map(t=>t.time):undefined,timeUnit:timed?times[0].unit:undefined,
        first:frames[0]+1,last:frames[frames.length-1]+1,step:spec.step??1,periodic:spec.periodic,
        focus:!!spec.focus,siteElement:spec.siteElement,contextElement:spec.contextElement||'*',trailMode:spec.trailMode||'full',
        colorBy:spec.colorBy||(selected.length>1?'atom':'time'),radius:spec.radius??.065};
    }
  }
  function floorIndex(list,frame,get=v=>v){
    let lo=0,hi=list.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(get(list[mid])<=frame)lo=mid+1;else hi=mid;
    }
    return lo-1;
  }
  function anchorAt(frame,trail,k,index,left,id,nearest){
    const guides=trail.guides?.[k]||[],guide=guides[floorIndex(guides,index,v=>v.index)];
    const path=trail.points[k],base=guide?.index>trail.frames[left]?guide.point:path[left];
    return index===trail.frames[left]?path[left]:add(base,nearest(sub(metrics.position(frame,id),base)));
  }
  // A site at a cell corner needs substrate atoms from adjacent images.
  // Keep the path continuous and show one physical copy of each neighbor.
  // All coordinates are shifted by lattice translations only.
  function neighborhood(frame,shown,trail,index){
    if(!trail?.focus||!trail.periodic||frame.protein)return shown;
    const ids=metrics.correspondence(trail.source,frame,trail.selected);
    const nearest=fields.image(frame,true),left=Math.max(0,floorIndex(trail.frames,index));
    const initial=trail.points[0][0],origin=frame.origin||[0,0,0];
    const reference=nearest(sub(initial,origin)),tracked=new Map(),center=[0,0,0];
    for(const [k,id] of ids.entries()){
      const base=trail.points[k][0],start=add(reference,nearest(sub(base,initial)));
      const expected=add(start,sub(anchorAt(frame,trail,k,index,left,id,nearest),base));
      const actual=add(expected,nearest(sub(vector(shown.atoms[id]),expected)));
      tracked.set(id,actual);
      for(let j=0;j<3;j++)center[j]+=actual[j]/ids.length;
    }
    const atoms=shown.atoms.map((atom,i)=>{
      const [x,y,z]=tracked.get(i)||add(center,nearest(sub(vector(atom),center)));
      return {...atom,x,y,z};
    });
    return {...shown,atoms,pathNeighborhood:true};
  }
  function display(frame,shown,trail,index){
    const {source,selected,frames,points,periodic,trailMode,times}=trail;
    const ids=metrics.correspondence(source,frame,selected),nearest=fields.image(frame,periodic);
    const cursor=floorIndex(frames,index),left=Math.max(0,cursor);
    const first=frames[0],last=frames[frames.length-1],growing=trailMode==='growing';
    return points.map((path,k)=>{
      const i=ids[k],pos=vector(shown.atoms[i]);
      const anchor=anchorAt(frame,trail,k,index,left,i,nearest);
      const shift=sub(pos,anchor),end=growing?cursor+1:path.length;
      const line=path.slice(0,end).map(p=>add(p,shift));
      const fractions=frames.slice(0,end).map((n,j)=>times?(times[j]-times[0])/(times[times.length-1]-times[0]):(n-first)/(last-first));
      if(growing&&index>frames[left]&&index<last){line.push(pos);fractions.push((index-first)/(last-first));}
      const extent=trail.focus?path.map(p=>add(p,shift)):null;
      return {i,path:line,fractions,extent,focus:trail.focus,color:palette[k%palette.length],byTime:trail.colorBy==='time',
        radius:trail.radius??.065,contextElement:trail.contextElement??'*',current:pos,
        lastShown:growing?Math.min(last,index)+1:last+1,
        site:trail.sites&&(frames[cursor]===index?trail.sites[k][cursor]:closest(frame,i,trail.siteElement,nearest)),
        sample:cursor,frame:frames[cursor]};
    });
  }
  // Parallel-transport a ring along the line. Shared rings eliminate the
  // thousands of overlapping cylinder caps otherwise needed for AIMD.
  function tubes(line,section,include){
    const {path,fractions,radius,byTime,color}=line,parts=[],markers=[];
    const sides=10;
    let run=[];
    function flush(){
      if(run.length<2){run=[];return;}
      const vertexArr=[],normalArr=[],faceArr=[],colors=[];
      let u;
      for(let m=0;m<run.length;m++){
        const k=run[m],p=path[k],before=m?unit(sub(p,path[run[m-1]])):null;
        const after=m+1<run.length?unit(sub(path[run[m+1]],p)):null;
        const tangent=before&&after&&dot(before,after)>-.99?unit(add(before,after)):after||before;
        if(u)u=u.map((x,j)=>x-dot(u,tangent)*tangent[j]);
        if(!u||length(u)<1e-5)u=cross(tangent,Math.abs(tangent[0])<.84?[1,0,0]:[0,1,0]);
        u=unit(u);
        const v=cross(tangent,u),shade=byTime?colorAt(fractions[k]):color;
        include({x:p[0]-radius,y:p[1]-radius,z:p[2]-radius});
        include({x:p[0]+radius,y:p[1]+radius,z:p[2]+radius});
        for(let j=0;j<sides;j++){
          const angle=j*2*Math.PI/sides,c=Math.cos(angle),s=Math.sin(angle);
          const [x,y,z]=u.map((x,l)=>x*c+v[l]*s);
          normalArr.push({x,y,z});colors.push(shade);
          vertexArr.push({x:p[0]+radius*x,y:p[1]+radius*y,z:p[2]+radius*z});
          if(m){
            const a=(m-1)*sides+j,b=(m-1)*sides+(j+1)%sides;
            faceArr.push(a,b,b+sides,a,b+sides,a+sides);
          }
        }
      }
      parts.push({vertexArr,normalArr,faceArr,color:byTime?colors:color});
      for(const k of [run[0],run[run.length-1]]){
        const [x,y,z]=path[k];
        markers.push({center:{x,y,z},color:byTime?colorAt(fractions[k]):color,
          radius:radius*(k===path.length-1?2.35:1.55)});
      }
      run=[];
    }
    for(let k=0;k<path.length;k++){
      if(section&&!section.contains(path[k])){flush();continue;}
      if(!run.length||length(sub(path[k],path[run[run.length-1]]))>1e-7)run.push(k);
    }
    flush();return {parts,markers};
  }
  const siteKey=site=>site?String(site.id??site.atom):'—';
  function visits(trail){
    if(!trail.sites)return null;
    const counts=new Map();
    const strips=trail.sites.map(sites=>sites.map(site=>{
      const key=siteKey(site);
      counts.set(key,(counts.get(key)||0)+1);return key;
    }));
    const keys=Array.from(counts.keys()).sort((a,b)=>counts.get(b)-counts.get(a));
    const colors=new Map(keys.map((key,i)=>[key,key==='—'?'#8e939a':
      i<palette.length?'#'+palette[i].toString(16).padStart(6,'0'):'hsl('+Math.round((i*137.5)%360)+' 55% 53%)']));
    const lanes=strips.map(strip=>{
      const frequency=new Map();
      for(const key of strip)frequency.set(key,(frequency.get(key)||0)+1);
      return [...frequency].sort((a,b)=>b[1]-a[1]);
    });
    return {strips,keys,colors,counts,lanes};
  }
  function csv(trail){
    const {frames,source,selected,points,times,timeUnit,sites,siteElement}=trail;
    const safe=s=>String(s).replace(/[^a-zA-Z0-9_]/g,'').slice(0,20);
    // IDs may be free-form strings supplied by the file. Quote them as
    // CSV text and guard spreadsheet formula prefixes when pasted.
    const quote=id=>{
      const text=String(id??'').replace(/[\r\n]/g,' ');
      return '"'+(/^\s*[=+@-]/.test(text)?"'":'')+text.replace(/"/g,'""')+'"';
    };
    const ids=source.atoms[selected[0]].id!=null;
    const rows=[['frame',...(times?['time_'+safe(timeUnit)]:[]),'source_atom','element','x_A','y_A','z_A',
      ...(sites?['nearest_'+safe(siteElement)+'_atom','distance_A']:[]),
      ...(ids?['atom_id',...(sites?['nearest_'+safe(siteElement)+'_id']:[])]:[])].join(',')];
    for(let k=0;k<selected.length;k++)frames.forEach((index,j)=>{
      const site=sites?.[k][j];
      rows.push([index+1,...(times?[times[j]]:[]),selected[k]+1,safe(source.atoms[selected[k]].elem),
        ...points[k][j],...(sites?[site?.atom??'',site?.distance??'']:[]),
        ...(ids?[quote(source.atoms[selected[k]].id),...(sites?[quote(site?.id)]:[])]:[])].join(','));
    });
    return rows.join('\n')+'\n';
  }
  function obj(trail,displayed){
    const lines=['# Atom Lens | 3D paths in angstrom | frames '+trail.first+'-'+(displayed?.[0]?.lastShown??trail.last)];
    let base=1;
    for(const [k,source] of trail.points.entries()){
      const path=displayed?.[k]?.path??source;
      if(path.length<2)continue;
      lines.push('o atom_'+(trail.selected[k]+1));
      for(const p of path)lines.push('v '+p.join(' '));
      lines.push('l '+path.map((_,i)=>base+i).join(' '));base+=path.length;
    }
    if(base===1)throw Error('当前帧还没有可保存的线段');
    return lines.join('\n')+'\n';
  }
  const api={Trail,display,neighborhood,tubes,closest,palette,ramp,colorAt,csv,obj,visits};
  if(node)module.exports=api;else root.StructurePaths=api;
})(typeof window!=='undefined'?window:globalThis);
