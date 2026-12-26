/* Browser-only drops are private. */
'use strict';
const assert=require('node:assert/strict');
const {gzipSync}=require('node:zlib');
const {File}=require('node:buffer');
const {open,localName}=require('../../src/chemistry_agent/web/structure/import');
const GzipFile=global.StructureGzipFile=require('../../src/chemistry_agent/web/structure/gzip-file');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser');
global.StructureTrajectory=require('../../src/chemistry_agent/web/structure/trajectory-store');
global.StructureLammps=require('../../src/chemistry_agent/web/structure/lammps-metadata');
global.StructurePaired=require('../../src/chemistry_agent/web/structure/paired');
global.StructureMD=require('../../src/chemistry_agent/web/structure/md-stream');
const xyz=i=>'2\r\ni = '+i+', comment=水\r\nCu '+i+' 0 0\r\nH 1 2 3\r\n';
const dump=i=>'ITEM: TIMESTEP\n'+i+'\nITEM: NUMBER OF ATOMS\n2\nITEM: BOX BOUNDS pp pp ff\n0 10\n0 11\n0 12\nITEM: ATOMS id type q x y z\n1 1 0 '+i+' 2 3\n2 2 -1 0 0 1\n';
const sequence=f=>Array.from({length:120},(_,i)=>f(i)).join('');

async function main(){
  global.fetch=global.request=()=>{throw Error('No upload or RPC for a local drop');};
  assert.equal(localName('x.xyz.gz'),'x.xyz.gz');
  assert.equal(localName('x.extxyz.GZ'),'x.extxyz.GZ');
  assert.equal(localName('x.traj.gz'),null);
  const drop=new File([gzipSync(sequence(xyz))],'x.xyz.gz');
  const cell=new File([sequence(i=>i+' 0 '+(i+1)+' 0 0 0 4 0 0 0 5\n')],'x.cell');
  const data=new File(['LAMMPS data file\n2 atoms\n2 atom types\nMasses\n1 63.546 # Cu\n2 1.008 # H\nAtoms # atomic\n'],'x.data');
  const raw=gzipSync(sequence(dump));
  const cases=[
    [drop], [drop,cell], [new File([raw],'x.lammpstrj.gz'),data], [new File([raw],'x.dump.GZ'),data]
  ];
  for(const files of cases){
    const {store,name}=await open(files);
    assert.equal(name,files[0].name);
    assert.equal(store.count,1);
    await store.scan(()=>{});
    assert.ok(store.complete);
    assert.equal(store.count,120);
    for(const i of [119,59,0]){
      const {frame}=await store.get(i);
      assert.equal(frame.atoms[0].elem,'Cu');
      assert.equal(frame.atoms[0].x,i);
      if(files[1]===cell)assert.equal(frame.cell[0][0],i+1);
    }
    store.dispose();
  }
  await assert.rejects(open(new File([raw],'a.csv.gz')),/gzip/);
  await assert.rejects(open(new File(['plain text'],'a.xyz.gz')),/gzip/);
  await assert.rejects(open(drop,{format:'gromacs'}),/gzip/);
  const ending=Object.assign(new File([gzipSync(xyz(0)+'2\nunfinished\n')],'x.xyz.gz'),{frozen:true});
  const {store}=await open(ending);
  await store.scan(()=>{});
  assert.equal(store.count,1);assert.equal(store.source.incompleteTail,true);
  const damaged=gzipSync(xyz(0));damaged[damaged.length-8]^=1;
  await assert.rejects(open(Object.assign(new File([damaged],'damaged.xyz.gz'),{frozen:true})),/gzip/);
  const plain=Buffer.alloc(10*1024*1024);
  for(let i=0;i<plain.length;i++)plain[i]=(i*47+(i>>15))%251;
  const cursor=new GzipFile(new File([gzipSync(plain)],'large.xyz.gz'));
  for(const start of [0,8*1024*1024,100,9*1024*1024,30000,plain.length-32768]){
    assert.deepEqual(Buffer.from(await cursor.slice(start,start+32768).arrayBuffer()),plain.subarray(start,start+32768));
  }
  assert.equal(cursor.size,plain.length);
  assert.ok(cursor.scan.start>4*1024*1024);
  cursor.close();
  assert.equal(cursor.scan.chunks.length,0);
  await assert.rejects(cursor.slice(0,1).arrayBuffer(),/关闭/);

  console.log('Gzip: local XYZ + CELL and LAMMPS + data, bounded stream windows passed.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
