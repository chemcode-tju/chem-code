'use strict';
const assert=require('node:assert/strict');
const P=require('../../src/chemistry_agent/web/structure/paths');
const S=require('../../src/chemistry_agent/web/structure/series');
const Q=require('../../src/chemistry_agent/web/structure/structure-query');
const A=require('../../src/chemistry_agent/web/structure/sasa');
const M=require('../../src/chemistry_agent/web/structure/surface-mesh');
const R=require('../../src/chemistry_agent/web/structure/field-render');
const G=require('../../src/chemistry_agent/web/structure/geometry');
const Snap=require('../../src/chemistry_agent/web/structure/snapshot');
const close=(a,b,eps=1e-8)=>assert(Math.abs(a-b)<eps,a+' != '+b);
const atom=(elem,x=0,y=0,z=0,id)=>({elem,x,y,z,id});
const store=frames=>({count:frames.length,complete:true,get:async i=>({frame:frames[i]})});
const cube=n=>[[n,0,0],[0,n,0],[0,0,n]];
const all=[true,true,true];

function meshArea(group){
  let sum=0;
  for(const {vertexArr:v,normalArr:n,faceArr:f} of group.parts){
    assert(v.length<=30010);assert.equal(n.length,v.length);
    assert(n.every(p=>Number.isFinite(p.x+p.y+p.z)));
    for(let k=0;k<f.length;k+=3){
      const a=v[f[k]],b=v[f[k+1]],c=v[f[k+2]];
      const x=b.x-a.x,y=b.y-a.y,z=b.z-a.z,u=c.x-a.x,w=c.y-a.y,q=c.z-a.z;
      sum+=Math.hypot(y*q-z*w,z*u-x*q,x*w-y*u)/2;
    }
  }
  return sum;
}

