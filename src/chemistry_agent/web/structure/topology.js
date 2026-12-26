/* Decorate GROMACS coordinates with residue topology when identities are
 * available. Never derive biological chain IDs from chemical elements. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const context=node?require('./context.js'):root.StructureContext;
  const bonds=node?require('./protein-bonds.js'):root.StructureProteinBonds;
  const waters=new Set(['HOH','H2O','WAT','SOL','DOD','TIP3','TIP3P','TIP4P','SPC']);
  const cache=new WeakMap();
  function matches(template,frame){
    return template.atoms.length===frame.atoms.length&&template.atoms.every((a,i)=>{
      const b=frame.atoms[i];
      return a.elem===b.elem&&a.name===b.name&&a.resid===b.resid&&a.residue===b.residue;
    });
  }
  function apply(frame,template){
    // The binary coordinate stream supplies no names. Labels come only
    // from the chosen topology. Retain stream IDs for cross-frame matching.
    if(!matches(template,frame))throw Error('拓扑与轨迹的原子名称或顺序不一致');
    const atoms=frame.atoms.map((a,i)=>({...template.atoms[i],...a,index:i}));
    const protein=template.protein?{...template.protein,md:true}:null;
    return {...frame,atoms,protein,bonded:template.bonded};
  }
  function infer(frame){
    const {atoms}=frame;
    if(!atoms.some(a=>a.name==='CA'||a.name==='P'||a.name==="C4'"))return frame;
    const residues=[];
    for(const [i,a] of atoms.entries()){
      const last=residues.at(-1);
      if(!last||last.resid!==a.resid||last.name!==a.residue||last.names.has(a.name))
        residues.push({resid:a.resid,name:a.residue,names:new Set(),first:i,indices:[]});
      const r=residues.at(-1);
      r.names.add(a.name);r.indices.push(i);
    }
    let count=0;
    for(const r of residues){
      const name=r.name?.toUpperCase()||'';
      const aa=context.code.has(name)||(/^[CN]/.test(name)&&context.code.has(name.slice(1)));
      const amino=r.names.has('CA')&&(aa||['N','C','O'].every(key=>r.names.has(key)))&&
        r.indices.some(i=>atoms[i].name==='CA'&&atoms[i].elem==='C');
      const nucleic=/^D?[ACGUT][35]?$/.test(name)&&(r.names.has('P')||r.names.has("C4'"));
      r.kind=amino?'protein':nucleic?'nucleic':waters.has(name)?'water':'ligand';
      if(amino||nucleic)count++;
    }
    if(count<2)return frame;
    const chains=new Map();
    let segment,previous;
    for(const r of residues){
      const polymer=context.polymer(r.kind);
      if(polymer){
        if(!previous||previous.kind!==r.kind||Number(r.resid)<=Number(previous.resid)){
          const name='?'+(chains.size+1);
          segment={name,index:chains.size,count:0,oxygen:0};
          if(r.kind==='nucleic')segment.polymer=r.name.startsWith('D')?'DNA':'RNA';
          chains.set(name,segment);
        }
        if(r.names.has('O'))segment.oxygen++;
      }
      for(const i of r.indices){
        const a=atoms[i];
        Object.assign(a,{index:i,chain:'',segment:polymer?segment.name:'',residueKey:r.first+1,
          kind:r.kind,atom:a.name,resn:r.name,resi:Number(r.resid),icode:'',hetflag:!polymer,
          ss:'c',ordinal:polymer?segment.count:0,bonds:[],bondOrder:[]});
      }
      if(polymer)segment.count++;
      previous=r;
    }
    frame.protein={chains,md:true,unknownChains:true,hasWater:residues.some(r=>r.kind==='water'),
      hasLigand:residues.some(r=>r.kind==='ligand'),hasHydrogen:atoms.some(a=>bonds.hydrogen(a.elem)),
      defaultStyle:[...chains.values()].some(c=>c.oxygen>=2)?'cartoon':'trace'};
    bonds.assign(frame);
    return frame;
  }
  function decorate(frame,source){
    if(!/^GROMACS /.test(frame.info?.source_format||''))return frame;
    if(source.pdbTemplate)return apply(frame,source.pdbTemplate);
    const previous=cache.get(source);
    if(previous&&matches(previous,frame))return apply(frame,previous);
    const result=infer(frame);
    if(result.protein)cache.set(source,result);
    return result;
  }
  const api={decorate,infer};
  if(node)module.exports=api;else root.StructureTopology=api;
})(typeof window!=='undefined'?window:globalThis);
