/* Geometric water-defect candidates. No topology, atomic charge or coordinate changes.
 * Oxygen Voronoi ownership and smooth weights adapted from Andrade et al.,
 * PNAS 120 e2302468120 (2023). Local cutoffs and ambiguity flags are viewer heuristics. */
(function(root){
  'use strict';
  const geometry=typeof module!=='undefined'?require('./geometry.js'):root.StructureGeometry;
  const radius=2.6,lambda=12,sharingGap=.10,defaultCutoff=1.35;
  const hydrogen=elem=>elem==='H'||elem==='D'||elem==='T';
  const colors={plus:0xe05aaf,minus:0x008cda,shared:0xf4a122};
  const symbols={plus:'H₃O⁺',minus:'OH⁻',shared:'O···H···O'};
  const key=(x,y,z)=>x+','+y+','+z;
  // Fold only for neighbor search. Replicate oxygens near periodic faces into
  // Cartesian bins. Reciprocal plane distances work for tilted and slab cells.
  function oxygenGrid(frame){
    const periodic=frame.cell?(frame.pbc||[true,true,true]):[false,false,false];
    const basis=periodic.some(Boolean)?geometry.basis(frame.cell,periodic):null;
    const reach=periodic.map((enabled,i)=>enabled?radius*Math.hypot(...basis.reciprocal[i]):0);
    if(reach.reduce((n,r)=>n*(1+2*Math.ceil(r)),1)>4096)throw Error('晶胞过小或过度倾斜，无法定位水离子');
    const bins=new Map(),sites=new Map();
    const fractional=atom=>basis.fractional([atom.x,atom.y,atom.z]).map((v,i)=>periodic[i]?v-Math.floor(v):v);
    function add(index,[x,y,z]){
      const bin=key(Math.floor(x/radius),Math.floor(y/radius),Math.floor(z/radius));
      if(!bins.has(bin))bins.set(bin,[]);
      bins.get(bin).push({index,x,y,z});
    }
    frame.atoms.forEach((atom,i)=>{
      if(atom.elem!=='O'||atom.virtual)return;
      sites.set(i,{index:i,hydrogens:[],delta:-2});
      if(!basis){add(i,[atom.x,atom.y,atom.z]);return;}
      const f=fractional(atom);
      const lo=f.map((v,j)=>periodic[j]?Math.ceil(-reach[j]-v):0);
      const hi=f.map((v,j)=>periodic[j]?Math.floor(1+reach[j]-v):0);
      for(let a=lo[0];a<=hi[0];a++)for(let b=lo[1];b<=hi[1];b++)for(let c=lo[2];c<=hi[2];c++)
        add(i,basis.cartesian([f[0]+a,f[1]+b,f[2]+c]));
    });
    function neighbors(atom){
      const [x,y,z]=basis?basis.cartesian(fractional(atom)):[atom.x,atom.y,atom.z];
      const a=Math.floor(x/radius),b=Math.floor(y/radius),c=Math.floor(z/radius);
      const distances=new Map();
      for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(let k=-1;k<=1;k++){
        const bin=bins.get(key(a+i,b+j,c+k));
        if(!bin)continue;
        for(const o of bin){
          const d2=(o.x-x)**2+(o.y-y)**2+(o.z-z)**2;
          if(d2<=radius*radius&&d2<(distances.get(o.index)??Infinity))distances.set(o.index,d2);
        }
      }
      return Array.from(distances,([index,d2])=>({index,d:Math.sqrt(d2)})).sort((u,v)=>u.d-v.d);
    }
    return {sites,neighbors};
  }
  function analyze(frame,{cutoff=defaultCutoff,scope=null}={}){
    if(!Number.isFinite(cutoff)||cutoff<1||cutoff>2)throw Error('O–H 距离上限应在 1 到 2 Å 之间');
    const {sites,neighbors}=oxygenGrid(frame);
    const shared=[],ambiguous=new Set(),entries=[],marks=new Map(),counts={plus:0,minus:0,shared:0};
    let ignored=0;
    frame.atoms.forEach((atom,h)=>{
      if(atom.virtual||!hydrogen(atom.elem))return;
      const nearby=neighbors(atom),first=nearby[0];
      if(!first||first.d>cutoff||first.d<.2){ignored++;return;}
      // Each accepted H contributes a total weight of one, including ties.
      let sum=0;
      for(const item of nearby)sum+=item.weight=Math.exp(-lambda*(item.d-first.d));
      for(const item of nearby)sites.get(item.index).delta+=item.weight/sum;
      const tied=nearby.filter(item=>item.d-first.d<=sharingGap+1e-9);
      if(tied.length>1){
        const oxygens=tied.map(item=>item.index);
        for(const i of oxygens)ambiguous.add(i);
        shared.push({kind:'shared',index:h,oxygens,hydrogens:[h],gap:nearby[1].d-first.d});
      }else sites.get(first.index).hydrogens.push(h);
    });
    function record(entry){
      if(scope&&!entry.oxygens.some(i=>scope.has(i)))return;
      entries.push(entry);counts[entry.kind]++;
      for(const i of [...entry.oxygens,...entry.hydrogens])marks.set(i,colors[entry.kind]);
    }
    for(const site of sites.values()){
      const n=site.hydrogens.length;
      if(ambiguous.has(site.index)||!(n===1||n===3))continue;
      record({...site,kind:n===3?'plus':'minus',oxygens:[site.index]});
    }
    for(const group of shared)record(group);
    return {entries,marks,counts,ignored,sites,ambiguous,cutoff};
  }
  const api={analyze,symbols,colors,hydrogen,sharingGap,defaultCutoff};
  if(typeof module!=='undefined')module.exports=api;else root.StructureWaterIons=api;
})(typeof window!=='undefined'?window:globalThis);
