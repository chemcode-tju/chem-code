'use strict';
const assert=require('node:assert/strict');
global.window=global;global.self=global;global.document={};
global.$3Dmol=require('../../src/chemistry_agent/web/structure/vendor/3Dmol-min.js');
for(const [name,file] of Object.entries({Trajectory:'trajectory-store',Protein:'protein',Appearance:'appearance',
  Geometry:'geometry',Context:'context',Selection:'selection',Topology:'topology'}))
  global['Structure'+name]=require('../../src/chemistry_agent/web/structure/'+file+'.js');
const bonds=require('../../src/chemistry_agent/web/structure/protein-bonds.js');
const scene=require('../../src/chemistry_agent/web/structure/scene.js');

async function read(text,ext='pdb'){
  const {store}=await StructureProtein.open(new File([text],'sample.'+ext),ext);
  const {frame}=await store.get(0);
  assert.equal(store.source.original,text);
  store.dispose();
  return frame;
}
function draw(frame,style,extra={},selected=[],local=null,display=null){
  const options=scene.settings(frame,{style,palette:'jmol',scale:1,local,display,
    protein:{chain:null,ligands:true,water:true,hydrogens:true,color:'element',...extra}});
  const rules=frame.atoms.map((a,i)=>options.display.resolve(a,i,options));
  return {...StructureProtein.prepare(frame,options,rules,selected),rules};
}
function symmetric(atoms){
  const byIndex=new Map(atoms.map(a=>[a.index,a]));
  for(const a of atoms){
    assert.equal(new Set(a.bonds).size,a.bonds.length);
    assert.equal(a.bonds.length,a.bondOrder.length);
    if(a.virtual)assert.deepEqual(a.bonds,[]);
    if(bonds.hydrogen(a.elem))assert(a.bonds.length<=1,a.name);
    for(const [k,i] of a.bonds.entries()){
      const b=byIndex.get(i);
      assert(b&&b.index!==a.index);
      assert.equal(b.bondOrder[b.bonds.indexOf(a.index)],a.bondOrder[k]);
      assert(!bonds.hydrogen(a.elem)||!bonds.hydrogen(b.elem));
    }
  }
}

// A compact guanidinium group with the digit-leading names seen in AdK.
// The last column is deliberately missing. The two hydrogen pairs are close
// to each other but belong to different nitrogens.
const arg=[
  'ATOM      1  CA  MET A   1      53.065  44.211  30.754  1.00  0.00',
  'ATOM      2  CA  ARG A   2      55.321  44.106  33.814  1.00  0.00',
  'ATOM     33  NE  ARG A   2      55.172  44.680  37.192  1.00  0.00',
  'ATOM     34  HE  ARG A   2      54.239  44.424  36.902  1.00  0.00',
  'ATOM     35  CZ  ARG A   2      55.470  44.499  38.486  1.00  0.00',
  'ATOM     36  NH1 ARG A   2      56.748  44.463  38.885  1.00  0.00',
  'ATOM     37 1HH1 ARG A   2      57.484  44.345  38.203  1.00  0.00',
  'ATOM     38 2HH1 ARG A   2      57.010  44.258  39.839  1.00  0.00',
  'ATOM     39  NH2 ARG A   2      54.515  44.529  39.426  1.00  0.00',
  'ATOM     40 1HH2 ARG A   2      53.623  44.973  39.263  1.00  0.00',
  'ATOM     41 2HH2 ARG A   2      54.702  44.174  40.353  1.00  0.00',
  'HETATM   42  OW  SOL A   3      51.500  44.424  36.902  1.00  0.00',
  'HETATM   43  HW1 SOL A   3      50.532  44.424  36.902  1.00  0.00',
  'HETATM   44  HW2 SOL A   3      51.740  45.375  36.902  1.00  0.00',
  'HETATM   45  MW  SOL A   3      51.420  44.533  36.902  1.00  0.00',
  'HETATM   46  CA   CA A   4      50.000  43.000  36.902  1.00  0.00',
  'CONECT   37   38   36', // ignore a contradictory explicit H–H
  'END'
].join('\n');
const loop=(type,keys,lines)=>'loop_\n'+keys.split(' ').map(k=>'_'+type+'.'+k).join('\n')+'\n'+lines.join('\n')+'\n#\n';
const cif='data_demo\n'+loop('atom_site',
  'group_PDB id type_symbol label_atom_id label_comp_id label_asym_id label_seq_id auth_asym_id auth_seq_id pdbx_PDB_ins_code Cartn_x Cartn_y Cartn_z',[
    'ATOM 1 C CA GLY AA 1 A 10 ? 0 0 0',
    'ATOM 2 C CA ARG AA 2 A 10 A 3.8 0 0',
    'ATOM 3 N NH1 ARG AA 2 A 10 A 7 0 0',
    'ATOM 4 ? 1HH1 ARG AA 2 A 10 A 8 0 0',
    'ATOM 5 . 2HH1 ARG AA 2 A 10 A 7 1 0',
    'HETATM 6 Zn ZN ZN BB . A 300 ? 7 0 2.1',
    'HETATM 7 O O HOH CC . A 301 ? 7 0 4.2',
    'HETATM 8 D D1 HOH CC . A 301 ? 7 0 5.2'
  ]);
