'use strict';
// Test the surface as drawn, including instanced interior patches. Compare
// with a brute-force, explicit supercell sampled on the same 0.54 Å grid.
const assert=require('node:assert/strict');
const water=require('../../src/chemistry_agent/web/structure/solvent.js');
const lattice=require('../../src/chemistry_agent/web/structure/repeat.js');
const gel={...water.defaults,mode:'gel',sigma:1};
const single=[1,1,1];
function layer(frame,repeat=single,visible=()=>true){
  const waterGroups=frame.atoms.map((_,i)=>[i]);
  const rules=frame.atoms.map((a,i)=>({visible:visible(i)}));
  return water.prepare(frame,rules,{waterGroups,repeat,solvent:gel});
}
function imagesOf(frame,counts,visit){
  const images=lattice.plan(frame,counts);
  if(!images)return visit([0,0,0]);
  for(let n=0;n<images.total;n++)visit(lattice.offset(images,n));
}
function explicit(frame,counts){
  const atoms=[];
  imagesOf(frame,counts,([dx,dy,dz])=>{
    for(const {x,y,z} of frame.atoms)atoms.push({x:x+dx,y:y+dy,z:z+dz});
  });
  return {atoms};
}
function inspect(frame,mesh,closed=true){
  const vertices=new Map(),edges=new Map();
  let faces=0;
  for(const part of mesh.parts)imagesOf(frame,part.copies,([dx,dy,dz])=>{
    const ids=part.vertexArr.map(({x,y,z},i)=>{
      const xyz=[x+dx,y+dy,z+dz],normal=part.normalArr[i];
      const key=xyz.map(v=>Math.round(v*1e6)).join(',');
      const prior=vertices.get(key);
      if(prior){
        for(const axis of ['x','y','z'])assert.ok(Math.abs(prior.normal[axis]-normal[axis])<1e-5,'normal discontinuity');
        return prior.id;
      }
      const id=vertices.size;
      vertices.set(key,{id,xyz,normal});
      return id;
    });
    const f=part.faceArr;
    faces+=f.length/3;
    if(closed)for(let i=0;i<f.length;i++){
      const a=ids[f[i]],b=ids[f[i%3===2?i-2:i+1]];
      assert.notEqual(a,b);
      const key=Math.min(a,b)*1e6+Math.max(a,b);
      edges.set(key,(edges.get(key)||0)+1);
    }
  });
  if(closed)for(const uses of edges.values())assert.equal(uses,2,'crack or duplicate wall');
  const points=Array.from(vertices.values(),v=>v.xyz);
  for(const [k,axis] of ['x','y','z'].entries()){
    const values=points.map(p=>p[k]);
    assert.ok(Math.abs(Math.min(...values)-mesh.min[axis])<1e-6);
    assert.ok(Math.abs(Math.max(...values)-mesh.max[axis])<1e-6);
  }
  return {faces,points};
}
function compare(frame,counts,closed=true){
  const original=JSON.stringify(frame),merged=layer(frame,counts);
  assert.equal(merged.count,frame.atoms.length);
  assert.strictEqual(merged.mesh,layer(frame,counts).mesh);
  const direct=explicit(frame,counts),reference=layer(direct);
  const actual=inspect(frame,merged.mesh,closed),expected=inspect(direct,reference.mesh,closed);
  assert.equal(actual.faces,expected.faces);
  assert.equal(actual.points.length,expected.points.length);
  // A surface net has at most one vertex per crossed voxel.
  const voxel=p=>p.map(t=>Math.floor(t/.54)).join(',');
  const lookup=new Map(expected.points.map(p=>[voxel(p),p]));
  for(const p of actual.points){
    const q=lookup.get(voxel(p));
    assert.ok(q&&p.every((v,k)=>Math.abs(v-q[k])<1e-5),'difference from explicit supercell at '+p);
  }
  assert.equal(JSON.stringify(frame),original);
  return merged.mesh;
}

const box={cell:[[13.5,0,0],[0,13.5,0],[0,0,13.5]],atoms:[]};
for(let x=0;x<5;x++)for(let y=0;y<5;y++)for(let z=0;z<5;z++)
  box.atoms.push({elem:'O',x:1.342+2.7*x,y:1.391+2.7*y,z:1.321+2.7*z});
const pair=compare(box,[2,1,1]);
assert.equal(pair.parts.length,1);
assert.ok(!pair.parts[0].vertexArr.some(({x,y,z})=>Math.abs(x-13.5)<.6&&y>2&&y<11&&z>2&&z<11),'internal face');
const cubes=compare(box,[3,3,3]);
assert.ok(cubes.parts.some(p=>p.copies.some(n=>n>1)));
const many=layer(box,[12,12,12]);
assert.equal(many.mesh.triangles,cubes.triangles);
assert.equal(many.count,125);
assert.ok(Math.abs(many.mesh.max.x-cubes.max.x-9*13.5)<1e-8);

// Unlike an overlapping layer, a droplet far from its neighbour must stay
// separate. A slab may be intentionally tiled across a vacuum vector.
const droplet={cell:box.cell,atoms:[{elem:'O',x:6.57,y:5.31,z:6.21}]};
const islands=compare(droplet,[3,1,2]);
assert.deepEqual(islands.parts[0].copies,[3,1,2]);
const open={cell:[[13.5,0,0],[-3.5,13.5,0],[0,0,0]],pbc:[true,true,false],
  atoms:box.atoms.map(a=>({...a,x:a.x-3.5*a.y/13.5}))};
compare(open,[2,2,1],false);
const fixed=layer(box,[2,1,1]);
const expanded=layer({...box,cell:[[18.5,0,0],...box.cell.slice(1)]},[2,1,1]);
assert.ok(expanded.mesh.max.x>fixed.mesh.max.x+4.9,'NPT cell was not invalidated');
assert.equal(layer(box,[2,1,1],i=>i<5).count,5);
assert.ok(layer(box,single).mesh.max.x<16);
console.log('Joined water matches explicit tiled densities, closed boundaries, skew cells, vacuum, clipping and NPT changes.');
