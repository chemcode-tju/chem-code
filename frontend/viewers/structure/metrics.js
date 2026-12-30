/* Uniform-weight RMSD and RMSF. All coordinates are in Å.
 * Analysis never changes the source frame or the shared viewer camera. */
(function(root){
  'use strict';
  const geometry=typeof module!=='undefined'&&module.exports?require('./geometry.js'):root.StructureGeometry;
  const reconnect=frame=>(typeof module!=='undefined'&&module.exports?require('./context.js'):root.StructureContext).whole(frame);
  const backbone=new Set(['CA','C','N','O']);
  function scope(frame,kind,selection=[]) {
    if(kind==='selected')return Array.from(new Set(selection)).filter(i=>!frame.atoms[i]?.virtual);
    const ids=[];
    for(const [i,a] of frame.atoms.entries()){
      if(a.virtual)continue;
      if(kind==='all'||(kind==='heavy'&&!['H','D'].includes(a.elem))||
        (kind==='protein'&&a.kind==='protein')||
        (kind==='ca'&&a.kind==='protein'&&a.name==='CA')||
        (kind==='backbone'&&((a.kind==='protein'&&backbone.has(a.name))||
          (a.kind==='nucleic'&&a.name==='P'))))ids.push(i);
    }
    return ids;
  }

  function idMap(atoms) {
    if(atoms.every(a=>a.id==null))return null;
    const map=new Map();
    for(const [i,a] of atoms.entries()){
      if(a.id==null||a.id===''||map.has(a.id))throw Error('原子 ID 缺失或重复，无法可靠地比较帧');
      map.set(a.id,i);
    }
    return map;
  }
  function correspondence(reference,frame,indices,refMap=idMap(reference.atoms)) {
    const current=idMap(frame.atoms);
    if(Boolean(refMap)!==Boolean(current)||(!refMap&&reference.atoms.length!==frame.atoms.length))
      throw Error('原子数量或 ID 不匹配');
    const result=[];
    for(const i of indices){
      const a=reference.atoms[i],j=current?current.get(a?.id):i,b=frame.atoms[j];
      if(!a||!b||a.elem!==b.elem||['name','residue','resid','chain'].some(k=>(a[k]??'')!==(b[k]??'')))
        throw Error('比较所需的原子在当前帧缺失或身份不匹配');
      result.push(j);
    }
    return result;
  }

  // Symmetric Jacobi diagonalization of Horn's 4x4 quaternion matrix.
  // Taking the largest algebraic eigenvalue avoids the reflection solution.
  function rotation(m){
    const [xx,xy,xz,yx,yy,yz,zx,zy,zz]=m;
    const a=[
      [xx+yy+zz,yz-zy,zx-xz,xy-yx],
      [yz-zy,xx-yy-zz,xy+yx,xz+zx],
      [zx-xz,xy+yx,yy-xx-zz,yz+zy],
      [xy-yx,xz+zx,yz+zy,zz-xx-yy]
    ];
    const v=Array.from({length:4},(_,i)=>[0,1,2,3].map(j=>Number(i===j)));
    const tolerance=1e-14*Math.max(1,...m.map(Math.abs));
    for(let k=0;k<64;k++){
      let p=0,q=1;
      for(let i=0;i<4;i++)for(let j=i+1;j<4;j++)
        if(Math.abs(a[i][j])>Math.abs(a[p][q])){p=i;q=j;}
      if(Math.abs(a[p][q])<=tolerance)break;
      const phi=.5*Math.atan2(2*a[p][q],a[q][q]-a[p][p]);
      const c=Math.cos(phi),s=Math.sin(phi);
      for(let i=0;i<4;i++){
        const l=a[i][p],r=a[i][q];
        a[i][p]=c*l-s*r;a[i][q]=s*l+c*r;
        const u=v[i][p],w=v[i][q];
        v[i][p]=c*u-s*w;v[i][q]=s*u+c*w;
      }
      for(let j=0;j<4;j++){
        const l=a[p][j],r=a[q][j];
        a[p][j]=c*l-s*r;a[q][j]=s*l+c*r;
      }
    }
    let best=0;
    for(let i=1;i<4;i++)if(a[i][i]>a[best][best])best=i;
    const [w,x,y,z]=v.map(r=>r[best]);
    return [
      1-2*(y*y+z*z),2*(x*y-z*w),2*(x*z+y*w),
      2*(x*y+z*w),1-2*(x*x+z*z),2*(y*z-x*w),
      2*(x*z-y*w),2*(y*z+x*w),1-2*(x*x+y*y)
    ];
  }
  function centroid(x,group) {
    const c=[0,0,0];
    for(const i of group)for(let j=0;j<3;j++)c[j]+=x[i*3+j];
    return c.map(n=>n/group.length);
  }
  function fit(ref,xyz,group,mode) {
    if(mode==='raw')return;
    const a=centroid(xyz,group),b=centroid(ref,group);
    let matrix=[1,0,0,0,1,0,0,0,1];
    if(mode==='rigid'){
      const m=Array(9).fill(0);
      for(const i of group){
        const offset=3*i;
        for(let j=0;j<3;j++)for(let k=0;k<3;k++)
          m[3*j+k]+=(xyz[offset+j]-a[j])*(ref[offset+k]-b[k]);
      }
      matrix=rotation(m);
    }
    for(let i=0;i<xyz.length;i+=3){
      const x=xyz[i]-a[0],y=xyz[i+1]-a[1],z=xyz[i+2]-a[2];
      for(let j=0;j<3;j++)xyz[i+j]=matrix[3*j]*x+matrix[3*j+1]*y+matrix[3*j+2]*z+b[j];
    }
  }
  // LAMMPS coordinates are stored relative to xlo/ylo/zlo for display.
  // Comparisons must use one coordinate system even when the cell moves.
  const zero=[0,0,0];
  function position(frame,i){
    const {x,y,z}=frame.atoms[i],o=frame.origin||zero;
    return [x+o[0],y+o[1],z+o[2]];
  }
  function coordinates(frame,indices,origin=zero){
    const offset=(frame.origin||zero).map((x,k)=>x-origin[k]);
    const xyz=new Float64Array(3*indices.length);
    for(let k=0;k<indices.length;k++){
      const a=frame.atoms[indices[k]];
      if(!a||!Number.isFinite(a.x+a.y+a.z))throw Error('没有可用的原子坐标');
      xyz[3*k]=a.x+offset[0];xyz[3*k+1]=a.y+offset[1];xyz[3*k+2]=a.z+offset[2];
    }
    return xyz;
  }
  function nearestImages(frame,ref,xyz){
    if(!frame.cell||!frame.pbc?.some(Boolean))throw Error('缺少周期晶胞，无法按参考帧选择最近镜像');
    const nearest=geometry.nearestImage(frame.cell,frame.pbc);
    for(let i=0;i<xyz.length;i+=3){
      const d=[xyz[i]-ref[i],xyz[i+1]-ref[i+1],xyz[i+2]-ref[i+2]];
      const vector=nearest(d);
      if(!vector)throw Error('无法计算最近周期镜像');
      for(let j=0;j<3;j++)xyz[i+j]=ref[i+j]+vector[j];
    }
  }

  class Analysis {
    constructor(reference,{measure,align=measure,mode='rigid',periodic=false}) {
      if(!measure?.length||(!align?.length&&mode!=='raw'))throw Error('没有可用的分析原子');
      if(!['rigid','translate','raw'].includes(mode))throw Error('无效的对齐方式');
      this.reference=reference;this.mode=mode;this.periodic=periodic;
      this.mapping=idMap(reference.atoms);
      this.measure=Array.from(new Set(measure));
      this.indices=Array.from(new Set(this.measure.concat(mode==='raw'?[]:align)));
      const slots=new Map(this.indices.map((i,k)=>[i,k]));
      this.group=mode==='raw'?[]:Array.from(new Set(align)).map(i=>slots.get(i));
      this.ref=coordinates(periodic==='whole'?reconnect(reference):reference,this.indices);
      this.mean=new Float64Array(3*this.measure.length);
      this.m2=new Float64Array(this.measure.length);
      this.n=0;
    }
    add(frame) {
      const mapped=correspondence(this.reference,frame,this.indices,this.mapping);
      const current=this.periodic==='whole'?reconnect(frame):frame;
      const xyz=coordinates(current,mapped);
      if(this.periodic===true||this.periodic==='nearest')nearestImages(frame,this.ref,xyz);
      this.breaks=Math.max(this.breaks||0,current.breaks||0);
      fit(this.ref,xyz,this.group,this.mode);
      let sum=0;
      this.n++;
      for(let i=0;i<this.mean.length;i++){
        const diff=xyz[i]-this.ref[i];sum+=diff*diff;
        const delta=xyz[i]-this.mean[i];
        this.mean[i]+=delta/this.n;
        this.m2[Math.floor(i/3)]+=delta*(xyz[i]-this.mean[i]);
      }
      return Math.sqrt(sum/this.measure.length);
    }
    fluctuations(){
      return this.n?Array.from(this.m2,n=>Math.sqrt(Math.max(0,n/this.n))):[];
    }
  }
  // Preserve narrow peaks in dense traces. Keep the actual sample indices
  // for probes and exports, reduce only the polyline sent to the canvas.
  function trace(values,axis,left,right){
    const n=values.length;
    const spaced=axis&&n>1&&axis.every((x,i)=>Number.isFinite(x)&&(!i||x>axis[i-1]));
    const positions=new Float64Array(n),line=[];
    let peak=.0001,begin=0;
    for(let i=0;i<n;i++){
      const t=n===1?.5:spaced?(axis[i]-axis[0])/(axis.at(-1)-axis[0]):i/(n-1);
      positions[i]=left+(right-left)*t;
      if(values[i]>peak)peak=values[i];
    }
    while(begin<n){
      let end=begin,low=begin,high=begin;
      const pixel=Math.floor(positions[begin]);
      while(end+1<n&&Math.floor(positions[end+1])===pixel){
        end++;
        if(values[end]<values[low])low=end;
        if(values[end]>values[high])high=end;
      }
      line.push(begin);
      for(const k of [Math.min(low,high),Math.max(low,high),end])if(k>line.at(-1))line.push(k);
      begin=end+1;
    }
    const step=10**Math.floor(Math.log10(peak));
    return {positions,line,peak:Math.ceil(peak/step*2)*step/2};
  }
  const api={Analysis,scope,correspondence,rotation,trace,fit,coordinates,position,nearestImages,idMap};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.StructureMetrics=api;
})(typeof window!=='undefined'?window:globalThis);
