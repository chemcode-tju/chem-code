'use strict';
const assert=require('node:assert/strict');
global.window=global;global.self=global;global.document={};
global.$3Dmol=require('../../src/chemistry_agent/web/structure/vendor/3Dmol-min.js');
for(const [name,file] of Object.entries({Parser:'parser',Trajectory:'trajectory-store',Lammps:'lammps-metadata',
  MD:'md-stream',XtcDecoder:'vendor/xtc-decoder',Xtc:'xtc',Paired:'paired',Protein:'protein',
  Selection:'selection',Context:'context',Topology:'topology',Geometry:'geometry',Appearance:'appearance'})){
  global['Structure'+name]=require('../../src/chemistry_agent/web/structure/'+file+'.js');
}
const {open}=require('../../src/chemistry_agent/web/structure/import.js');
const ctx=StructureContext;
const near=(x,y)=>assert.ok(Math.abs(x-y)<1e-7,x+' != '+y);
const cell=[[12,0,0],[0,12,0],[0,0,12]],pbc=[true,true,true];
const atom=(x,id,props={})=>({x,y:0,z:0,id,elem:'C',...props});
const ca=(x,id,resid)=>atom(x,id,{chain:'A',residue:'ALA',resid,kind:'protein',name:'CA'});
const water=(x,id,resid)=>atom(x,id,{chain:'A',residue:'HOH',resid,kind:'water',elem:'O',name:'OW'});
const site={cell,pbc,protein:{md:true},atoms:[
  atom(.1,1,{elem:'Zn',name:'ZN',residue:'ZN',resid:'95',kind:'ligand'}),
  ca(1.9,2,'10'),atom(4.1,3,{chain:'A',residue:'ALA',resid:'10',kind:'protein',name:'CB'}),ca(5.1,4,'11'),
  water(11.6,5,'99'),atom(11.5,6,{chain:'A',residue:'HOH',resid:'99',kind:'water',elem:'X',name:'MW',virtual:true}),
  water(6,7,'100')
]};
const settings={source:site,seeds:[0],radius:2};
const original=JSON.stringify(site);
let env=ctx.environment(site,settings);
assert.deepEqual([...env.members].sort(),[0,1,2,4]); // CB outside radius, full residue included.
assert.equal(env.waterCount,1);assert.equal(env.residueCount,1);
assert.deepEqual(env.contacts.map(c=>c.index),[4,1]);
near(env.contacts[0].distance,.5);near(env.contacts[1].distance,1.8);
near(ctx.localFrame(site,env).atoms[4].x,-.4);
assert.equal(ctx.environment(site,{...settings,water:false}).waterCount,0);
assert.deepEqual(ctx.expand(site,[1,2],'residue'),[1,2]);
assert.deepEqual(ctx.expand(site,[2],'chain'),[1,2,3]);
assert.deepEqual(ctx.expand(site,[4],'residue'),[4]);
assert.deepEqual(ctx.toggle(site,[1],[2],'residue'),[1,2]);
assert.deepEqual(ctx.toggle(site,[1,2],[2],'residue'),[]);
assert.deepEqual(ctx.expand({atoms:[atom(0,1,{molecule:'A'}),atom(7,2,{molecule:'A'}),atom(1,3)]},[0],'molecule'),[0,1]);
assert.deepEqual(ctx.expand({atoms:[atom(0,1),atom(1.5,2),atom(1.6,3,{elem:'Cu'})]},[0],'molecule'),[0,1]);
assert.deepEqual(ctx.expand({atoms:[atom(0,1,{elem:'Cu'}),atom(2.55,2,{elem:'Cu'})]},[0],'molecule'),[0]);
const next={...site,atoms:site.atoms.map(a=>({...a})).reverse()};
next.atoms[0].x=1;next.atoms[2].x=9.1;
env=ctx.environment(next,settings);
assert.deepEqual([...env.centers],[6]);assert.deepEqual([...env.members].sort(),[0,4,5,6]);
const fixed=ctx.environment(next,{...settings,fixed:true});
assert.deepEqual([...fixed.members].sort(),[2,4,5,6]);
assert.ok(fixed.contacts.every(c=>c.distance===null));
near(ctx.localFrame(next,fixed).atoms[2].x,-2.9);
assert.equal(ctx.environment({...next,atoms:next.atoms.slice(0,6)},settings),null);
assert.equal(ctx.environment({...site,protein:{}},settings).waterCount,0); // crystallographic copy is not used
assert.equal(JSON.stringify(site),original);
assert.throws(()=>ctx.environment(site,{...settings,radius:0}),/截断/);

const hb={atoms:[atom(0,1,{elem:'O'}),atom(.98,2,{elem:'H'}),atom(2.8,3,{elem:'O'})]};
const rules=[true,false,true].map(visible=>({visible}));
const result=StructureGeometry.visibleBonds(hb,rules);
assert.equal(result.hasH,true);assert.equal(result.candidates,1);assert.equal(result.lines.length,1);
assert.deepEqual(result.lines[0].start,[0,0,0]);assert.deepEqual(result.lines[0].end,[2.8,0,0]);
assert.equal(StructureGeometry.visibleBonds(hb,rules,{members:new Set()}).count,0);
assert.equal(StructureGeometry.visibleBonds({atoms:[hb.atoms[0],hb.atoms[2]]},rules).hasH,false);

