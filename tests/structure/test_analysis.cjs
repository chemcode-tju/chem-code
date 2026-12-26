'use strict';
const assert=require('node:assert/strict');
const spatial=require('../../src/chemistry_agent/web/structure/spatial.js');
const geometry=require('../../src/chemistry_agent/web/structure/geometry.js');
const metrics=require('../../src/chemistry_agent/web/structure/metrics.js');
const context=require('../../src/chemistry_agent/web/structure/context.js');
const near=(a,b,tol=1e-9)=>assert.ok(Math.abs(a-b)<tol,a+' differs from '+b);
const atom=(x,y=0,z=0,props={})=>({x,y,z,elem:'Cu',...props});
const all=[true,true,true],slab=[true,true,false];
const cube=n=>[[n,0,0],[0,n,0],[0,0,n]];
const periodic={cell:cube(10),pbc:all};

// A primitive FCC cell has one atom and twelve distinct nearest images.
const h=3.615/2;
const fcc={cell:[[0,h,h],[h,0,h],[h,h,0]],pbc:all,atoms:[atom(0)]};
assert.equal(spatial.coordination(fcc).counts[0],12);
assert.equal(spatial.coordination(fcc).size,0);
assert.equal(spatial.coordination(fcc,{side:'all'}).size,1);
assert.equal(spatial.coordination(fcc,{cutoff:2.4}).counts[0],0);
assert.throws(()=>spatial.coordination(fcc,{cutoff:0}),/截断/);
assert.throws(()=>spatial.coordination(fcc,{axis:3}),/参数/);
assert.throws(()=>spatial.grid({...fcc,cell:cube(.001)},5),/晶胞/);
assert.notEqual(spatial.color(8),spatial.color(9));

// Validate image multiplicity without using the reciprocal-space grid.
const tilted={atoms:[atom(-3.4,2.5,3),atom(1,.06,1),atom(7,1.5,1.2),atom(4.1,-2,5)],
  cell:[[4,0,0],[3.6,1.7,0],[.7,-.2,5]]};
for(const pbc of [all,slab,[false,true,true],[false,false,false]]){
  const frame={...tilted,pbc},cutoff=3.05;
  const result=spatial.coordination(frame,{side:'all',cutoff});
  for(const [i,a] of frame.atoms.entries()){
    let neighbors=0;
    for(const [j,b] of frame.atoms.entries()){
      for(let x=-9;x<=9;x++)for(let y=-9;y<=9;y++)for(let z=-3;z<=3;z++){
        if((!pbc[0]&&x)||(!pbc[1]&&y)||(!pbc[2]&&z))continue;
        if(i===j&&!x&&!y&&!z)continue;
        const v=['x','y','z'].map((k,t)=>b[k]-a[k]+x*frame.cell[0][t]+y*frame.cell[1][t]+z*frame.cell[2][t]);
        if(Math.hypot(...v)<=cutoff+1e-12)neighbors++;
      }
    }
    assert.equal(result.counts[i],neighbors);
  }
}

const mix={atoms:[atom(0),atom(1.5),atom(2,0,0,{elem:'O'}),atom(.1,0,0,{virtual:true})]};
assert.deepEqual([...spatial.coordination(mix).counts],[1,1,-1,-1]);
assert.deepEqual([...spatial.coordination(mix,{neighbor:'*'}).counts],[2,2,-1,-1]);
assert.deepEqual([...spatial.coordination(mix,{element:'O',neighbor:'Cu'}).counts],[-1,-1,2,-1]);
assert.deepEqual([...spatial.coordination({...mix,cell:cube(0),pbc:[false,false,false]}).counts],[1,1,-1,-1]);
const sheet={atoms:[atom(.1),atom(9.9)],cell:[[10,0,0],[0,10,0],[0,0,0]],pbc:slab};
assert.deepEqual([...spatial.coordination(sheet).counts],[1,1]);
near(geometry.nearestImage(sheet.cell,slab)([9.8,0,8])[0],-.2);
near(geometry.wrap({...sheet,atoms:[atom(-1,0,9)]}).atoms[0].z,9);
const folded={...periodic,atoms:[atom(0,0,9),atom(0,0,8),atom(0,0,1),atom(0,0,2)]};
const top=spatial.coordination(folded,{side:'top'}),bottom=spatial.coordination(folded,{side:'bottom'});
assert.deepEqual([...top.active],[0,0,1,1]);
assert.deepEqual([...bottom.active],[1,1,0,0]);
assert.equal(top.counts,bottom.counts);
assert.deepEqual([...spatial.coordination({...folded,pbc:slab},{side:'top'}).active],[1,1,0,0]);

