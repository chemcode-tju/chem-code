'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser.js');
global.StructureSelection=require('../../src/chemistry_agent/web/structure/selection.js');
global.StructureGeometry=require('../../src/chemistry_agent/web/structure/geometry.js');
global.StructureWaterIons=require('../../src/chemistry_agent/web/structure/water-ions.js');
global.StructureScene=require('../../src/chemistry_agent/web/structure/scene.js');
global.StructureLammps=require('../../src/chemistry_agent/web/structure/lammps-metadata.js');
const water=require('../../src/chemistry_agent/web/structure/solvent.js');
const spatial=require('../../src/chemistry_agent/web/structure/spatial.js');
const {StructureViews}=require('../../src/chemistry_agent/web/structure/viewport.js');
const atom=(elem,x,y=0,z=0)=>({elem,x,y,z});
const gel={...water.defaults,mode:'gel'};
const rulesFor=frame=>frame.atoms.map(()=>({visible:true}));
const doc=new StructureParser.StructureDocument('proton-transfer.extxyz',fs.readFileSync(__dirname+'/fixtures/proton-transfer.extxyz','utf8'));
const reference=doc.frame(0);
const input=JSON.stringify(reference);
const settings=StructureScene.settings(reference,{solvent:gel,cellStyle:{width:.1,color:'#22bbcc',dashed:true}});
assert.ok(Object.isFrozen(settings.cellStyle)&&Object.isFrozen(settings.solvent));
gel.opacity=.8;
assert.equal(settings.solvent.opacity,water.defaults.opacity);
assert.equal(StructureScene.build(reference,StructureScene.settings(reference,{})).options.waterGroups,null);

for(let n=0;n<3;n++){
  const source=doc.frame(n),scene=StructureScene.build(source,settings);
  const {frame,options}=scene,rules=rulesFor(frame);
  const layer=water.prepare(frame,rules,options);
  assert.equal(layer.count,[2,2,4][n]);
  assert.deepEqual(rules.map((r,i)=>r.visible?i:null).filter(i=>i!=null),n<2?[0,1,2,3,4,5]:[]);
  // A masked analysis cannot turn a shared proton or an ion into neutral water.
  const masked=StructureWaterIons.analyze(source,{scope:new Set([6])});
  assert.deepEqual(water.groups(source,masked),options.waterGroups);
  assert.ok(layer.mesh.triangles>0);
  assert.ok(layer.mesh.min.z<2&&layer.mesh.max.z>7);
  assert.equal(water.prepare(frame,rulesFor(frame),{...options,solvent:gel}).mesh,layer.mesh);
  const hidden=water.prepare(frame,rulesFor(frame),{...options,solvent:{mode:'hidden'}});
  assert.equal(hidden.mesh,null);
}
assert.equal(JSON.stringify(reference),input);

const slab={cell:[[7,0,0],[3,6,0],[0,0,0]],pbc:[true,true,false],
  atoms:[atom('O',.1,.1),atom('D',3.1,5.1),atom('H',6.1,.1),atom('K',2),atom('O',2,2,3)]};
assert.deepEqual(water.groups(slab),[[0,1,2]]);
assert.deepEqual(water.groups({...slab,pbc:[false,false,false]}),[]);
const repeated={cell:[[2,0,0],[0,8,0],[0,0,8]],atoms:[atom('O',0),atom('H',1),atom('T',0,1)]};
assert.deepEqual(water.groups(repeated),[[0,1,2]]);
const protein={protein:{hasWater:true},atoms:[
  {...atom('O',1),kind:'water',residueKey:'w1'},{...atom('O',2),kind:'ligand'},
  ...[atom('H',2),atom('O',3),atom('H',4),{...atom('X',3),virtual:true}].map(a=>({...a,kind:'water',residueKey:'w2'}))
]};
assert.deepEqual(water.groups(protein),[[0],[3,2,4]]);
const localRules=rulesFor(protein);
const local=water.prepare(protein,localRules,{waterGroups:water.groups(protein),solvent:gel,local:{members:new Set([0])}});
assert.equal(local.count,1);
assert.ok(localRules[1].visible);
const single={atoms:[atom('O',0),atom('H',.95),atom('H',-.3,.9)]};
const options={waterGroups:water.groups(single),solvent:gel};
const mesh=water.prepare(single,rulesFor(single),options).mesh;
const {faceArr,vertexArr,normalArr}=mesh.parts[0];
assert.equal(faceArr.length,3*mesh.triangles);
assert.equal(normalArr.length,vertexArr.length);
const edges=new Map();
for(let i=0;i<vertexArr.length;i++){
  const v=vertexArr[i],n=normalArr[i];
  assert.ok(Math.abs(Math.hypot(n.x,n.y,n.z)-1)<1e-6);
  assert.ok(v.x*n.x+v.y*n.y+v.z*n.z>0,'outward normals');
}
for(let i=0;i<faceArr.length;i++){
  const a=faceArr[i],b=faceArr[i%3===2?i-2:i+1];
  assert.ok(a<vertexArr.length&&b<vertexArr.length&&a!==b);
  const key=Math.min(a,b)+':'+Math.max(a,b);
  edges.set(key,1+(edges.get(key)||0));
}
assert.ok([...edges.values()].every(n=>n===2),'single-water envelope must be closed');
const translated={atoms:single.atoms.map(a=>({...a,x:a.x+30}))};
assert.ok(water.prepare(translated,rulesFor(single),options).mesh.min.x>25);
const outlier={atoms:[...single.atoms,...single.atoms.map(a=>({...a,x:a.x+500000}))]};
const sparseRules=rulesFor(outlier);
assert.deepEqual(water.groups(outlier),[[0,1,2],[3,4,5]]);
assert.ok(water.prepare(outlier,sparseRules,{...options,waterGroups:water.groups(outlier)}).fallback);
assert.ok(sparseRules.every(r=>r.visible));
const cut=rulesFor(single);cut[0].visible=false;
assert.equal(water.prepare(single,cut,options).count,0);
assert.ok(cut.every(r=>!r.visible));

