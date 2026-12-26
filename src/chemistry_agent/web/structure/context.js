/* Residue/group semantics and non-destructive neighborhood views. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const spatial=node?require('./spatial.js'):root.StructureSpatial;
  const selection=node?require('./selection.js'):root.StructureSelection;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const code=new Map('ALA:A ARG:R ASN:N ASP:D CYS:C GLU:E GLN:Q GLY:G HIS:H ILE:I LEU:L LYS:K MET:M PHE:F PRO:P SER:S THR:T TRP:W TYR:Y VAL:V MSE:M SEC:U PYL:O HID:H HIE:H HIP:H HSD:H HSE:H HSP:H CYX:C ASH:D GLH:E LYN:K'.split(' ').map(v=>v.split(':')));
  const polymer=k=>k==='protein'||k==='nucleic'||k==='modified';
  const letter=name=>code.get(name)||(/^D?[ACGUT]$/.test(name)?name.at(-1):'X');
  const cache=new WeakMap();
  function groups(frame){
    if(cache.has(frame))return cache.get(frame);
    const at=[],residues=new Map(),chains=new Map(),molecules=new Map();
    for(const [i,atom] of frame.atoms.entries()){
      if(atom.molecule!=null&&atom.molecule!=='0'){
        if(!molecules.has(atom.molecule))molecules.set(atom.molecule,[]);
        molecules.get(atom.molecule).push(i);
      }
      if(!atom.residue||atom.resid==null||atom.resid==='')continue;
      const chain=atom.segment??atom.chain??'';
      const key=atom.residueKey??[chain,atom.resid,atom.residue].join(':');
      let r=residues.get(key);
      if(!r){
        r={chain,resid:atom.resid,name:atom.residue,kind:atom.kind,indices:[],key};
        residues.set(key,r);
        if(polymer(r.kind)){
          if(!chains.has(chain))chains.set(chain,[]);
          chains.get(chain).push(r);
        }
      }
      at[i]=r;r.indices.push(i);
    }
    const data={at,chains,residues,molecules};
    cache.set(frame,data);return data;
  }
  function sequence(frame,chain){
    const observed=groups(frame).chains.get(chain)||[];
    const info=frame.protein?.sequence,scheme=info?.scheme.get(chain);
    if(scheme?.length){
      const lookup=new Map(observed.map(r=>[r.resid,r]));
      const result=[],seen=new Set();
      for(const p of scheme){
        if(seen.has(p.seq))continue; // alternative identities for one polymer site
        seen.add(p.seq);
        const r=lookup.get(p.resid);
        result.push(r||{...p,chain,indices:[]});
        lookup.delete(p.resid);
      }
      // Never silently omit coordinate residues on a numbering mismatch.
      if(!lookup.size)return result;
    }
    const absent=info?.unmodeled.filter(r=>r.chain===chain&&(!r.model||r.model===frame.modelNumber))||[];
    const result=observed.slice();
    if(absent.length){
      const present=new Set(observed.map(r=>r.resid));
      for(const r of absent){
        if(present.has(r.resid))continue;
        const i=result.findIndex(x=>parseInt(x.resid,10)>parseInt(r.resid,10)||
          (parseInt(x.resid,10)===parseInt(r.resid,10)&&x.resid>r.resid));
        result.splice(i<0?result.length:i,0,{...r,indices:[]});present.add(r.resid);
      }
    }
    const declared=info?.declared.get(chain);
    // Only place SEQRES-only gaps if both alignment directions agree. Never
    // invent an author number or a position for an ambiguous repeated residue.
    if(declared?.length>result.length&&result.length){
      const positions=[];
      let i=0;
      for(const r of result){
        while(i<declared.length&&declared[i]!==r.name)i++;
        if(i===declared.length)return result;
        positions.push(i++);
      }
      i=declared.length-1;
      for(let k=result.length-1;k>=0;k--){
        while(i>=0&&declared[i]!==result[k].name)i--;
        if(i--!==positions[k])return result;
      }
      const full=declared.map(name=>({name,resid:'',chain,indices:[]}));
      positions.forEach((p,k)=>{full[p]=result[k];});
      return full;
    }
    return result;
  }

  // Covalent components are a fallback for molecule selection without
  // topology. Never turn a metal slab into a molecule by a single cutoff.
  const covalent={H:.31,D:.31,T:.31,B:.85,C:.76,N:.71,O:.66,F:.57,Si:1.11,P:1.07,S:1.05,Cl:1.02,Se:1.2,Br:1.2,I:1.39};
  function components(frame){
    const data=groups(frame);
    if(data.edges)return data.edges;
    // A resolved protein graph may have isolated ions or oxygen-only water.
    // Do not let molecule selection infer new edges from those empty lists.
    if(frame.bonded){
      data.edges=frame.atoms.map(a=>a.bonds.filter(i=>covalent[a.elem]&&covalent[frame.atoms[i].elem]));
      return data.edges;
    }
    const edges=frame.atoms.map(()=>[]);
    const bond=(i,j)=>{edges[i].push(j);edges[j].push(i);};
    const grid=spatial.grid(frame,3.2,a=>!a.virtual&&!!covalent[a.elem],frame.protein&&!frame.protein.md?[]:frame.pbc);
    for(const [i,a] of frame.atoms.entries()){
      if(a.virtual||!covalent[a.elem])continue;
      if(a.bonds?.length){
        for(const j of a.bonds)if(j>i&&covalent[frame.atoms[j]?.elem])bond(i,j);
        continue;
      }
      grid.visit(i,(j,d2)=>{
        if(j<=i||d2<=.12)return;
        const b=frame.atoms[j];
        if(frame.protein&&data.at[i]!==data.at[j]){
          if(a.kind==='water'||b.kind==='water')return;
          if(!polymer(a.kind)||!polymer(b.kind))return;
          if((a.segment??a.chain)!==(b.segment??b.chain)&&!(a.elem==='S'&&b.elem==='S'))return;
        }
        if(d2<=(covalent[a.elem]+covalent[b.elem]+.32)**2)bond(i,j);
      });
    }
    data.edges=edges;return edges;
  }

  function expand(frame,hits,unit){
    if(unit==='atom'||!unit)return Array.from(new Set(hits)).filter(i=>!frame.atoms[i].virtual);
    const {at,chains,molecules}=groups(frame),result=new Set(),done=new Set();
    const add=ids=>{for(const id of ids)result.add(id);};
    for(const i of hits){
      if(result.has(i))continue;
      const r=at[i],atom=frame.atoms[i];
      if(unit==='chain'&&r&&polymer(r.kind)){
        if(!done.has(r.chain))for(const g of chains.get(r.chain))add(g.indices);
        done.add(r.chain);
      }else if(unit==='molecule'){
        if(molecules.has(atom.molecule)){add(molecules.get(atom.molecule));continue;}
        const edges=components(frame),pending=[i];
        while(pending.length){
          const j=pending.pop();
          if(result.has(j))continue;
          result.add(j);
          for(const k of edges[j])if(!result.has(k))pending.push(k);
        }
      }else add(r?.indices||[i]);
    }
    return Array.from(result).filter(i=>!frame.atoms[i].virtual);
  }
  function toggle(frame,selected,hits,unit){
    if(unit==='atom'||!unit)return selection.toggleIndices(selected,hits);
    const expanded=expand(frame,hits,unit),prior=new Set(selected);
    const remove=expanded.every(i=>prior.has(i));
    for(const i of expanded)if(remove)prior.delete(i);else prior.add(i);
    return Array.from(prior);
  }
  function environment(frame,options){
    const {source,seeds,radius,water=true,fixed=false}=options;
    if(!(Number.isFinite(radius)&&radius>0))throw Error('截断半径必须为正数');
    const remap=ids=>source===frame?ids:selection.remap(source,frame,ids);
    const centers=new Set(remap(seeds));
    if(!centers.size||centers.size!==seeds.length)return null;
    const base=fixed&&source!==frame?source:frame;
    const {at}=groups(base),members=new Set(),localGroups=new Set(),waters=new Set();
    // With a changing atom order the seed slots in a live neighborhood
    // must be those of the current frame, not those of the original frame.
    const targets=base===frame?[...centers]:seeds;
    const centerGroups=new Set(targets.map(i=>at[i]).filter(Boolean));
    const periodic=base.protein&&!base.protein.md?[]:base.pbc;
    const grid=spatial.grid(base,radius,null,periodic);
    const hits=new Map();
    function include(j){
      if(base.atoms[j].virtual)return;
      const r=at[j];
      if(!r){members.add(j);return;}
      if(r.kind==='water'&&!water&&!centerGroups.has(r))return;
      if(members.has(j))return;
      if(!centerGroups.has(r))(r.kind==='water'?waters:localGroups).add(r);
      for(const i of r.indices)if(!base.atoms[i].virtual)members.add(i);
    }
    for(const seed of targets){
      include(seed);
      grid.visit(seed,(j,d2,dx,dy,dz)=>{
        include(j);
        if(!members.has(j)||(!periodic?.some(Boolean)&&!at[j]))return;
        const key=at[j]||j;
        if(hits.has(key)&&hits.get(key).d2<=d2)return;
        hits.set(key,{seed,j,d2,delta:[dx,dy,dz]});
      });
    }
    const indices=[...members],mapped=base===frame?indices:remap(indices);
    if(mapped.length!==indices.length)return null;
    const lookup=base===frame?null:new Map(indices.map((i,p)=>[i,mapped[p]]));
    const current=i=>lookup?lookup.get(i):i;
    const contacts=[];
    if(frame.protein){
      for(const [group,{seed,j,d2}] of hits){
        if(!group.indices||centerGroups.has(group))continue;
        // The original distance is not a current contact when membership
        // is frozen. In that mode report identity only on subsequent frames.
        contacts.push({seed:current(seed),index:current(j),distance:lookup?null:Math.sqrt(d2)});
      }
      contacts.sort((a,b)=>a.distance-b.distance);
    }
    const shifts=new Map();
    // Bring nearby periodic copies to the focus, including wrapped solvent.
    // The source positions and inspector remain unchanged.
    if(hits.size&&periodic?.some(Boolean)&&frame.cell&&frame.pbc?.some(Boolean)){
      // Fixed membership does not freeze the lattice translation. A water
      // molecule can cross the cell boundary while remaining a member.
      const nearest=geometry.nearestImage(frame.cell,frame.pbc);
      const central=new Set();
      for(const seed of targets){
        const group=at[seed];
        if(!group||central.has(group))continue;
        central.add(group);
        const a=frame.atoms[current(seed)];
        for(const i of group.indices){
          if(!members.has(i))continue;
          const p=frame.atoms[current(i)],v=[p.x-a.x,p.y-a.y,p.z-a.z];
          const shift=nearest(v).map((x,k)=>x-v[k]);
          if(Math.hypot(...shift)>1e-6)shifts.set(current(i),shift);
        }
      }
      for(const [key,{seed,j,delta}] of hits){
        if(centers.has(current(j))||centerGroups.has(key))continue;
        const a=frame.atoms[current(seed)],b=frame.atoms[current(j)];
        const displacement=lookup?nearest([b.x-a.x,b.y-a.y,b.z-a.z]):delta;
        for(const i of key.indices||[j]){
          if(!members.has(i))continue;
          const p=frame.atoms[current(i)];
          const v=nearest([p.x-b.x,p.y-b.y,p.z-b.z]);
          const offset=shifts.get(current(seed));
          const s=[a.x-p.x,a.y-p.y,a.z-p.z].map((x,k)=>x+v[k]+displacement[k]+(offset?.[k]??0));
          if(Math.hypot(...s)>1e-6)shifts.set(current(i),s);
        }
      }
    }
    return {centers,members:new Set(mapped),shifts,contacts,waterCount:waters.size,residueCount:localGroups.size,only:!!options.only};
  }
  const wholeCache=new WeakMap();
  // Reconnect successive C-alpha / phosphorus markers within each chain.
  // Do not join a chain break or translate independent solvent molecules.
  function whole(frame){
    if(!frame.protein||!frame.cell||!frame.pbc?.some(Boolean))throw Error('缺少周期晶胞或聚合物主链');
    if(wholeCache.has(frame))return wholeCache.get(frame);
    const nearest=geometry.nearestImage(frame.cell,frame.pbc);
    const atoms=frame.atoms.slice(),offset=(p,q)=>[p.x-q.x,p.y-q.y,p.z-q.z];
    let breaks=0;
    const data=groups(frame);
    for(const residues of data.chains.values()){
      let previous=null;
      for(const r of residues){
        const nucleic=r.kind==='nucleic';
        const i=r.indices.find(k=>atoms[k].name===(nucleic?'P':'CA'));
        if(i===undefined){previous=null;breaks++;continue;}
        const a=frame.atoms[i];
        let center=[a.x,a.y,a.z];
        if(previous){
          const v=nearest(offset(a,previous));
          if(!a.gapBefore&&previous.part===a.part&&previous.kind===a.kind&&v&&Math.hypot(...v)<=(nucleic?9.5:5.5))
            center=[previous.x+v[0],previous.y+v[1],previous.z+v[2]];
          else breaks++;
        }
        for(const k of r.indices){
          const p=frame.atoms[k],d=nearest(offset(p,a));
          atoms[k]={...p,x:center[0]+d[0],y:center[1]+d[1],z:center[2]+d[2]};
        }
        previous=atoms[i];
      }
    }
    // Preserve the image of each solvent/ligand reference atom. Only
    // move its own split partners, never the whole solvent shell.
    for(const r of data.residues.values()){
      if(!(r.kind==='water'||r.kind==='ligand')||r.indices.length<2)continue;
      const anchor=r.indices.find(i=>!atoms[i].virtual&&!['H','D','T'].includes(atoms[i].elem));
      if(anchor===undefined)continue;
      const a=atoms[anchor];
      for(const k of r.indices){
        if(k===anchor)continue;
        const p=atoms[k],v=offset(p,a),d=nearest(v);
        if(d&&d.some((x,j)=>Math.abs(x-v[j])>1e-6))atoms[k]={...p,x:a.x+d[0],y:a.y+d[1],z:a.z+d[2]};
      }
    }
    const result={...frame,atoms,breaks};
    wholeCache.set(frame,result);return result;
  }
  function localFrame(frame,local){
    if(!local?.shifts.size)return frame;
    const atoms=frame.atoms.slice();
    for(const [i,[dx,dy,dz]] of local.shifts){
      const a=atoms[i];atoms[i]={...a,x:a.x+dx,y:a.y+dy,z:a.z+dz};
    }
    return {...frame,atoms};
  }
  const api={groups,sequence,expand,toggle,environment,localFrame,whole,polymer,letter,components,code};
  if(node)module.exports=api;else root.StructureContext=api;
})(typeof window!=='undefined'?window:globalThis);
