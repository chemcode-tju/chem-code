/* Protein connectivity shared by the PDB, mmCIF and MD readers.
 * Resolve elements before guessing bonds. Keep geometry and visibility
 * independent: hiding an atom must not change its neighbours' chemistry. */
(function(root){
  'use strict';
  const node=typeof module!=='undefined'&&module.exports;
  const context=node?require('./context.js'):root.StructureContext;
  const geometry=node?require('./geometry.js'):root.StructureGeometry;
  const spatial=node?require('./spatial.js'):root.StructureSpatial;
  const parser=node?require('./parser.js'):root.StructureParser;
  const elements=new Set([...parser.elements,'D','T']);
  const hydrogen=e=>e==='H'||e==='D'||e==='T';
  const symbol=s=>s?s[0].toUpperCase()+s.slice(1).toLowerCase():'';
  const ions=new Set('NA CL ZN MG CA LI BR CU FE MN CO NI HG CD SR CS BA SE AG AU PT PB'.split(' '));
  const radii={B:.85,C:.76,N:.71,O:.66,F:.57,Si:1.11,P:1.07,S:1.05,Cl:1.02,Se:1.2,Br:1.2,I:1.39};

  // ATOM names are not element symbols (CA, CD, NE, HG, 1HH1, etc.).
  // Keep an explicit element authoritative, including a real Hg or Ca.
  function element(name,residue,explicit,hetero,field){
    const declared=symbol(explicit?.trim().replace(/[0-9+-]+$/,''));
    if(declared&&elements.has(declared)&&declared!=='X')return declared;
    const key=name.replace(/^\d+/,'').replace(/[^a-zA-Z].*$/,'');
    const upper=key.toUpperCase(),ion=residue.toUpperCase().replace(/[0-9+-]/g,'');
    if(ions.has(ion)&&ion===upper)return symbol(upper);
    if((residue==='MSE'||residue==='SEC')&&upper==='SE')return 'Se';
    const first=upper[0],pair=symbol(key.slice(0,2));
    if(!first)return 'X';
    if(!hetero||context.code.has(residue)||field?.startsWith(' ')||/^\d/.test(name)){
      if(elements.has(first))return first;
    }
    if(upper.startsWith('H')&&!/^H[a-z]$/.test(key))return 'H';
    if(elements.has(pair))return pair;
    return elements.has(first)?first:'X';
  }

  // Heavy atom paths constrain common amino acids, including distorted
  // experimental coordinates. Keep the distance guard for missing fragments.
  const sidechains={
    GLY:'',ALA:'CA-CB',VAL:'CA-CB-CG1 CB-CG2',LEU:'CA-CB-CG-CD1 CG-CD2',
    ILE:'CA-CB-CG1-CD1 CB-CG2 CG1-CD',PRO:'CA-CB-CG-CD-N',
    SER:'CA-CB-OG',THR:'CA-CB-OG1 CB-CG2',CYS:'CA-CB-SG',SEC:'CA-CB-SE',
    MET:'CA-CB-CG-SD-CE',MSE:'CA-CB-CG-SE-CE',
    ASP:'CA-CB-CG-OD1 CG-OD2',ASN:'CA-CB-CG-OD1 CG-ND2',
    GLU:'CA-CB-CG-CD-OE1 CD-OE2',GLN:'CA-CB-CG-CD-OE1 CD-NE2',
    LYS:'CA-CB-CG-CD-CE-NZ',ARG:'CA-CB-CG-CD-NE-CZ-NH1 CZ-NH2',
    HIS:'CA-CB-CG-ND1-CE1-NE2-CD2-CG',PHE:'CA-CB-CG-CD1-CE1-CZ-CE2-CD2-CG',
    TYR:'CA-CB-CG-CD1-CE1-CZ-CE2-CD2-CG CZ-OH',
    TRP:'CA-CB-CG-CD1-NE1-CE2-CD2-CG CD2-CE3-CZ3-CH2-CZ2-CE2'
  };
  const templates=new Map();
  for(const [name,paths] of Object.entries(sidechains)){
    const pairs=[];
    for(const path of ('N-CA-C-O C-OXT C-OT1 C-OT2 C-O1 C-O2 '+paths).split(' ')){
      const names=path.split('-');
      for(let k=1;k<names.length;k++)pairs.push([names[k-1],names[k]]);
    }
    templates.set(name,pairs);
  }
  for(const [name,letter] of context.code){
    if(templates.has(name))continue;
    const base=[...context.code].find(([k,l])=>letter===l&&templates.has(k));
    if(base)templates.set(name,templates.get(base[0]));
  }

  function assign(frame,records={}){
    const {atoms}=frame,{residues,chains,at}=context.groups(frame);
    const periodic=frame.protein?.md&&frame.cell&&frame.pbc?.some(Boolean);
    const nearest=periodic?geometry.nearestImage(frame.cell,frame.pbc):null;
    const distance=(a,b)=>{
      const x=b.x-a.x,y=b.y-a.y,z=b.z-a.z;
      if(!nearest)return x*x+y*y+z*z;
      const d=nearest([x,y,z]);return d[0]*d[0]+d[1]*d[1]+d[2]*d[2];
    };
    const partners=new Map();
    function connect(i,j,order=1){
      const a=atoms[i],b=atoms[j];
      if(i===j||!a||!b||a.virtual||b.virtual||a.bonds.includes(j))return;
      a.bonds.push(j);a.bondOrder.push(order);
      b.bonds.push(i);b.bondOrder.push(order);
    }
    function offer(h,j,priority=0){
      const a=atoms[h],b=atoms[j];
      if(!a||!b||b.virtual||a.virtual||hydrogen(b.elem))return;
      if(!priority&&!radii[b.elem])return;
      const d2=distance(a,b),limit=(radii[b.elem]??1.2)+.62;
      if(d2<.16||d2>limit*limit)return;
      const old=partners.get(h);
      if(!old||priority>old.priority||priority===old.priority&&d2<old.d2)
        partners.set(h,{j,d2,priority});
    }
    const documented=new Set();
    function declared(i,j,order){
      const a=atoms[i],b=atoms[j];
      if(!a||!b||a.virtual||b.virtual||i===j)return;
      const ha=hydrogen(a.elem),hb=hydrogen(b.elem);
      if(ha&&hb){
        // Only a genuinely short, explicit bond in a non-polymer (e.g. H2).
        if(a.kind==='ligand'&&b.kind==='ligand'&&distance(a,b)<1)connect(i,j);
      }else if(ha||hb)offer(ha?i:j,ha?j:i,2);
      else{
        connect(i,j,order);
        if(at[i]&&at[i]===at[j]){documented.add(i);documented.add(j);}
      }
    }
    // With automatic bonding disabled the parser supplies only CONECT.
    const explicit=[];
    for(const [i,a] of atoms.entries()){
      if(!a.bonds?.length)continue;
      for(let k=0;k<a.bonds.length;k++)explicit.push([i,a.bonds[k],a.bondOrder[k]||1]);
      a.bonds=[];a.bondOrder=[];
    }
    for(const edge of explicit)declared(...edge);
    if(records.links?.length){
      const wanted=new Map();
      for(const [p,q] of records.links){wanted.set(p,null);wanted.set(q,null);}
      for(const [i,a] of atoms.entries()){
        const key=[a.chain,a.residue,a.resid,a.name].join(':');
        if(wanted.has(key))wanted.set(key,i);
      }
      for(const [p,q] of records.links)declared(wanted.get(p),wanted.get(q));
    }
    let sulfurs=0,grid;
    function guess(i,j,d2){
      const a=atoms[i],b=atoms[j];
      if(a.virtual||b.virtual)return;
      const ha=hydrogen(a.elem),hb=hydrogen(b.elem);
      if(ha||hb){
        if(ha!==hb)offer(ha?i:j,ha?j:i);
        return;
      }
      // Do not add a geometric shortcut between two atoms already covered
      // by intra-residue CONECT records (e.g. the carboxylate of heme).
      if(documented.has(i)&&documented.has(j))return;
      const radius=radii[a.elem]+radii[b.elem]+.3;
      if(d2>.36&&d2<=radius*radius)connect(i,j);
    }
    for(const r of residues.values()){
      const ids=r.indices;
      if(r.kind==='water'){
        const oxygen=ids.find(i=>atoms[i].elem==='O');
        if(oxygen!==undefined)for(const i of ids)if(hydrogen(atoms[i].elem))offer(i,oxygen);
        continue;
      }
      if(ids.length===1)continue;
      const names=new Map(ids.map(i=>[atoms[i].name,i]));
      if(names.has('SG'))sulfurs++;
      let pairs=records.templates?.get(r.name);
      if(!pairs&&r.kind==='protein')pairs=templates.get(r.name)||
        (/^[CN][A-Z]{3}$/.test(r.name)?templates.get(r.name.slice(1)):null);
      if(pairs){
        const known=new Set();
        for(const [left,right] of pairs){
          const i=names.get(left),j=names.get(right);
          if(i!==undefined)known.add(i);
          if(j!==undefined)known.add(j);
          if(i===undefined||j===undefined)continue;
          const a=atoms[i],b=atoms[j];
          if(hydrogen(a.elem)||hydrogen(b.elem))offer(hydrogen(a.elem)?i:j,hydrogen(a.elem)?j:i,1);
          else{
            const d2=distance(a,b);
            // Dictionary bonds tolerate distorted coordinates in older
            // structures (e.g. 4HHB). Never use this cutoff to infer bonds.
            if(d2>.25**2&&d2<=3.1**2)connect(i,j);
          }
        }
        // Nonstandard atom names or protonation states can add atoms not
        // present in the dictionary. Never infer extra known–known edges.
        if(known.size===ids.length)continue;
        if(ids.length<=128){
          for(const i of ids)if(!known.has(i))for(const j of ids){
            if(j===i||(!known.has(j)&&j<i))continue;
            guess(i,j,distance(atoms[i],atoms[j]));
          }
          continue;
        }
      }
      if(ids.length<=128){
        for(let k=0;k<ids.length;k++)for(let m=k+1;m<ids.length;m++)
          guess(ids[k],ids[m],distance(atoms[ids[k]],atoms[ids[m]]));
      }else{
        grid??=spatial.grid(frame,3.2,null,periodic?frame.pbc:[]);
        for(const i of ids)grid.visit(i,(j,d2)=>{if(i<j&&at[j]===r)guess(i,j,d2);});
      }
    }
    for(const [h,{j}] of partners)if(!atoms[h].bonds.length)connect(h,j);
    for(const chain of chains.values()){
      for(let k=1;k<chain.length;k++){
        const prev=chain[k-1],next=chain[k];
        const nucleic=prev.kind==='nucleic';
        if(nucleic!==(next.kind==='nucleic'))continue;
        const i=prev.indices.find(j=>nucleic?/^O3['*]$/.test(atoms[j].name):atoms[j].name==='C');
        const j=next.indices.find(j=>atoms[j].name===(nucleic?'P':'N'));
        if(i===undefined||j===undefined||atoms[i].part!==atoms[j].part)continue;
        const d2=distance(atoms[i],atoms[j]);
        if(d2>.36&&d2<=(nucleic?2.1:1.9)**2)connect(i,j);
        // Consecutive entries need not be contiguous in the sequence.
        // Two folded ends can be close even when the peptide/RNA link is absent.
        if(d2>2.5**2&&!atoms[i].bonds.includes(j))
          for(const id of next.indices)atoms[id].gapBefore=true;
      }
    }
    if(sulfurs>1){
      const eligible=a=>a.name==='SG'&&a.elem==='S'&&a.kind==='protein';
      const sulfurGrid=spatial.grid(frame,2.3,eligible,periodic?frame.pbc:[]);
      for(const [i,a] of atoms.entries())if(eligible(a))
        sulfurGrid.visit(i,(j,d2)=>{if(i<j&&d2>1.7**2)connect(i,j);});
    }
    // A cropped residue or ligand has no chain UI, but it must retain its
    // connectivity. Leave generic crystal/point-cloud rendering untouched.
    frame.bonded=!!(frame.protein||explicit.length||records.links?.length||records.templates?.size||
      atoms.some((a,i)=>a.kind==='water'||a.kind==='protein'||a.kind==='nucleic'||templates.has(a.residue)||
        (a.kind==='ligand'&&at[i]?.indices.length>1)));
  }
  const api={assign,element,hydrogen};
  if(node)module.exports=api;else root.StructureProteinBonds=api;
})(typeof window!=='undefined'?window:globalThis);