const gro={cell,pbc,info:{source_format:'GROMACS GRO'},atoms:[
  ca(1,1,'1'),ca(4.8,2,'2'),ca(8.6,3,'1'),water(10,4,'3')
]};
const source={};
const g=StructureTopology.decorate(gro,source);
assert.ok(g.protein.unknownChains&&g.protein.hasWater);
assert.deepEqual([...g.protein.chains.keys()],['?1','?2']);
assert.deepEqual(ctx.expand(g,[0],'chain'),[0,1]);
assert.equal(g.atoms[0].chain,'');
const calcium={atoms:[{name:'CA',elem:'Ca',resid:'1',residue:'CA'},{name:'CA',elem:'Ca',resid:'2',residue:'CA'}]};
assert.equal(StructureTopology.infer(calcium).protein,undefined);

const pdb=[
  'ATOM      1  N   GLY A   1       0.000   0.000   0.000  1.00 10.00           N  ',
  'ATOM      2  CA  GLY A   1       1.450   0.000   0.000  1.00 10.00           C  ',
  'ATOM      3  N   ALA A   3A      4.100   0.000   0.000  1.00 10.00           N  ',
  'ATOM      4  CA  ALA A   3A      5.250   0.000   0.000  1.00 10.00           C  ',
  'HETATM    5 ZN    ZN A 100       5.500   3.000   0.000  1.00  5.00          ZN  ',
  'HETATM    6  O   HOH A 101       6.500   3.000   0.000  1.00  5.00           O  '
].join('\n');
const scheme='loop_\n'+'asym_id seq_id mon_id pdb_seq_num pdb_ins_code pdb_strand_id'.split(' ')
  .map(k=>'_pdbx_poly_seq_scheme.'+k).join('\n')+'\nA 1 GLY 1 . A\nA 2 HIS 2 . A\nA 3 ALA 3 A A\n#\n';
const cif='loop_\n'+'group_PDB id type_symbol label_atom_id label_alt_id label_comp_id label_asym_id label_seq_id pdbx_PDB_ins_code Cartn_x Cartn_y Cartn_z pdbx_PDB_model_num'
  .split(' ').map(k=>'_atom_site.'+k).join('\n')+'\nATOM 1 C CA . GLY A 1 ? 0 0 0 7\nATOM 2 C CA . ALA A 3 A 3.8 0 0 7\n#\n';
(async()=>{
  const header='SEQRES   1 A    3  GLY HIS ALA\nREMARK 465     HIS A     2\n';
  for(const f of [new File([header+pdb],'test.pdb'),new File(['data_case\n'+scheme+cif],'test.cif'),
    new File(['data_case\n'+cif+scheme],'test.mmcif')]){
    const {store}=await open(f);
    const {frame}=await store.get(0),rows=ctx.sequence(frame,'A');
    assert.deepEqual(rows.map(r=>r.resid),['1','2','3A']);
    assert.deepEqual(rows.map(r=>ctx.letter(r.name)),['G','H','A']);
    assert.deepEqual(rows.map(r=>!!r.indices.length),[true,false,true]);
    if(f.name.endsWith('cif'))assert.equal(frame.modelNumber,7);
  }
  for(const [seq,count] of [['GLY HIS ALA',3],['GLY GLY ALA',2]]){
    const file=new File(['SEQRES   1 A    3  '+seq+'\n'+pdb],'sample.pdb');
    const {frame}=await (await open(file)).store.get(0);
    assert.equal(ctx.sequence(frame,'A').length,count);
  }
  const fixture=require('./fixtures/xtc-reference.json').fixtures[0];
  const xtc=new File(fixture.frames.map(f=>Buffer.from(f.data,'base64')),'sample.xtc');
  const paired=await open([new File([header+pdb],'sample.pdb'),xtc]);
  assert.match(paired.note,/原子顺序/);
  const {store}=paired;
  while(!store.complete)await store.source.advance();
  assert.equal(store.count,3);
  for(let i=0;i<store.count;i++){
    const {frame}=await store.get(i);
    assert.ok(frame.protein.md);assert.equal(frame.atoms[3].chain,'A');
    assert.equal(frame.atoms[3].resid,'3A');assert.equal(frame.atoms[4].elem,'Zn');
    assert.equal(ctx.sequence(frame,'A').length,3);
  }
  const multi='MODEL        1\n'+pdb+'\nENDMDL\nMODEL        2\n'+pdb+'\nENDMDL\n';
  const trr=Buffer.alloc(84+(9+6*3)*4);
  [1993,13,12].forEach((n,i)=>trr.writeInt32BE(n,4*i));trr.write('GMX_trn_file',12);
  trr.writeInt32BE(36,32);trr.writeInt32BE(72,52);trr.writeInt32BE(6,64);trr.writeInt32BE(23,68);
  for(const i of [0,4,8])trr.writeFloatBE(3,84+i*4);
  trr.writeFloatBE(1.25,120);
  const trrData=await open([new File([trr],'sample.trr'),new File([header+pdb],'sample.pdb')]);
  const trrModel=(await trrData.store.get(0)).frame;
  assert.equal(trrModel.atoms[0].x,12.5);
  assert.equal(trrModel.atoms[3].chain,'A','TRR must retain the selected PDB chain');
  assert.equal(trrModel.atoms[3].resid,'3A');
  assert.equal(trrModel.protein.md,true);
  assert.deepEqual(ctx.sequence(trrModel,'A').map(r=>r.resid),['1','2','3A']);
  assert.equal((await store.get(0)).frame.info.source_format,'GROMACS XTC + PDB');
  await assert.rejects(open([xtc,new File([multi],'multi.pdb')]),/一个模型/);
  await assert.rejects(open([xtc,new File([pdb.split('\n').slice(0,5).join('\n')],'short.pdb')]),/不匹配|mismatch|atom count/i);
  console.log('Atom groups, hidden hydrogens, fixed and live neighborhoods, author numbering and XTC topology passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});