const ref={atoms:[atom(0),atom(1,0,0),atom(0,1,0),atom(0,0,1)]
  .map((a,i)=>({...a,id:'a'+i}))};
const moved={atoms:ref.atoms.map(a=>({...a,x:10-a.y,y:a.x+3,z:a.z-4})).reverse()};
const fit={measure:[0,1,2,3]};
const analysis=new metrics.Analysis(ref,fit);
near(analysis.add(ref),0);
near(analysis.add(moved),0);
assert.equal(analysis.n,2);
for(const v of analysis.fluctuations())near(v,0);
assert.deepEqual(metrics.correspondence(ref,moved,[1,3]),[2,0]);
const reflected={atoms:ref.atoms.map(a=>({...a,x:-a.x}))};
near(new metrics.Analysis(ref,fit).add(reflected),.5);
const deformed={atoms:moved.atoms.map((a,i)=>i?a:{...a,z:a.z+2})};
const local=new metrics.Analysis(ref,{measure:[3],align:[0,1,2]});
near(local.add(ref),0);near(local.add(deformed),2);near(local.fluctuations()[0],1);
near(new metrics.Analysis(ref,{mode:'translate',measure:[0,1]}).add(moved),Math.sqrt(.5));
near(new metrics.Analysis(ref,{mode:'raw',measure:[0]}).add(moved),Math.sqrt(125));
assert.throws(()=>analysis.add({atoms:ref.atoms.slice(1)}),/身份/);
assert.throws(()=>analysis.add({atoms:[...ref.atoms,ref.atoms[0]]}),/重复/);
assert.throws(()=>analysis.add({atoms:ref.atoms.map(a=>({...a,chain:'X'}))}),/身份/);
assert.throws(()=>analysis.add({atoms:ref.atoms.map(a=>({...a,id:undefined}))}),/ID/);
assert.throws(()=>new metrics.Analysis(ref,{measure:[]}),/没有可用/);
assert.throws(()=>new metrics.Analysis(ref,{measure:[0],periodic:'nearest'}).add(ref),/周期/);
const p1={...periodic,atoms:[atom(.2)]},p2={...periodic,atoms:[atom(9.8)]};
near(new metrics.Analysis(p1,{mode:'raw',measure:[0],periodic:'nearest'}).add(p2),.4);
near(new metrics.Analysis(p1,{mode:'raw',measure:[0]}).add(p2),9.6);
const ca=(x,resid)=>atom(x,0,0,{elem:'C',kind:'protein',name:'CA',chain:'A',resid,residue:'GLY'});
const protein={...periodic,protein:{md:true},atoms:[ca(8,'1'),ca(1.8,'2'),ca(5.6,'3')]};
const whole=context.whole(protein);
near(whole.atoms[1].x,11.8);near(whole.atoms[2].x,15.6);
near(protein.atoms[1].x,1.8);
near(new metrics.Analysis(whole,{measure:[0,1,2],mode:'raw',periodic:'whole'}).add(protein),0);
const atoms=[...protein.atoms,atom(2,0,0,{elem:'H'}),atom(3,0,0,{elem:'X',virtual:true})];
assert.deepEqual(metrics.scope({atoms},'ca'),[0,1,2]);
assert.deepEqual(metrics.scope({atoms},'heavy'),[0,1,2]);
assert.deepEqual(metrics.scope({atoms},'all'),[0,1,2,3]);
assert.deepEqual(metrics.scope({atoms},'selected',[3,3,4]),[3]);

const large=Array(100000).fill(.1);
large[934]=3.4;large[935]=0;
const graph=metrics.trace(large,null,0,150);
assert.ok(graph.line.length<=4*151&&graph.line.includes(934)&&graph.line.includes(935));
assert.ok(graph.peak>=3.4);assert.equal(graph.positions.length,large.length);
assert.deepEqual([...metrics.trace([1,2,3],[0,2,10],10,110).positions],[10,30,110]);
assert.deepEqual([...metrics.trace([1],null,10,110).positions],[60]);
console.log('Coordination images and slab normals, atom matching, proper rotation, RMSD, RMSF and chart peaks passed.');