function geometry(){
  const r=1.77+1.4,area=4*Math.PI*r*r;
  const single={atoms:[atom('C',-1.2,3,0)]};
  const one=A.analyze(single);
  close(one.total,area);assert.equal(one.exposed,1);
  close(A.analyze(single,{probe:0}).total,4*Math.PI*1.77**2);
  const isolated=M.mesh(single,one);
  close(meshArea(isolated),area,area*.01);
  const pair={atoms:[atom('C'),atom('C',3)]};
  const two=A.analyze(pair,{points:3840});
  // Two intersecting equal spheres lose two spherical caps.
  close(two.total,area+2*Math.PI*r*3,.5);
  close(meshArea(M.mesh(pair,two)),two.total,2);
  close(A.analyze(pair,{scope:'selected'},[0]).total,area);
  const partial=A.analyze(pair,{scope:'selected',environment:'context',points:3840},[0]);
  close(partial.total,two.areas[0]);close(meshArea(M.mesh(pair,partial)),partial.total,1);
  const duplicate={atoms:[atom('C'),atom('C'),atom('H'),{...atom('X'),virtual:true}]};
  const unique=A.analyze(duplicate);close(unique.total,area);assert.equal(unique.exposed,1);
  assert.equal(A.analyze(duplicate,{scope:'selected',environment:'context'},[2]).total,0);
  assert.equal(A.analyze({atoms:[atom('C'),{...atom('O'),kind:'water'}]},{excludeWater:true}).indices.length,1);
  assert.throws(()=>A.analyze({atoms:[atom('X')]}),/半径/);
  for(const bad of [{points:0},{points:33.5},{probe:-1},{probe:Infinity},{side:'left'},{axis:3},
    {environment:'unknown'},{element:'Xe'},{scope:'selected'},{periodic:true}])
    assert.throws(()=>A.analyze(single,bad));
  assert(A.csv(single,one,2).includes('3,1,C,1.77,1.4,960,1,'));
  const full={atoms:[atom('Cu')],cell:cube(2.55),pbc:all};
  const bulk=A.analyze(full);assert.equal(bulk.total,0);assert.equal(M.mesh(full,bulk).triangles,0);
  const slab={...full,cell:[[2.6,0,0],[.8,2.5,0],[0,0,0]],pbc:[true,true,false]};
  const options={points:16384},both=A.analyze(slab,options);
  const top=A.analyze(slab,{...options,side:'top'}),bottom=A.analyze(slab,{...options,side:'bottom'});
  close(top.total+bottom.total,both.total);
  assert(top.total>6.5&&top.total<7.5);
  const clipped=M.mesh(slab,top,true);
  assert(clipped.parts.every(p=>p.vertexArr.every(v=>v.z>0)));
  close(meshArea(clipped),top.total,.4);
  const edge={atoms:[atom('C',.05,1,1),atom('C',9.9,1,1)],cell:cube(10),pbc:all};
  const translated={...edge,atoms:[edge.atoms[0],atom('C',-.1,1,1)]};
  close(A.analyze(edge).total,A.analyze(translated).total);
  assert(A.analyze(edge,{periodic:false}).total>A.analyze(edge).total*1.9);
  // With PBC disabled two source-separated targets must retain their
  // individual areas even if wrapping displays them on top of each other.
  const folded={...edge,atoms:[atom('C',1),atom('C',11)]};
  const foldedLayer=M.build(folded,G.wrap(folded),{options:{periodic:false}},true);
  close(foldedLayer.result.total,2*area);
  close(meshArea(foldedLayer.mesh),2*area,2.5);
  assert(foldedLayer.mesh.parts.every(p=>p.vertexArr.every(v=>v.x<5)));
  const splitLayer=M.build(translated,G.wrap(translated),{options:{periodic:false}},true);
  close(meshArea(splitLayer.mesh),splitLayer.result.total,2.5);
  assert(splitLayer.mesh.parts.some(p=>p.vertexArr.some(v=>v.x>9)));
  assert(splitLayer.mesh.parts.every(p=>p.vertexArr.every(v=>v.x<10.01)),'The right half is occluded in source space');
  const tilted={...edge,cell:[[8,0,0],[6,5,0],[2,3,15]],pbc:[true,true,false]};
  const copy={...tilted,atoms:[tilted.atoms[0],atom('C',15.9,6,1)]};
  close(A.analyze(tilted).total,A.analyze(copy).total);
  const layers={atoms:[atom('Cu',0,0,1.4),atom('Cu',0,0,3.4),atom('Cu',0,0,5.4)],
    cell:[[2.6,0,0],[0,2.6,0],[0,0,50]],pbc:all};
  const shape=M.mesh(layers,A.analyze(layers,{points:3840}),true);
  const vs=shape.parts.flatMap(p=>p.vertexArr);
  assert(vs.length);assert(vs.every(v=>v.z<10&&v.x>=-1e-6&&v.x<=2.600001&&v.y>=-1e-6&&v.y<=2.600001));
  assert(vs.some(v=>v.z<0),'The lower face must not wrap across the vacuum');
  const recipe={source:pair,options:{scope:'selected',atoms:'target'},selected:[0],cacheKey:{}};
  const rendered=R.build(pair,pair,{surface:recipe});
  const rules=pair.atoms.map(()=>({style:'sphere',scale:1,visible:true}));
  R.apply(rendered,rules,pair);assert.deepEqual(rules.map(r=>r.visible),[true,false]);
  assert.equal(rendered.surface.result.total,area);
  rules[1].visible=true;
  R.apply({...rendered,trail:[{i:1,contextElement:'*'}]},rules,pair);
  assert(rules[1].visible,'A path marker must survive a target-only surface');
  assert.equal(M.build(pair,pair,{...recipe,options:{...recipe.options,opacity:.8}}).mesh,rendered.surface.mesh);
  assert.deepEqual(Array.from(Snap.straightAlpha(new Uint8Array([22,47,36,128,7,2,6,255]))),[44,94,72,128,7,2,6,255]);
}

