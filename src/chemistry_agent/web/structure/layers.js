/* Display-only reference models, displacement vectors and section planes.
 * An overlay is fitted onto the current model, never the other way around.
 * All external frame references are immutable snapshots. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const metrics=node?require('./metrics.js'):root.StructureMetrics;
  const fields=node?require('./fields.js'):root.StructureFields;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const axes=['x','y','z'];
  const vector=a=>[a.x,a.y,a.z];
  const sub=(a,b)=>a.map((x,k)=>x-b[k]);
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  function normalize(v){
    const norm=Math.hypot(...v);
    if(!Number.isFinite(norm)||norm<1e-12)throw Error('法向量不能为零');
    return v.map(x=>x/norm);
  }
  function span(frame,order){
    const origin=vector(frame.atoms[order[0]]);
    let first;
    for(let i=1;i<order.length;i++){
      const v=sub(vector(frame.atoms[order[i]]),origin);
      if(!first&&Math.hypot(...v)>1e-6)first=v;
      else if(first&&Math.hypot(...cross(first,v))>1e-7)return true;
    }
    return false;
  }
  function pairs(current,ref,options){
    const src=options.source??current;
    const follow=ids=>src===current?ids:metrics.correspondence(src,current,ids);
    if(options.pairs){
      const left=[],right=[];
      for(const [i,j] of options.pairs){
        if(!src.atoms[i]||!ref.atoms[j]||src.atoms[i].elem!==ref.atoms[j].elem)
          throw Error('映射中的元素或序号不匹配');
        left.push(i);right.push(j);
      }
      if(new Set(left).size!==left.length||new Set(right).size!==right.length)
        throw Error('映射中有重复原子');
      // A user-defined pair refers to the frame where it was picked.
      // Keep tracking those IDs if the trajectory later changes row order.
      return [follow(left),right];
    }
    const original=metrics.scope(src,options.scope??'all',options.selected);
    const left=follow(original);
    if(options.match==='order'){
      const right=options.scope==='selected'?original:metrics.scope(ref,options.scope??'all');
      if(left.length!==right.length||left.some((i,k)=>current.atoms[i].elem!==ref.atoms[right[k]]?.elem))
        throw Error('按顺序匹配时元素或原子数不一致');
      return [left,right];
    }
    return [left,metrics.correspondence(current,ref,left)];
  }
  function align(current,ref,options={}){
    const mode=options.mode??'raw';
    if(!['raw','translate','rigid'].includes(mode))throw Error('无效的对齐方式');
    if(options.match==='none'){
      if(mode!=='raw')throw Error('仅叠加时需要使用原始坐标');
      return {xyz:metrics.coordinates(ref,fields.indices(ref),current.origin),mapping:new Int32Array(current.atoms.length).fill(-1),
        displacement:null,count:0,rmsd:null};
    }
    const [left,right]=pairs(current,ref,options);
    if(!left.length)throw Error('没有可用的分析原子');
    if(mode==='rigid'&&(left.length<3||!span(current,left)||!span(ref,right)))
      throw Error('旋转对齐至少需要三个不共线原子');
    const all=fields.indices(ref);
    const xyz=metrics.coordinates(ref,all,current.origin),target=new Float64Array(xyz.length);
    const mapping=new Int32Array(current.atoms.length).fill(-1);
    // If only a core is fitted, still show the displacement of the other
    // mappable atoms. Never substitute a failed identity match with order.
    if(!options.pairs){
      if(options.match==='order'){
        const src=options.source??current;
        if(ref.atoms.length===src.atoms.length&&src.atoms.every((a,i)=>a.elem===ref.atoms[i].elem)){
          const byId=src===current?null:metrics.idMap(src.atoms);
          for(let i=0;i<mapping.length;i++){
            const j=byId?byId.get(current.atoms[i].id):i;
            if(current.atoms[i].elem===ref.atoms[j]?.elem)mapping[i]=j;
          }
        }
      }else{
        const ids=metrics.idMap(ref.atoms);
        for(let i=0;i<mapping.length;i++){
          const a=current.atoms[i],j=ids?ids.get(a.id):i,b=ref.atoms[j];
          if(b&&a.elem===b.elem&&(ids||current.atoms.length===ref.atoms.length)&&
            ['chain','resid','residue','name'].every(k=>(a[k]??'')===(b[k]??'')))mapping[i]=j;
        }
      }
    }
    left.forEach((id,k)=>mapping[id]=right[k]);
    const nearest=fields.image(current,options.periodic??false);
    for(let i=0;i<mapping.length;i++){
      const j=mapping[i];if(j<0)continue;
      const a=vector(current.atoms[i]),b=xyz.subarray(3*j,3*j+3);
      const d=nearest(sub(b,a));
      target.set(a,j*3);xyz.set(a.map((x,k)=>x+d[k]),j*3);
    }
    metrics.fit(target,xyz,right,mode);
    let squared=0;
    const displacement=new Float64Array(3*mapping.length).fill(NaN);
    for(let i=0;i<mapping.length;i++){
      const j=mapping[i];if(j<0)continue;
      for(let k=0;k<3;k++)displacement[i*3+k]=target[3*j+k]-xyz[3*j+k];
    }
    for(const i of left)for(let k=0;k<3;k++)squared+=displacement[3*i+k]**2;
    return {xyz,mapping,displacement,rmsd:Math.sqrt(squared/left.length),count:left.length};
  }
  function normal(frame,rule){
    let n=rule.normal;
    if(!Array.isArray(n)||n.length!==3||!n.every(Number.isFinite))throw Error('请填写三个法向量分量');
    if(rule.basis==='hkl'){
      if(!frame.cell)throw Error('晶面指数需要晶胞');
      const dual=geometry.basis(frame.cell).reciprocal;
      n=axes.map((_,k)=>n.reduce((sum,x,j)=>sum+x*dual[j][k],0));
    }
    return normalize(n);
  }
  function section(frame,rule){
    const n=normal(frame,rule),dist=new Float64Array(frame.atoms.length);
    let min=Infinity,max=-Infinity;
    const lo=[Infinity,Infinity,Infinity],hi=lo.map(v=>-v);
    for(const [i,a] of frame.atoms.entries()){
      if(a.virtual)continue;
      const d=a.x*n[0]+a.y*n[1]+a.z*n[2];dist[i]=d;
      if(d<min)min=d;if(d>max)max=d;
      for(let k=0;k<3;k++){
        const x=a[axes[k]];if(x<lo[k])lo[k]=x;if(x>hi[k])hi[k]=x;
      }
    }
    const offset=rule.offset??0,width=rule.width??2;
    if(!(Number.isFinite(min)&&Number.isFinite(offset)&&Number.isFinite(width)&&width>0))
      throw Error('请输入有效的切片位置与厚度');
    const sourceOffset=frame.origin?dot(frame.origin,n):0;
    const center=rule.origin==='zero'?-sourceOffset:(min+max)/2;
    const level=center+offset;
    const mode=rule.mode||'slab';
    const keep=d=>mode==='above'?d>=-1e-8:mode==='below'?d<=1e-8:Math.abs(d)<=width/2+1e-8;
    const contains=p=>keep(dot(n,p)-level);
    let count=0;
    const mask=Uint8Array.from(dist,(d,i)=>{
      if(!frame.atoms[i].virtual&&keep(d-level)){count++;return 1;}
      return 0;
    });
    // Intersect the arbitrary plane with the twelve edges of the atom
    // bounding box. Use the camera's first two rotation rows so the
    // cross-section chart has exactly the same roll as Face plane.
    const [qx,qy,qz,qw]=orientation(n);
    const u=[1-2*(qy*qy+qz*qz),2*(qx*qy-qz*qw),2*(qx*qz+qy*qw)];
    const v=cross(n,u);
    const corners=Array.from({length:8},(_,m)=>lo.map((x,i)=>m>>i&1?hi[i]+.6:x-.6));
    function outline(z){
      const points=[];
      for(let j=0;j<8;j++)for(let k=0;k<3;k++){
        if(j>>k&1)continue;
        const a=corners[j],b=corners[j|1<<k],edge=sub(b,a),den=dot(n,edge);
        if(Math.abs(den)<1e-12)continue;
        const t=(z-dot(n,a))/den;
        if(t<0||t>1)continue;
        const p=a.map((x,i)=>x+t*edge[i]);
        if(!points.some(q=>Math.hypot(...sub(p,q))<1e-7))points.push(p);
      }
      if(points.length<3)return [];
      const center=[0,1,2].map(k=>points.reduce((sum,p)=>sum+p[k],0)/points.length);
      const angle=p=>Math.atan2(dot(sub(p,center),v),dot(sub(p,center),u));
      return points.sort((a,b)=>angle(a)-angle(b));
    }
    const borders=rule.guide===false?[]:(mode==='slab'?[level-width/2,level+width/2]:[level]).map(outline);
    return {normal:n,min:min-center,max:max-center,level:level+sourceOffset,mask,count,contains,borders,u,v};
  }
  function orientation(n){
    // Quaternion rotating the unit normal to camera +Z.
    return n[2]<-1+1e-10?[1,0,0,0]:normalize([n[1],-n[0],0,1+n[2]]);
  }
  const api={align,section,orientation,normal,vector,sub,dot,cross};
  if(node)module.exports=api;else root.StructureLayers=api;
})(typeof window!=='undefined'?window:globalThis);
