'use strict';
const assert=require('node:assert/strict');
const density=global.StructureDensity=require('../../src/chemistry_agent/web/structure/density.js');
const surface=require('../../src/chemistry_agent/web/structure/isosurface.js');
const geometry=require('../../src/chemistry_agent/web/structure/geometry.js');
const {open}=require('../../src/chemistry_agent/web/structure/import.js');
const near=(x,y,tolerance=1e-8)=>assert.ok(Math.abs(x-y)<tolerance,x+' != '+y);
const header=['tilted test','1','2 0 0','1 2 0','0 0 3','Cu','1','Selective dynamics','Direct','.25 .5 .75 T T F',''].join('\n')+'\n';
const raw='2 2 2\n0 12 24 36 48\n6.0D+1 72 84\n';
const paw='augmentation occupancies   1  3\n1.00 2.00\n3.00\naugmentation occupancies (imaginary part)  1 2\n4.00  5.00\n';
const signed='2 2 2\n-12 12 -12 12\n-12 12 -12 12\n';
const file=(name,body,head=header)=>new File([head,body],name);
const zeros='2 2 2\n0 0 0 0 0 0 0 0\n';
const block=async(name,body=raw)=>(await density.read(file(name,body))).frame.volume.blocks[0];

(async()=>{
  for(const name of ['CHGCAR','CHG','PARCHG.0011.0004','CHGDIFF-Cu','AECCAR0','AECCAR1','AECCAR2','Cu.chgcar','LOCPOT','ELFCAR','test.elfcar'])
    assert.ok(density.type(name),name);
  for(const name of ['CHGCAR.gz','CHG.bad.xz','ELFCAR.zip','CHGCARS','POSCAR','CHGDIFF.bz2','AECCAR3'])assert.equal(density.type(name),null);
  const {store}=await open(file('CHGCAR',raw+paw+'  0.0000\n'+signed+paw));
  const {frame,text}=await store.get(0);
  assert.equal(store.count,1);assert.equal(store.xyz,false);assert.ok(store.vaspPreview);
  assert.ok(!text.includes('occupancies'));
  near(frame.atoms[0].x,1);near(frame.atoms[0].y,1);near(frame.atoms[0].z,2.25);
  const {shape,cellVolume,blocks}=frame.volume;
  assert.deepEqual(shape,[2,2,2]);near(cellVolume,12);
  assert.equal(blocks.length,2);
  const [rho,m]=blocks;
  near(rho.integral,42);
  assert.deepEqual([...rho.values],[0,1,2,3,4,5,6,7]);
  assert.equal(m.label,'m (↑ − ↓)');near(m.integral,0);assert.ok(m.signed);
  assert.equal(m.unit,'μB/Å³');
  assert.deepEqual([...density.slice(rho,2,1).data],[4,5,6,7]);
  assert.deepEqual([...density.slice(rho,0,1).data],[1,3,5,7]);
  assert.deepEqual([...density.slice(rho,1,1).data],[2,3,6,7]);
  assert.deepEqual(rho.planes.map(row=>Array.from(row)),[[3,4],[2.5,4.5],[1.5,5.5]]);
  near(density.profile(rho,frame.cell,2).step,1.5);
  near(density.profile(rho,frame.cell,0).height,4/Math.sqrt(5));
  near(density.profile(rho,frame.cell,1).height,2);
  assert.deepEqual(density.planeCorners(frame.cell,2,.5)[2],{x:3,y:2,z:1.5});
  assert.equal(density.initialPlane(rho,2),1);
  const noncollinear=await density.read(file('CHGCAR.Ni',raw+paw+(signed+paw).repeat(3)));
  assert.deepEqual(noncollinear.frame.volume.blocks.map(b=>b.label),['ρ','m₁','m₂','m₃']);
  assert.equal((await block('PARCHG.004')).label,'ρ (partial)');
  assert.equal((await block('AECCAR2')).mean,3.5);
  const diff=await block('CHGDIFF','2 2 3\n-12 12 -12 12 0 0 0 0 1 1 1 1');
  assert.equal(diff.label,'Δρ');assert.equal(density.initialPlane(diff,2),0);
  for(const name of ['LOCPOT','ELFCAR']){
    const grid=await block(name);
    assert.equal(grid.integral,undefined);assert.equal(grid.values.at(-1),84);
    assert.equal(grid.unit,name==='LOCPOT'?'eV':'');
    const explicit=await open(file('renamed.txt',raw),{format:name.toLowerCase()});
    const source=(await explicit.store.get(0)).frame.volume;
    assert.equal(source.kind,name);assert.equal(source.blocks[0].values.at(-1),84);
  }
  const flat=await block('CHG',zeros);
  assert.equal(density.level(flat),0);
  assert.equal(surface.meshes(flat,frame.cell,{level:0})[0].triangles,0);

  // Downsampling affects the display only. The integral includes every sample.
  const body='4 4 4\n'+Array.from({length:64},(_,i)=>i*12).join(' ')+'\n';
  const reduced=(await density.read(file('CHGCAR',body),{budget:8})).frame.volume.blocks[0];
  assert.deepEqual(reduced.steps,[2,2,2]);
  assert.deepEqual([...reduced.values],[0,2,8,10,32,34,40,42]);
  near(reduced.integral,31.5*12);near(reduced.max,63);
  assert.deepEqual([...reduced.planes[2]],[7.5,39.5]);
  assert.deepEqual([...reduced.planes[0]],[30,32]);
  assert.deepEqual([...density.slice(reduced,2,1).data],[32,34,40,42]);
  // Cross the 1 MiB reader boundary mid-line with CRLF and no final newline.
  const span=Array.from({length:48000},()=>'-0.12D+02 0.12D+02 -12 12').join('\r\n');
  const chunked=(await density.read(file('CHGCAR','80 80 30\r\n'+span))).frame.volume.blocks[0];
  assert.equal(chunked.values.length,192000);near(chunked.integral,0);near(chunked.values.at(-1),1);

  // A periodic +1/-1 field has two crossings along a, one of which depends
  // on interpolating the last sample back to plane zero. Check tilted cells.
  const config={level:.5,both:true},meshes=surface.meshes(m,frame.cell,config);
  assert.equal(surface.meshes(m,frame.cell,config),meshes);
  const inv=geometry.basis(frame.cell);
  for(const {sign,triangles,parts} of meshes){
    assert.ok(triangles>0);
    const expected=sign===1?[.375,.625]:[.125,.875],seen=new Set();
    for(const {vertexArr,faceArr,normalArr} of parts){
      assert.equal(faceArr.length%3,0);
      for(const i of new Set(faceArr)){
        const {x,y,z}=vertexArr[i],p=inv.fractional([x,y,z]);
        assert.ok(p.every(f=>f>=-1e-10&&f<=1+1e-10));
        assert.ok(expected.includes(p[0]));seen.add(p[0]);
        const normal=normalArr[i];
        near(Math.hypot(normal.x,normal.y,normal.z),1);
        near(normal.x+2*normal.y,0);
        assert.equal(Math.sign(normal.x),p[0]<.5?-sign:sign);
      }
    }
    assert.equal(seen.size,2);
  }
  assert.equal(surface.meshes(m,frame.cell,{level:2})[0].triangles,0);
  assert.throws(()=>surface.meshes(m,frame.cell,{level:NaN}),/数值/);

  for(const [name,content,pattern] of [
    ['CHGCAR','',/网格/],['CHG','0 2 3\n',/网格/],['CHG','2 2 2\n1 2',/不完整/],
    ['CHG',raw.replace('24','NaN'),/数值/],['CHGCAR',raw.replace('12','1e60'),/数值/],
    ['CHGCAR',raw+'3 4 5\n',/通道/],['CHGCAR',raw+paw+'1.0\n',/不完整/],
    ['ELFCAR',raw.repeat(4),/通道数/],['CHGCAR',raw.repeat(3),/通道数/],
    ['CHGCAR',raw.repeat(5),/通道数/],['CHG',raw+header+raw,/多个结构/],
    ['CHGCAR',raw+'augmentation occupancies 1 2\n0 0 0',/占据数/]
  ])await assert.rejects(density.read(file(name,content)),pattern);
  await assert.rejects(density.read(file('CHGCAR',raw),{budget:0}),/无效/);
  console.log('VASP charge/spin and potential grids, PAW skips, full integrals, slices and periodic signed meshes passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
