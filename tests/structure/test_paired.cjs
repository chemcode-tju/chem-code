const assert=require('node:assert/strict');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser.js');
global.StructureTrajectory=require('../../src/chemistry_agent/web/structure/trajectory-store.js');
global.StructureLammps=require('../../src/chemistry_agent/web/structure/lammps-metadata.js');
global.StructureMD=require('../../src/chemistry_agent/web/structure/md-stream.js');
global.StructurePaired=require('../../src/chemistry_agent/web/structure/paired.js');
const {open}=require('../../src/chemistry_agent/web/structure/import.js');

function trrFrame(step,width,{coords=true,n=1}={}){
  const data=Buffer.alloc(76+2*width+(9+(coords?3*n:0))*width);
  [1993,13,12].forEach((v,i)=>data.writeInt32BE(v,4*i));data.write('GMX_trn_file',12);
  data.writeInt32BE(9*width,32);data.writeInt32BE(coords?3*n*width:0,52);
  data.writeInt32BE(n,64);data.writeInt32BE(step,68);
  data[width===8?'writeDoubleBE':'writeFloatBE'](.25*step,76);
  const values=[2,0,0,.1,3,0,0,0,4,...Array.from({length:coords?3*n:0},(_,i)=>i+step)];
  values.forEach((v,i)=>data[width===8?'writeDoubleBE':'writeFloatBE'](v,76+(2+i)*width));
  return data;
}

(async()=>{
  const xyz=new File(['1\n i = 28, time = 0\nC 1 2 3\n1\n i = 30, time = 1\nC 4 5 6\n'],'pos.xyz');
  const row=(step,len)=>step+' 0 '+[len,0,0,0,3,0,0,.2,4].join(' ')+' 12\n';
  const cell=s=>new File([s],'sim.cell');
  const r=await open([cell(row(30,5)+row(29,8)+row(28,2)),xyz]);
  await r.store.scan(()=>{});
  assert.deepEqual((await r.store.get(0)).frame.cell,[[2,0,0],[0,3,0],[0,.2,4]]);
  assert.equal((await r.store.get(1)).frame.cell[0][0],5);
  const xyzMany=new File([xyz,'1\n i = 31, time = 2\nC 7 8 9\n'],'pos.xyz');
  const paired=await open([xyzMany,cell(row(30,5)+row(31,6)+row(28,2))]);
  await paired.store.scan(()=>{});
  const readPair=paired.store.seriesReader(2,1);
  assert.equal((await readPair(1)).frame.cell[0][0],5);
  assert.equal((await readPair(2)).frame.cell[0][0],6);
  await assert.rejects(open([xyz,cell(row(29,2))]),/CELL.*28/);
  await assert.rejects(open([xyz,cell(row(28,2)+row(28,3))]),/重复/);

  const topology=new File(['carbon\n1\n    2MOL     C1    1   0.100   0.200   0.300\n   2.0   3.0   4.0\n'],'mol.gro');
  const top=new File(['[ moleculetype ]\nMOL 3\n[ atoms ]\n1 CT 2 MOL C1 1 0.25 12.011\n[ molecules ]\nMOL 1\n'],'mol.top');
  const trr=(...parts)=>new File(parts,'sim.trr');
  for(const width of [4,8]){
    const original=trrFrame(1,width);
    original.writeInt32BE(3*width,56);original.writeInt32BE(3*width,60);
    const payload=Buffer.alloc(6*width);
    [1.25,.5,-.5,12,13,14].forEach((v,i)=>payload[width===4?'writeFloatBE':'writeDoubleBE'](v,i*width));
    const data=await open([topology,top,trr(original,payload)]);
    const model=(await data.store.get(0)).frame;
    assert.deepEqual([...model.fields.get('velocity').data],[1.25,.5,-.5]);
    assert.deepEqual([...model.fields.get('forces').data],[12,13,14]);
    assert.equal(model.info.forces_unit,'kJ/(mol nm)');
  }
  const b=await open([topology,top,trr(trrFrame(5,4),trrFrame(6,8,{coords:false}),trrFrame(7,8))]);
  await b.store.scan(()=>{});
  assert.equal(b.store.count,2);
  assert.equal(await b.store.findSimulationStep(7),1);
  assert.deepEqual(b.store.source.simulationSteps,[5,7]);
  const frame=(await b.store.get(1)).frame;
  assert.equal(Number((await b.store.get(0)).frame.info.time),1.25);
  assert.equal(Number(frame.info.time),1.75);
  assert.equal(frame.info.time_unit,'ps');
  assert.equal(frame.atoms[0].elem,'C');assert.equal(frame.atoms[0].x,70);
  assert.equal(frame.atoms[0].type,'CT');assert.equal(frame.atoms[0].mass,12.011);
  assert.equal(frame.atoms[0].residue,'MOL');assert.equal(frame.atoms[0].charge,.25);
  assert.deepEqual(frame.cell,[[20,0,0],[1,30,0],[0,0,40]]);
  assert.deepEqual(frame.pbc,[true,true,true]);
  await assert.rejects(open([topology,top,trr(trrFrame(1,4,{n:2}))]),/atom count mismatch/);
  await assert.rejects(open([topology,top,trr(trrFrame(1,4).subarray(0,-3))]),/Truncated/);
  for(const tail of [trrFrame(2,8).subarray(0,30),trrFrame(2,8).subarray(0,-3)]) {
    const growing=trr(trrFrame(1,4),tail);growing.frozen=true;
    const opened=await open([topology,top,growing]);await opened.store.scan(()=>{});
    assert.equal(opened.store.count,1);assert.equal(opened.store.complete,true);
    assert.equal(opened.store.source.incompleteTail,true);
    assert.equal((await opened.store.get(0)).frame.atoms[0].x,10);
  }
  const gro=new File(['water\n1\n    1SOL     OW    1   0.100   0.200   0.300\n   2.0   3.0   4.0\n'],'conf.gro');
  const trrGro=await open([gro,trr(trrFrame(3,4))]);
  const groFrame=(await trrGro.store.get(0)).frame;
  assert.equal(groFrame.atoms[0].elem,'O');
  assert.equal(groFrame.atoms[0].residue,'SOL');
  assert.equal(groFrame.atoms[0].x,30);
  assert.deepEqual(groFrame.pbc,[true,true,true]);
  assert.equal(groFrame.info.source_format,'GROMACS TRR + GRO');
  console.log('Paired imports: step alignment, missing/duplicate CELL rows, mixed TRR precision, frame skipping, PBC and invalid data passed.');
})().catch(e=>{console.error(e);process.exitCode=1});
