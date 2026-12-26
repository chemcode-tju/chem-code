'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser.js');
global.StructureTrajectory=require('../../src/chemistry_agent/web/structure/trajectory-store.js');
global.StructureLammps=require('../../src/chemistry_agent/web/structure/lammps-metadata.js');
global.StructureMD=require('../../src/chemistry_agent/web/structure/md-stream.js');
global.StructurePaired=require('../../src/chemistry_agent/web/structure/paired.js');
const {open}=require('../../src/chemistry_agent/web/structure/import.js');
const gro=new File(['sample\n1\n    1MOL     C1    1   0.100   0.200   0.300\n   2.0   3.0   4.0\n'],'conf.gro');
const top=(name='molecule.itp',count='1')=>new File(['#include "'+name+'"\n[ molecules ]\nMOL '+count+'\n'],'test.top');
const itp=(atom='C1')=>new File(['[ atomtypes ]\nCT 6 12.011 0 A 0.3 0.1\n[ moleculetype ]\nMOL 3\n[ atoms ]\n1 CT 1 MOL '+atom+' 1 0.3\n'],'molecule.itp');

test('explicit TOP metadata binds only to matching names, count and atom order',async()=>{
  const imported=await open([gro,top(),itp()]);
  const {frame}=await imported.store.get(0);
  const atom=frame.atoms[0];
  assert.equal(atom.elem,'C');assert.equal(atom.type,'CT');assert.equal(atom.mass,12.011);
  assert.equal(atom.charge,.3);assert.equal(atom.residue,'MOL');
  await assert.rejects(open([gro,top(),itp('C2')]),/order/);
  await assert.rejects(open([gro,top('molecule.itp','2'),itp()]),/atom count mismatch/);
  await assert.rejects(open([gro,top('molecule.itp','1000001'),itp()]),/数量无效/);
});

test('TOP include lookup is limited to unambiguous selected files',async()=>{
  await assert.rejects(open([gro,top(),itp(),itp()]),/同名/);
  await assert.rejects(open([gro,top()]),/同时选择/);
  await assert.rejects(open([gro,top('../molecule.itp'),itp()]),/预处理/);
  await assert.rejects(open([gro,new File(['#ifdef FLAG'],'conditional.top')]),/预处理/);
  await assert.rejects(open([gro,top(),new File(['#include "molecule.itp"'],'molecule.itp')]),/重复/);
});

test('repeated TOP molecule templates do not overwrite GRO residue identifiers or merge molecules',async()=>{
  const atoms='   17MOL     C1    1   0.100   0.200   0.300\n   18MOL     C1    2   0.400   0.500   0.600\n';
  const file=new File(['sample t= 1.25\n2\n'+atoms+'2 2 2\n'],'test.gro');
  const {store}=await open([file,top('molecule.itp','2'),itp()]);
  const {frame}=await store.get(0);
  assert.deepEqual(frame.atoms.map(atom=>atom.resid),['17','18']);
  assert.deepEqual(frame.atoms.map(atom=>atom.molecule),['1','2']);
  assert.equal(frame.info.time_unit,'ps');
  assert.equal(Number(frame.info.time),1.25);
  assert.equal(frame.info.source_format,'GROMACS GRO + TOP');
  assert.deepEqual(frame.atoms.map(atom=>atom.charge),[.3,.3]);
});

test('a GRO box of all zeroes carries no lattice or periodic image convention',async()=>{
  const file=new File(['isolated\n1\n    5MOL     C1    1   0.100   0.200   0.300\n0 0 0\n'],'isolated.gro');
  const {store}=await open(file),{frame}=await store.get(0);
  assert.equal(frame.cell,null);
  assert.deepEqual(frame.pbc,[false,false,false]);
});

test('a partial GRO velocity triplet is not silently discarded',async()=>{
  const file=new File(['incomplete velocity\n1\n    5MOL     C1    1   0.100   0.200   0.300  1.2345  2.3456\n2 2 2\n'],'incomplete.gro');
  await assert.rejects(open(file),/速度|不完整/);
});

test('closing a conversion cancels its in-flight request and prevents stale uploads',async t=>{
  const controller=new AbortController(),file=new File(['data_crystal'],'crystal.cif');
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push(url);
    controller.abort();
    assert.equal(options.signal?.aborted,true);
    options.signal.throwIfAborted();
  });
  await assert.rejects(open(file,{signal:controller.signal}),{name:'AbortError'});
  await assert.rejects(open(file,{signal:controller.signal}),{name:'AbortError'});
  assert.equal(calls.length,1);
});

test('excessive POSCAR counts fail before allocating element arrays or skipping rows',async()=>{
  const text='bad count\n1\n1 0 0\n0 1 0\n0 0 1\nH C\n999999 2\nDirect\n';
  assert.throws(()=>new StructureParser.StructureDocument('POSCAR',text),/原子数/);
  await assert.rejects(open(new File([text],'POSCAR')),/元素计数/);
});

test('prefetching raw malformed text cannot invalidate the LRU byte budget',()=>{
  const store=new StructureTrajectory.FrameStore('preview.extxyz',{count:2,complete:true});
  store.put(0,'incomplete header',false);
  store.put(1,'1\n\nH 0 0 0\n');
  assert(Number.isFinite(store.bytes)&&store.bytes>0);
  store.dispose();assert.equal(store.bytes,0);
});
