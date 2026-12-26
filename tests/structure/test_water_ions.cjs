'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser.js');
global.StructureLammps=require('../../src/chemistry_agent/web/structure/lammps-metadata.js');
global.StructureSelection=require('../../src/chemistry_agent/web/structure/selection.js');
global.StructureGeometry=require('../../src/chemistry_agent/web/structure/geometry.js');
global.StructureWaterIons=require('../../src/chemistry_agent/web/structure/water-ions.js');
const scene=require('../../src/chemistry_agent/web/structure/scene.js');
const {analyze,colors}=StructureWaterIons;
const demo=new StructureParser.StructureDocument('proton-transfer.extxyz',
  fs.readFileSync(__dirname+'/fixtures/proton-transfer.extxyz','utf8'));
const frame=demo.frame(0), raw=JSON.stringify(frame);
const pair=analyze(frame), shared=analyze(demo.frame(1)), neutral=analyze(demo.frame(2));
assert.deepEqual(pair.counts,{plus:1,minus:1,shared:0});
assert.deepEqual(pair.entries.map(entry=>entry.hydrogens),[[2,3,4],[5]]);
assert.equal(pair.marks.size,6);
assert.equal(pair.marks.get(4),colors.plus);
assert.equal(pair.marks.get(5),colors.minus);
assert.deepEqual(shared.counts,{plus:0,minus:0,shared:1});
assert.deepEqual(shared.entries[0].oxygens.slice().sort(),[0,1]);
assert.equal(shared.entries[0].index,4);
assert.equal(shared.marks.size,3);
assert(Math.abs(shared.sites.get(0).delta-.5)<.01);
assert(Math.abs(shared.sites.get(1).delta+.5)<.01);
assert.equal(neutral.marks.size,0);
for(const result of [pair,shared,neutral]){
  assert.equal(result.ignored,0);
  const assigned=[...result.sites.values()].reduce((n,site)=>n+site.delta+2,0);
  assert(Math.abs(assigned-8)<1e-9,'Each accepted proton has unit total weight');
}

const atom=(elem,x,y=0,z=0)=>({elem,x,y,z});
const slab={cell:[[7,0,0],[3,6,0],[1,-1,8]],pbc:[true,true,false],
  atoms:[atom('O',.1,.1),atom('D',3.1,5.1),atom('H',1.1,-.9,7)]};
const surface=analyze(slab);
assert.equal(surface.ignored,1);
assert.deepEqual(surface.entries[0].hydrogens,[1]);
assert.equal(surface.counts.minus,1);
assert.equal(analyze({...slab,pbc:[true,true,true]}).entries.length,0);
assert.equal(analyze({...slab,pbc:[false,false,false]}).ignored,2);
// Two equally close images of the same oxygen do not constitute a shared proton.
const small={cell:[[2,0,0],[0,8,0],[0,0,8]],atoms:[atom('O',0),atom('H',1)]};
assert.equal(analyze(small).counts.minus,1);
const isolated={atoms:[atom('O',0),atom('H',1.5),atom('Ag',1.4)]};
assert.equal(analyze(isolated).ignored,1);
assert.equal(analyze(isolated,{cutoff:1.55}).counts.minus,1);
assert.throws(()=>analyze(isolated,{cutoff:0}));
const mask={scope:new Set([0])};
assert.equal(analyze(demo.frame(1),mask).counts.shared,1);
assert.equal(analyze(demo.frame(2),mask).marks.size,0,'Masking cannot reassign H from a hidden O');
const opts=scene.settings(frame,{wrap:true,water:{scope:{frame,indices:[0]}}});
const reordered={...frame,atoms:[...frame.atoms].reverse()};
const res=scene.build(reordered,opts).options.ions;
assert.equal(res.entries.length,1);
assert.equal(res.entries[0].index,11);
assert.equal(res.entries[0].kind,'plus');
assert.equal(scene.build(frame,scene.settings(frame,{})).options.ions,null);
assert.equal(JSON.stringify(frame),raw,'Analysis and rendering leave source coordinates unchanged');
console.log('Water ion candidates: proton transfer, soft weights, skew/partial PBC, cutoffs and ID masks passed.');
