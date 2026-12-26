/* Display rules and ordered measurements; never modify structure coordinates. */
(function(root) {
  'use strict';
  const sub=(a,b)=>['x','y','z'].map(k=>a[k]-b[k]);
  const dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0);
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const scale=(v,s)=>v.map(x=>x*s);
  // The scalar, unrounded result is shared by the inspector and time series.
  function measurement(atoms,indices,image=v=>v) {
    const [a,b,c,d]=indices.map(i=>atoms[i]);
    if(!a||!b||indices.length<2||indices.length>4)return NaN;
    const u=image(sub(a,b));
    if(indices.length===2)return Math.hypot(...u);
    if(!c)return NaN;
    const v=image(sub(c,b)),length=Math.hypot(...u)*Math.hypot(...v);
    if(length<1e-12)return NaN;
    if(indices.length===3)return Math.acos(Math.max(-1,Math.min(1,dot(u,v)/length)))*180/Math.PI;
    if(!d)return NaN;
    const axis=scale(v,1/Math.hypot(...v)),w=image(sub(d,c));
    const p=u.map((x,i)=>x-dot(u,axis)*axis[i]),q=w.map((x,i)=>x-dot(w,axis)*axis[i]);
    if(Math.hypot(...p)*Math.hypot(...q)<1e-12)return NaN;
    return Math.atan2(dot(cross(axis,p),q),dot(p,q))*180/Math.PI;
  }
  function measure(atoms,indices,image) {
    if(indices.length<2||indices.length>4||indices.some(i=>!atoms[i]))return '';
    const value=measurement(atoms,indices,image);
    if(indices.length===2)return '距离 1–2：'+value.toFixed(4)+' Å';
    if(indices.length===3)return Number.isFinite(value)?'夹角 1–2–3：'+value.toFixed(3)+'°':'角度未定义（原子重合）';
    return Number.isFinite(value)?'二面角 1–2–3–4：'+value.toFixed(3)+'°':'二面角未定义（相邻三原子共线）';
  }
  function links(atoms,indices,image=v=>v) {
    const lines=[];
    for(let j=1;j<indices.length;j++){
      const from=indices[j-1],to=indices[j],start=atoms[from],end=atoms[to];
      const delta=sub(end,start),short=image(delta);
      if(short.every((v,k)=>Math.abs(v-delta[k])<1e-7))lines.push({from,to,start,end});
      else{
        // The two short halves point to the same periodic midpoint. Never
        // draw the long line through the box when measuring a short contact.
        const mid=(a,sign)=>({x:a.x+sign*short[0]/2,y:a.y+sign*short[1]/2,z:a.z+sign*short[2]/2});
        lines.push({from,to,start,end:mid(start,1),dashed:true},{from,to,start:end,end:mid(end,-1),dashed:true});
      }
    }
    return lines;
  }
  // Row numbers are a safe fallback only for matching, entirely ID-less
  // topologies. A dropped or duplicate ID must not transfer a local style
  // (or a measurement anchor) to a different atom in a later frame.
  function indexMapping(a,b) {
    const sameRow=i=>i;
    if(a===b)return sameRow;
    const compatible=(atom,other)=>other&&atom.elem===other.elem&&
      ['chain','resid','residue','name'].every(k=>(atom[k]??'')===(other[k]??''));
    const none=()=>undefined;
    if(!a.atoms.some(atom=>atom.id!=null)&&!b.atoms.some(atom=>atom.id!=null))
      return a.atoms.length===b.atoms.length&&a.atoms.every((atom,i)=>compatible(atom,b.atoms[i]))?sameRow:none;
    const seen=new Set(),lookup=new Map();
    for(const {id} of a.atoms){
      if(id==null||id===''||seen.has(id))return none;
      seen.add(id);
    }
    for(const [i,{id}] of b.atoms.entries()){
      if(id==null||id===''||lookup.has(id))return none;
      lookup.set(id,i);
    }
    return i=>{
      const atom=a.atoms[i],j=lookup.get(atom?.id);
      return j!=null&&compatible(atom,b.atoms[j])?j:undefined;
    };
  }
  function remap(a,b,indices) {
    if(!indices.length)return [];
    const mapped=indexMapping(a,b);
    return Array.from(indices,mapped).filter(i=>i!=null&&b.atoms[i]);
  }
  function toggleIndices(selected,hits) {
    const result=new Set(selected);
    for(const index of hits) {if(result.has(index))result.delete(index);else result.add(index);}
    return [...result];
  }
  function formula(atoms,indices) {
    const counts=new Map();for(const i of indices){const e=atoms[i].elem;counts.set(e,(counts.get(e)||0)+1);}
    const order='X H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og'.split(' ');
    return [...counts].sort((a,b)=>order.indexOf(a[0])-order.indexOf(b[0])).map(([e,n])=>(n===1?'':n)+e).join('+');
  }
  class DisplayState {
    constructor(){this.hiddenElements=new Set();this.overrides=new Map();}
    apply(frame,indices,patch){
      for(const index of indices) {
        const rule={...this.overrides.get(index),...patch};
        for(const key of Object.keys(rule))if(rule[key]==null)delete rule[key];
        if(Object.keys(rule).length)this.overrides.set(index,rule);
        else this.overrides.delete(index);
      }
    }
    reset(frame,indices){for(const i of indices)this.overrides.delete(i);}
    clearField(field,match=null){
      for(const [index,rule] of this.overrides){
        if(!(field in rule)||(match&&!match(index)))continue;
        delete rule[field];
        if(!Object.keys(rule).length)this.overrides.delete(index);
      }
    }
    showAll(){
      this.hiddenElements.clear();
      this.clearField('visible');
    }
    setElement(frame,elem,visible){
      if(visible)this.hiddenElements.delete(elem);else this.hiddenElements.add(elem);
      this.clearField('visible',i=>frame.atoms[i]?.elem===elem);
    }
    // A value shared by the whole target, even if it spans several local styles.
    valueFor(frame,selection,defaults,field){
      const valueAt=i=>this.overrides.get(i)?.[field]??
        (field==='visible'?!this.hiddenElements.has(frame.atoms[i].elem):defaults[field]);
      if(selection.length){
        const first=valueAt(selection[0]);
        return selection.some(i=>valueAt(i)!==first)?'mixed':first;
      }
      if(!frame?.atoms.length||!this.overrides.size)return defaults[field];
      const first=valueAt(0);
      if(first!==defaults[field]&&this.overrides.size<frame.atoms.length)return 'mixed';
      for(const i of this.overrides.keys())if(valueAt(i)!==first)return 'mixed';
      return first;
    }
    transition(a,b){
      if(!this.overrides.size||a===b)return;
      const mapped=indexMapping(a,b),next=new Map();
      for(const [i,rule] of this.overrides){
        const target=mapped(i);
        if(target!=null&&b.atoms[target])next.set(target,rule);
      }
      this.overrides=next;
    }
    resolve(atom,index,defaults){
      const rule=this.overrides.get(index)||{};
      return {...defaults,...rule,visible:rule.visible??!this.hiddenElements.has(atom.elem)};
    }
  }
  function inRectangle(points,start,end) {
    const minX=Math.min(start.x,end.x),maxX=Math.max(start.x,end.x),minY=Math.min(start.y,end.y),maxY=Math.max(start.y,end.y);
    return points.filter(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)&&p.x>=minX&&p.x<=maxX&&p.y>=minY&&p.y<=maxY).map(p=>p.index);
  }
  const selectionColor=0x12b6ad;
  function outlineRing(center,radius,normal,width,cameraDistance=Infinity,segments=48,inset=0) {
    // Camera-facing silhouette ring, not a sphere shell. Its plane remains at
    // the tangent circle, so the normal WebGL depth buffer handles occlusion.
    const n=normal.map(v=>v/Math.hypot(...normal));
    const u=cross(Math.abs(n[2])<.9?[0,0,1]:[0,1,0],n);
    const length=Math.hypot(...u);for(let i=0;i<3;i++)u[i]/=length;
    const v=cross(n,u),offset=Number.isFinite(cameraDistance)?radius*radius/Math.max(radius*1.01,cameraDistance):0;
    const silhouette=Math.sqrt(Math.max(0,radius*radius-offset*offset));
    const vertexArr=[],normalArr=[],faceArr=[];
    for(let step=0;step<=segments;step++)for(const r of [silhouette*.998+inset,silhouette+width]) {
      const theta=step*2*Math.PI/segments;
      const point=n.map((value,i)=>[center.x,center.y,center.z][i]+value*offset+r*(u[i]*Math.cos(theta)+v[i]*Math.sin(theta)));
      vertexArr.push({x:point[0],y:point[1],z:point[2]});normalArr.push({x:n[0],y:n[1],z:n[2]});
    }
    for(let step=0;step<segments;step++){const i=step*2;faceArr.push(i,i+1,i+2,i+1,i+3,i+2);}
    return {vertexArr,normalArr,faceArr,color:selectionColor,opacity:1};
  }
  const api={measure,measurement,links,remap,DisplayState,inRectangle,outlineRing,selectionColor,toggleIndices,formula};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.StructureSelection=api;
})(typeof window!=='undefined'?window:globalThis);