async function paths(){
  const frames=Array.from({length:10},(_,i)=>{
    const atoms=[atom('C',(9+3*i)%10,0,1,'c'),atom('Cu',.1,0,0,'site'),atom('Cu',5,0,0,'other')];
    return {atoms:i%2?atoms.reverse():atoms,cell:cube(10),pbc:all,info:{time_fs:i*5}};
  });
  const doc=store(frames),spec={kind:'trails',step:7,siteElement:'Cu',trailMode:'growing',focus:true};
  const line=await S.analyze(doc,frames[0],[0],spec);
  assert.deepEqual(line.frames,[0,7,9]);assert.deepEqual(line.times,[0,35,45]);
  assert.deepEqual(line.points[0].map(p=>p[0]),[9,30,36]);close(line.lengths[0],27);close(line.displacement[0],27);
  assert.equal(line.sites[0][0].id,'site');
  close(line.sites[0][0].distance,Math.hypot(1.1,1));
  assert.equal(P.visits(line).counts.get('site'),2);
  assert.deepEqual(P.visits(line).lanes[0][0],['site',2]);
  assert(P.csv(line).includes('atom_id,nearest_Cu_id'));
  assert(P.csv(line).includes('"c","site"'));
  for(let k=0;k<frames.length;k++){
    const frame=frames[k],shown=P.neighborhood(frame,G.wrap(frame),line,k);
    const [current]=P.display(frame,shown,line,k);
    close(current.path.at(-1)[0],current.current[0]);
    close(current.current[0],-1+k*3);
    assert.equal(current.i,k%2?2:0);
    const hit=shown.atoms[current.site.atom-1];
    close(Math.hypot(hit.x-current.current[0],hit.y,hit.z-1),current.site.distance);
    assert.deepEqual(current.path[0],[-1,0,1]);
  }
  assert.equal(frames[0].atoms[0].x,9);
  const [shown]=P.display(frames[3],G.wrap(frames[3]),line,3);
  assert.equal(shown.path.length,2);close(shown.path[1][0]-shown.path[0][0],9);
  assert(P.obj(line,[shown]).startsWith('# Atom Lens | 3D paths in angstrom | frames 1-4\n'));
  const tubes=P.tubes(shown,null,()=>{});assert.equal(tubes.markers.length,2);
  assert(tubes.parts[0].normalArr.every(v=>Math.abs(Math.hypot(v.x,v.y,v.z)-1)<1e-7));
  assert(P.obj(line).includes('l 1 2 3\n'));assert(P.csv(line).includes('nearest_Cu_atom,distance_A'));
  const unwrapped=await S.analyze(doc,frames[0],[0],{...spec,step:50});
  assert.equal(unwrapped.points[0][1][0],36);assert.deepEqual(unwrapped.frames,[0,9]);
  const partial=await S.analyze(doc,frames[0],[0],{...spec,first:4,last:6});
  assert(!P.display(frames[0],frames[0],partial,0)[0].path.length);
  assert.equal(P.display(frames[8],frames[8],partial,8)[0].path.length,2);
  await assert.rejects(S.analyze(doc,frames[0],[0],{...spec,last:1}),/两帧/);
  await assert.rejects(S.analyze(doc,frames[0],[],spec));
  await assert.rejects(S.analyze(doc,frames[0],[0],spec,{cancelled:()=>true}),/已取消/);
  const broken={...frames[2],atoms:[atom('O',1,1,1,'c')]};
  await assert.rejects(S.analyze(store([frames[0],broken]),frames[0],[0],spec),/身份/);
  const packed=await Q.query(doc,{analysis:spec,selection:{indices:[1]},limit:1,offset:1});
  assert.deepEqual(packed.paths,[[[30,0,1]]]);assert.equal(packed.sites[0][0].id,'site');
  assert.equal(packed.times[0],35);assert.equal(packed.lengths[0],27);
  const selected={indices:[1]};
  const config={scope:'selected',environment:'context',side:'top',axis:0,points:240};
  const curve=await Q.query(doc,{analysis:{kind:'sasaSeries',...config,timeAxis:'frame'},selection:selected});
  assert.deepEqual(curve.axis,[1,2,3,4,5,6,7,8,9,10]);
  for(const [k,frame] of frames.entries()){
    const idx=k%2?3:1;
    const one=await Q.query(doc,{frame:k+1,analysis:{kind:'sasa',...config},selection:{indices:[idx]}});
    close(curve.values[k],one.area);assert.equal(one.items[0].atom,idx);assert.equal(one.unit,'Å²');
  }
}
(async()=>{
  geometry();await paths();
  console.log('3D paths, nearest-site history, source IDs, coarse PBC sampling, SASA, slab sides, meshes and export passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