const records=loop('struct_conn','conn_type_id ptnr1_auth_asym_id ptnr1_auth_comp_id ptnr1_auth_seq_id pdbx_ptnr1_PDB_ins_code ptnr1_label_atom_id ptnr1_symmetry ptnr2_auth_asym_id ptnr2_auth_comp_id ptnr2_auth_seq_id pdbx_ptnr2_PDB_ins_code ptnr2_label_atom_id ptnr2_symmetry',[
  'metalc A ARG 10 A NH1 1_555 A ZN 300 ? ZN 1_555',
  'metalc A ZN 300 ? ZN 1_555 A HOH 301 ? O 1_655',
  'hydrog A ARG 10 A NH1 1_555 A HOH 301 ? O 1_555'
])+loop('struct_sheet_range','beg_auth_asym_id beg_auth_seq_id pdbx_beg_PDB_ins_code end_auth_asym_id end_auth_seq_id pdbx_end_PDB_ins_code',[
  'A 10 ? A 10 A'
])+loop('chem_comp_bond','comp_id atom_id_1 atom_id_2',['ARG NH1 1HH1','ARG NH1 2HH1']);

(async()=>{
  for(const [name,residue,expected] of [['CA','ARG','C'],['CD','ARG','C'],['HG','LYS','H'],
    ['1HG2','THR','H'],['2HH1','ARG','H'],['1HD2','LEU','H'],['SE','MSE','Se'],['HG','HG','Hg']])
    assert.equal(bonds.element(name,residue,'',false),expected);
  assert.equal(bonds.element('HG','LIG','HG',true),'Hg');
  assert.equal(bonds.element('CA','LIG','CA2+',true),'Ca');
  const frame=await read(arg),{atoms}=frame;
  assert.equal(frame.bonded,true);
  assert.equal(atoms[0].elem,'C');assert.equal(atoms[15].elem,'Ca');
  assert.deepEqual(atoms.filter(a=>a.kind==='protein'&&a.elem==='H').map(a=>[a.name,atoms[a.bonds[0]]?.name]),
    [['HE','NE'],['1HH1','NH1'],['2HH1','NH1'],['1HH2','NH2'],['2HH2','NH2']]);
  assert.equal(atoms[14].virtual,true);assert.deepEqual(atoms[11].bonds,[12,13]);
  symmetric(atoms);
  const original=JSON.stringify(atoms);
  assert.deepEqual(StructureContext.expand(frame,[11],'molecule').sort((a,b)=>a-b),[11,12,13]);
  assert.deepEqual(StructureContext.expand(frame,[15],'molecule'),[15]);
  for(const mode of ['cartoon','trace','ribbon','ballstick','stick','sphere']){
    for(const show of [true,false]){
      const view=draw(frame,mode,{sidechains:true,hydrogens:show});
      assert.equal(view.atoms.filter(a=>a.elem==='H').length,show?7:0);
      assert(!view.indices.includes(14));
      symmetric(view.atoms);
      if(mode==='stick'&&!show)assert(view.atoms.find(a=>a.name==='OW').style.sphere);
      const detail=draw(frame,mode,{water:false,ligands:false,hydrogens:false},[6,11,15]);
      assert(!detail.atoms.some(a=>a.kind==='water'||a.kind==='ligand'||a.elem==='H'));
    }
  }
  const hidden=new StructureSelection.DisplayState();
  hidden.apply(frame,[5,11],{visible:false});
  const local={members:new Set(atoms.keys()),centers:new Set([5]),only:true};
  const subset=draw(frame,'cartoon',{},[5],local,hidden);
  assert(!subset.indices.some(i=>[5,11,14].includes(i)));
  symmetric(subset.atoms);
  const orphan=draw(frame,'stick',{},[],null,hidden).atoms.find(a=>a.name==='1HH1');
  assert(orphan.style.sphere);assert(!orphan.bonds.length);
  assert.equal(JSON.stringify(atoms),original);

  for(const text of [cif+records,cif.replace('loop_',records+'loop_')]){
    const f=await read(text,'cif');
    symmetric(f.atoms);
    assert.deepEqual(f.atoms[3].bonds,[2]);assert.deepEqual(f.atoms[4].bonds,[2]);
    assert.equal(f.atoms[3].elem,'H');assert.equal(f.atoms[4].elem,'H');
    assert.equal(f.atoms[1].resid,'10A');assert.equal(f.atoms[1].ss,'s');
    assert.equal(f.atoms[0].ssbegin,true);assert.equal(f.atoms[1].ssend,true);
    assert.deepEqual(f.atoms[5].bonds,[2]);assert.deepEqual(f.atoms[6].bonds,[7]);
    assert(!draw(f,'stick',{hydrogens:false}).indices.includes(7));
    assert.equal(draw(f,'stick').atoms[7].style.stick.color,$3Dmol.elementColors.Jmol.H);
    const trace=draw(f,'trace');
    assert.notEqual(trace.atoms[0].resi,trace.atoms[1].resi);
    assert.equal(f.atoms[1].resi,10);
  }

  // Never create a shortcut between two explicit O atoms around C.
  const heme=await read([
    'HETATM 4400  CGA HEM A 142      21.309  22.355  16.897  1.00 44.82           C',
    'HETATM 4401  O1A HEM A 142      20.230  21.524  16.437  1.00 39.10           O',
    'HETATM 4402  O2A HEM A 142      19.899  22.984  16.799  1.00 54.71           O',
    'CONECT 4400 4401 4402','END'
  ].join('\n'));
  assert.deepEqual(heme.atoms.map(a=>a.bonds),[[1,2],[0],[0]]);
  const {StructureViews}=require('../../src/chemistry_agent/web/structure/viewport.js');
  const small=StructureViews.prototype.prepareModel.call({},heme,{scale:1},
    heme.atoms.map(()=>({visible:true,style:'stick',palette:'jmol'})));
  assert.deepEqual(small.atoms.map(a=>a.bonds),[[1,2],[0],[0]]);
  // Changes in visible extent can clip the ends of a protein. A user-
  // positioned camera, a focused site and playback must not be reset.
  const empty=()=>{},pose=[1,2,3,4,0,0,0,1];
  const viewer={getView:()=>pose.slice(),setView:empty,render:empty,removeAllModels:empty,
    removeAllShapes:empty,removeAllLabels:empty,addModel:()=>({addAtoms:empty,setClickable:empty})};
  const pane={ready:true,viewer,fittedView:pose.slice(),element:{hidden:false},wrapped:false,fitBounds:{fullScene:true}};
  let fits=0;
  const views=Object.assign(Object.create(StructureViews.prototype),{panes:[pane],fit:()=>fits++,
    setLighting:empty,prepareSelection:empty,drawSelection:empty});
  const paint=style=>views.render(frame,scene.settings(frame,{style,scale:1,palette:'jmol',
    protein:{chain:null,color:'element',hydrogens:true,ligands:true}}),[],false);
  paint('cartoon');paint('sphere');assert.equal(fits,1);
  paint('sphere');assert.equal(fits,1);
  pose[0]+=1;paint('stick');assert.equal(fits,1);
  pose[0]-=1;pane.fitBounds={};paint('ballstick');assert.equal(fits,1);
  const pair=arg.split('\n').slice(0,2);
  const separate=await read([...pair,'TER',...pair.map(line=>line.replace('ATOM      ','ATOM     1')),'END'].join('\n'));
  const split=draw(separate,'trace');
  assert.equal(split.atoms.length,4);
  assert.notEqual(split.atoms[1].chain,split.atoms[2].chain);
  assert.deepEqual(StructureContext.expand(separate,[1],'chain'),[0,1]);
  assert.deepEqual(StructureContext.expand(separate,[2],'residue'),[2]);
  assert.equal(new Set(separate.atoms.map(a=>a.id)).size,4);
  assert(separate.atoms.every(a=>a.chain==='A'));

  // Wrapped MD residues keep real bonds, but no rod or trace crosses the box.
  const cell=[[20,0,0],[0,20,0],[0,0,20]],pbc=[true,true,true];
  const point=(name,elem,x,residue,resid)=>({x,y:0,z:0,name,elem,residue,resid});
  const wrapped=StructureTopology.infer({cell,pbc,atoms:[
    point('CA','C',16,'ALA','1'),point('C','C',17.4,'ALA','1'),
    point('N','N',18.7,'GLY','2'),point('CA','C',.1,'GLY','2'),
    point('OW','O',.1,'SOL','3'),point('HW1','H',19.12,'SOL','3')
  ]});
  assert.deepEqual(wrapped.atoms[4].bonds,[5]);
  assert.equal(draw(wrapped,'stick').atoms[4].bonds.length,0);
  const parts=draw(wrapped,'trace').atoms;
  assert.notEqual(parts[0].chain,parts[1].chain);
  assert(parts.slice(0,2).every(a=>a.style.sphere));
  const whole=StructureContext.whole(wrapped);
  const joined=draw(whole,'trace').atoms;
  assert.equal(joined[0].chain,joined[1].chain);
  assert.deepEqual(draw(whole,'stick').atoms[4].bonds,[5]);
  assert(Math.abs(whole.atoms[5].x+.88)<1e-6);
  const site=StructureContext.environment(wrapped,{source:wrapped,seeds:[4],radius:2});
  assert(Math.abs(StructureContext.localFrame(wrapped,site).atoms[5].x+.88)<1e-6);
  assert.equal(wrapped.atoms[5].x,19.12);
  // An H attached to C is not a donor just because another N is close.
  const hb={bonded:true,protein:{md:true},cell,pbc,atoms:[
    {elem:'N',x:0,y:0,z:0,bonds:[]},{elem:'H',x:1,y:0,z:0,bonds:[3]},
    {elem:'O',x:2.8,y:0,z:0,bonds:[]},{elem:'C',x:1,y:1,z:0,bonds:[1]}
  ]};
  assert.equal(StructureGeometry.hydrogenBonds(hb).length,0);
  hb.atoms[0].bonds=[1];hb.atoms[1].bonds=[0];hb.atoms[3].bonds=[];
  const rules=hb.atoms.map(a=>({visible:a.elem!=='H'}));
  assert.equal(StructureGeometry.visibleBonds(hb,rules).count,1);
  hb.atoms[2].x+=20;
  const outside=StructureGeometry.visibleBonds(hb,rules);
  assert.equal(outside.candidates,1);assert.equal(outside.lines.length,0);
  console.log('Protein bonds, isotopes, polar donors, explicit records, missing fields, display modes and chain breaks passed.');
})().catch(err=>{console.error(err);process.exitCode=1;});
