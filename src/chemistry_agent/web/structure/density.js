/* Read VASP real-space grids without materializing a second copy of the file.
 * Grid origin is 0, not 1/2 voxel. NX runs fastest. See docs/analysis.md. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const parser=node?require('./parser.js'):root.StructureParser;
  const trajectory=node?require('./trajectory-store.js'):root.StructureTrajectory;
  const pattern=/^(CHGCAR|CHGDIFF|CHG|AECCAR[012]|PARCHG|LOCPOT|ELFCAR)(?:[._-].*)?$|[.](chgcar|chg|chgdiff|parchg|locpot|elfcar)$/i;
  function type(name) {
    const match=name.match(pattern);
    return match&&!/\.(gz|bz2|xz|zip)$/i.test(name)?(match[1]||match[2]).toUpperCase():null;
  }
  function volume([a,b,c]){
    return Math.abs(a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]));
  }
  const product=arr=>arr.reduce((p,v)=>p*v,1);
  const numeric=word=>Number(/[dD]/.test(word)?word.replace(/[dD]/,'e'):word);
  const words=line=>line.trim().split(/\s+/);
  const dimensions=line=>/^\s*\d+\s+\d+\s+\d+\s*$/.test(line)?words(line).map(Number):null;
  const tick=()=>new Promise(resolve=>setTimeout(resolve,0));

  // A small buffer of lines is considerably cheaper than decoding each of
  // several million 5-number rows separately, especially on remote sources.
  class Rows {
    constructor(file,progress){
      this.file=file;this.offset=0;this.chunk=[];this.i=0;this.rest='';
      this.progress=progress;this.decoder=new TextDecoder();this.last=0;
    }
    async next(){
      while(this.i===this.chunk.length){
        if(this.offset===this.file.size)return null;
        const end=Math.min(this.file.size,this.offset+1048576);
        const bytes=await this.file.slice(this.offset,end).arrayBuffer();
        if(bytes.byteLength!==end-this.offset)throw Error('体数据读取不完整');
        this.offset=end;
        const more=end<this.file.size;
        const text=this.rest+this.decoder.decode(bytes,{stream:more});
        this.chunk=text.split(/\r?\n/);this.rest=more?this.chunk.pop():'';this.i=0;
        if(this.rest.length>8388608)throw Error('体数据行过长');
        if(performance.now()-this.last>55){
          this.progress?.(end/this.file.size);await tick();this.last=performance.now();
        }
      }
      return this.chunk[this.i++];
    }
    async required(){
      const line=await this.next();
      if(line===null)throw Error('体数据读取不完整');
      return line;
    }
    async nonempty(){
      let line;
      while((line=await this.next())!==null&&!line.trim()){}
      return line;
    }
  }
  function sampling(shape,budget){
    const steps=[1,1,1],size=shape.slice();
    while(product(size)>budget){
      const j=size.indexOf(Math.max(...size));
      steps[j]++;size[j]=Math.ceil(shape[j]/steps[j]);
    }
    return {steps,size};
  }
  async function readBlock(rows,shape,scale,budget){
    const count=product(shape);
    if(!Number.isSafeInteger(count)||shape.some(n=>!n)||count>rows.file.size/2)
      throw Error('无效的体数据网格');
    const {steps,size}=sampling(shape,budget);
    const values=new Float32Array(product(size));
    let min=Infinity,max=-Infinity,sum=0,residual=0,q=0,s=0;
    const [nx,ny]=shape,[sx,sy,sz]=steps,full=count===values.length;
    // Average the full in-plane grid, including points skipped by the
    // display sampler. Retain just the positions available on the slider.
    const planes=size.map(n=>new Float64Array(n));
    const [alongA,alongB,alongC]=planes;
    while(q<count){
      const line=await rows.required();
      if(!line.trim())continue;
      for(const word of words(line)){
        const raw=numeric(word),v=raw*scale;
        if(!Number.isFinite(Math.fround(v))||q>=count)throw Error('体数据包含错误的数值或长度');
        const adjusted=raw-residual,next=sum+adjusted;
        residual=(next-sum)-adjusted;sum=next;
        min=Math.min(min,v);max=Math.max(max,v);
        const x=q%nx,y=Math.floor(q/nx)%ny,z=Math.floor(q/(nx*ny));
        if(!(x%sx))alongA[x/sx]+=v;
        if(!(y%sy))alongB[y/sy]+=v;
        if(!(z%sz))alongC[z/sz]+=v;
        if(full||(!(x%sx)&&!(y%sy)&&!(z%sz)))values[s++]=v;
        q++;
      }
    }
    for(const [axis,profile] of planes.entries()){
      const area=count/shape[axis];
      for(let i=0;i<profile.length;i++)profile[i]/=area;
    }
    return {values,shape,size,steps,min,max,mean:sum*scale/count,planes};
  }
  async function nextGrid(rows,shape,atomCount){
    // CHGCAR PAW occupancies are per-atom coefficients, never grid data.
    // A collinear spin file may also contain a line of initial moments.
    let line,extra=0;
    while((line=await rows.nonempty())!==null){
      const dims=dimensions(line);
      if(dims&&dims.every((v,j)=>v===shape[j]))return true;
      const occupancies=line.match(/^\s*(?:imaginary\s+)?augmentation\s+occupancies(?:\s+\(imaginary part\))?\s+\d+\s+(\d+)\s*$/i);
      if(occupancies){
        let remaining=Number(occupancies[1]);
        while(remaining>0){
          const coefficients=(await rows.required()).trim();
          if(coefficients)remaining-=words(coefficients).length;
        }
        if(remaining<0)throw Error('PAW 占据数不完整');
        continue;
      }
      const values=words(line);
      extra+=values.length;
      if(extra>atomCount||values.some(v=>!Number.isFinite(numeric(v)))||dims)
        throw Error('体数据通道网格不一致或包含多个结构');
    }
    if(extra)throw Error('体数据读取不完整');
    return false;
  }
  function labels(kind,n,diff){
    if(kind==='LOCPOT')return n===4?['V','B₁','B₂','B₃']:n===2?['V ↑','V ↓']:['V'];
    if(kind==='ELFCAR')return n===2?['ELF ↑','ELF ↓']:['ELF'];
    const charge=diff?'Δρ':kind==='PARCHG'?'ρ (partial)':'ρ';
    return n===4?[charge,'m₁','m₂','m₃']:n===2?[charge,'m (↑ − ↓)']:[charge];
  }
  async function read(file,{progress,budget=16*1024*1024,kind=type(file.name)||'CHGCAR'}={}){
    const rows=new Rows(file,progress),head=[];
    for(let i=0;i<7;i++)head.push(await rows.required());
    if(!Number.isSafeInteger(budget)||budget<8)throw Error('无效的体数据网格');
    const counts=words(head[6]).map(Number),n=counts.reduce((p,q)=>p+q,0);
    if(!n||n>1000000||counts.some(x=>!Number.isSafeInteger(x)||x<0))throw Error('元素计数无效');
    head.push(await rows.required());
    if(/^\s*s/i.test(head.at(-1)))head.push(await rows.required());
    for(let i=0;i<n;i++)head.push(await rows.required());
    const header=head.join('\n')+'\n';
    const frame=new parser.StructureDocument('POSCAR',header).frame(0);
    const cellVolume=volume(frame.cell);
    if(!Number.isFinite(cellVolume)||cellVolume<1e-10)throw Error('晶胞矩阵奇异');
    const shape=dimensions(await rows.nonempty()||'');
    if(!shape)throw Error('未找到 VASP 体数据网格');
    const density=kind!=='ELFCAR'&&kind!=='LOCPOT';
    const blocks=[];
    do{
      if(blocks.length===4)throw Error('不支持的体数据通道数');
      blocks.push(await readBlock(rows,shape,density?1/cellVolume:1,budget));
    }while(await nextGrid(rows,shape,n));
    if(blocks.length===3||kind==='ELFCAR'&&blocks.length>2)throw Error('不支持的体数据通道数');
    const diff=kind==='CHGDIFF'||/diff|delta/i.test(file.name),names=labels(kind,blocks.length,diff);
    for(const [i,block] of blocks.entries()){
      block.label=names[i];block.unit=density?(i?'μB/Å³':'Å⁻³'):kind==='LOCPOT'?'eV':'';
      if(density)block.integral=block.mean*cellVolume;
      block.signed=block.min<0&&block.max>0&&(diff||i>0||-block.min>block.max*.02);
    }
    frame.volume={kind,shape,cellVolume,blocks};
    return {frame,header};
  }
  async function open(file,options){
    const {frame,header}=await read(file,options);
    const source={count:1,complete:true,read:async()=>header,decode:()=>frame};
    const store=new trajectory.FrameStore(file.name,source);
    store.vaspPreview=true;store.xyz=false;store.put(0,header);
    return {name:file.name,store,note:'VASP 体数据 · 源码仅显示结构头'};
  }
  function level(block){
    const {min,max,mean,signed}=block;
    if(min===max)return max;
    if(signed)return Math.min(-min,max)*.22;
    if(block.label.startsWith('ELF')&&max>.75&&min<.75)return .75;
    if(max<=0)return min+(max-min)*.55;
    return min+Math.max(.05*(max-min),Math.min(.62*(max-min),1.8*(mean-min)));
  }
  function slice(block,axis,index){
    const {size,values}=block,axes=[0,1,2].filter(a=>a!==axis);
    const [width,height]=axes.map(a=>size[a]);
    const strides=[1,size[0],size[0]*size[1]];
    const data=new Float32Array(width*height);
    const p=index*strides[axis],dx=strides[axes[0]],dy=strides[axes[1]];
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)data[x+y*width]=values[p+x*dx+y*dy];
    return {width,height,data,axes};
  }
  function initialPlane(block,axis){
    const n=block.size[axis],middle=Math.floor(n/2);
    if(!block.signed)return middle;
    // A slab's geometric mid-plane can be vacuum. Use the plane with
    // the largest absolute signal, preferring the center on ties.
    const totals=new Float64Array(n),step=[1,block.size[0],block.size[0]*block.size[1]][axis];
    for(let i=0;i<block.values.length;i++)totals[Math.floor(i/step)%n]+=Math.abs(block.values[i]);
    let best=middle;
    for(let j=0;j<n;j++)if(totals[j]>totals[best]*(1+1e-5))best=j;
    return best;
  }
  function planeCorners(cell,axis,depth){
    const [a,b]=[0,1,2].filter(k=>k!==axis);
    return [[0,0],[1,0],[1,1],[0,1]].map(([u,v])=>{
      const [x,y,z]=cell[axis].map((n,k)=>n*depth+u*cell[a][k]+v*cell[b][k]);
      return {x,y,z};
    });
  }
  function profile(block,cell,axis){
    const a=cell[(axis+1)%3],b=cell[(axis+2)%3];
    const area=Math.hypot(a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]);
    const height=volume(cell)/area,step=height*block.steps[axis]/block.shape[axis];
    return {height,step,values:block.planes[axis]};
  }
  const api={type,read,open,level,slice,volume,initialPlane,planeCorners,profile};
  if(node)module.exports=api;else root.StructureDensity=api;
})(typeof window!=='undefined'?window:globalThis);