// Compare compact buckets and the sparse fallback with brute force on a
// tilted cell, including negative open coordinates, empty bins and replicas.
const mixed={...slab,atoms:Array.from({length:55},(_,i)=>atom('O',(i*2.33)%7-3,(i*.67)%6-4,(i*.93)%8-5))};
for(const frame of [mixed,{...mixed,atoms:[...mixed.atoms,atom('K',0,0,-5e5)]}]){
  const grid=spatial.grid(frame,1.45,a=>a.elem==='O');
  for(let i=0;i<55;i++){
    const found=[],expected=[];
    grid.visit(i,(j,d2)=>found.push([j,d2.toFixed(6)]));
    for(let j=0;j<55;j++)if(j!==i){
      const v=['x','y','z'].map(k=>frame.atoms[j][k]-frame.atoms[i][k]);
      const image=StructureGeometry.minimumImage(v,frame.cell,frame.pbc,1.45);
      if(image)expected.push([j,(Math.hypot(...image)**2).toFixed(6)]);
    }
    assert.deepEqual(found.sort(),expected.sort());
  }
}
// Eight separated liquid sheets exercise adaptive sampling and 16-bit
// mesh partitioning without a large trajectory fixture in the repository.
{
  const atoms=[],n=32;
  for(let k=0;k<n;k++)for(let j=0;j<n;j++)for(let i=0;i<n;i++){
    const x=(i+.5)*3.15,y=(j+.5)*3.15,z=(k+.5)*3.15+Math.floor(k/4)*6.5;
    atoms.push(atom('O',x,y,z),atom('H',x+.958,y,z),atom('H',x-.24,y+.928,z));
  }
  const box={atoms,cell:[[n*3.15,0,0],[0,n*3.15,0],[0,0,n*3.15+52]],pbc:[true,true,false]};
  const layer=water.prepare(box,rulesFor(box),{waterGroups:water.groups(box),solvent:gel});
  assert.equal(layer.count,n**3);
  assert.ok(layer.mesh.parts.length>1);
  let faces=0;
  for(const part of layer.mesh.parts){
    assert.ok(part.vertexArr.length<=60000&&part.vertexArr.length===part.normalArr.length);
    assert.ok(part.faceArr.every(i=>i>=0&&i<part.vertexArr.length));
    faces+=part.faceArr.length/3;
  }
  assert.equal(faces,layer.mesh.triangles);
  water.clear();
}
const views=Object.create(StructureViews.prototype);
const vertices=Array.from({length:8},(_,i)=>({x:i&1,y:(i>>1)&1,z:(i>>2)&1}));
const shape=spec=>({spec,geo:{},updateStyle(patch){Object.assign(this.spec,patch);}});
const pane={ready:true,element:{hidden:false},viewer:{addLine:shape,addCylinder:shape,removeShape(){},render(){}}};
Object.assign(views,{panes:[pane],scene:{options:settings},latest:[reference,settings,[]],cellVertices:vertices});
views.drawCell(pane,vertices,settings.cellStyle);
assert.equal(pane.cellLines.length,12);
assert.ok(pane.cellLines.every(l=>l.spec.radius===.05&&l.spec.color==='#22bbcc'&&l.spec.dashed&&l.geo.lensFinish===6));
views.setDark(true);
assert.equal(views.cellColor,'#22bbcc');
views.changeMaterials({cellStyle:StructureScene.cellDefaults});
assert.equal(views.cellColor,'#c6cbd2');
assert.ok(pane.cellLines.every(l=>l.spec.linewidth===1&&!l.spec.dashed));
assert.equal(settings.cellStyle.color,'#22bbcc');
console.log('Water: reactive frames, isotope/PBC ownership, residue grouping, mesh topology, clipping, sparse fallback and cell styles passed.');
