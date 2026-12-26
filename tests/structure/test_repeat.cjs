'use strict';
const assert=require('node:assert/strict');
const repeat=require('../../src/chemistry_agent/web/structure/repeat');
const {StructureViews}=require('../../src/chemistry_agent/web/structure/viewport');
const scene=require('../../src/chemistry_agent/web/structure/scene');
global.StructureSelection=require('../../src/chemistry_agent/web/structure/selection');

const frame={atoms:[{elem:'Cu',x:1,y:2,z:3}],cell:[[6,0,0],[-2,4,0],[1,-1,8]],pbc:[true,true,false]};
const base={min:[0,0,0],max:[6,5,8],fullScene:true};
const original=JSON.stringify(frame);
assert.equal(repeat.plan({},[1,1,1]),null);
assert.equal(repeat.plan(frame,undefined),null);
assert.strictEqual(repeat.bounds(base,null),base);
assert.deepEqual(repeat.axes(frame).names,['a','b','c']);
const slab={...frame,cell:[[3,0,0],[0,4,0],[0,0,0]]};
assert.deepEqual(repeat.axes(slab),{names:['X','Y','Z'],available:[true,true,false]});
assert.deepEqual(repeat.axes({}).available,[false,false,false]);
assert.equal(repeat.plan(slab,[2,2,1]).total,4);
assert.throws(()=>repeat.plan(slab,[2,2,2]),/向量/);
assert.throws(()=>repeat.plan({},[2,1,1]),/向量/);
assert.throws(()=>repeat.plan({...frame,cell:[[Infinity,0,0]]},[2,1,1]),/向量/);
for(const counts of [0,'222',[],[2,,1],[1,0,1],[1,13,1],[1,2.1,1],[1,2,3,4],[1,NaN,1]]) {
  assert.throws(()=>repeat.plan(frame,counts),/整数/);
}
const big={...frame,atoms:{length:500001}};
assert.throws(()=>repeat.plan(big,[2,2,1]),/200 万/);
assert.equal(repeat.plan({...frame,atoms:{length:3000000}},[1,1,1]),null);
const counts=[2,3,2],images=repeat.plan(frame,counts);
const settings=scene.settings(frame,{repeat:counts,display:new StructureSelection.DisplayState()});
counts[0]=12;
assert.deepEqual(settings.repeat,[2,3,2]);
assert(Object.isFrozen(settings.repeat));
assert.deepEqual(images.counts,[2,3,2]);
assert.deepEqual(repeat.offset(images,0),[0,0,0]);
assert.deepEqual(repeat.offset(images,1),[6,0,0]);
assert.deepEqual(repeat.offset(images,2),[-2,4,0]);
assert.deepEqual(repeat.offset(images,6),[1,-1,8]);
assert.deepEqual(repeat.offset(images,11),[3,7,8]);
assert.deepEqual(repeat.bounds(base,images),{min:[-4,-1,0],max:[13,13,16],fullScene:true});
const next=repeat.plan({...frame,cell:[[7,1,0],...frame.cell.slice(1)]},images.counts);
assert.deepEqual(repeat.offset(next,1),[7,1,0]);
assert.deepEqual(repeat.offset(images,1),[6,0,0]);

// The live fast path only changes per-pane renderer state and fit. No
// GLModel construction or new data reads, including on reset.
const renderer={},pane={ready:true,element:{hidden:false},viewer:{getRenderer:()=>renderer}};
const views=Object.create(StructureViews.prototype);
let fits=0;
Object.assign(views,{panes:[pane,{element:{hidden:true}}],scene:{frame,options:settings},
  latest:[frame,settings,[0]],baseBounds:base,fit(which){assert.strictEqual(which,pane);fits++;}});
views.changeRepeat([2,2,1]);
assert.equal(renderer.cellImages.total,4);
assert.strictEqual(views.latest[1],views.scene.options);
assert.deepEqual(views.scene.options.repeat,[2,2,1]);
assert.deepEqual(views.latest[2],[0]);
assert.throws(()=>views.changeRepeat([-1,1,1]));
assert.equal(renderer.cellImages.total,4);
views.changeRepeat([1,1,1]);
assert.strictEqual(views.bounds,base);
assert.equal(renderer.cellImages,null);
assert.equal(fits,2);
assert.equal(JSON.stringify(frame),original);

const calls=[],uploads=[];
const gl={UNSIGNED_SHORT:5123,getUniformLocation:(_,k)=>k,
  uniformMatrix3fv:(k,transpose,value)=>uploads.push([k,transpose,Array.from(value)]),
  uniform2i:(...args)=>uploads.push(args),drawElementsInstanced:(...args)=>calls.push(args),
  drawArraysInstanced:(...args)=>calls.push(args)};
const webgl2={getContext:()=>gl,isWebGL1:()=>false},program={};
images.draw(webgl2,program,{},4,36);
images.draw(webgl2,program,{},1,24,false);
assert.deepEqual(calls,[[4,36,5123,0,12],[1,0,24,12]]);
assert.deepEqual(uploads,[['latticeBasis',false,frame.cell.flat()],['latticeXY',2,3]]);
next.draw(webgl2,program,{},4,36);
assert.equal(uploads[2][2][0],7);
assert.equal(uploads.length,4);

// A repeated solvent patch and the following atom model may share a GL
// program. Restore the full XY instance layout even when the basis is unchanged.
const patch={geometry:{lensCopies:[1,2,1]}};
next.draw(webgl2,program,patch,4,21);
next.draw(webgl2,program,{},4,36);
assert.deepEqual(calls.slice(-2),[[4,21,5123,0,2],[4,36,5123,0,12]]);
assert.deepEqual(uploads.slice(-2),[['latticeXY',1,2],['latticeXY',2,3]]);

// The legacy path translates in model coordinates, here a 90 degree
// rotation around Z. The original uniform must be restored after drawing.
const rotated=[0,1,0,0,-1,0,0,0,0,0,1,0,10,20,30,1];
const shifts=[],object={_modelViewMatrix:{elements:rotated}};
let draws=0;
const legacy={getContext:()=>({
  uniformMatrix4fv:(_,t,v)=>shifts.push(Array.from(v).slice(12,15)),
  drawElements:()=>draws++}),isWebGL1:()=>true};
const pair=repeat.plan(frame,[2,1,1]);
pair.draw(legacy,{uniforms:{modelViewMatrix:{}}},object,4,36);
assert.deepEqual(shifts,[[10,20,30],[10,26,30],[10,20,30]]);
assert.equal(draws,2);
images.draw(legacy,{uniforms:{modelViewMatrix:{}}},{...object,...patch},4,21);
assert.deepEqual(shifts.slice(-3),[[10,20,30],[6,18,30],[10,20,30]]);
assert.equal(draws,4);
console.log('Lattice images: skewed and partial cells, NPT changes, shared scene, WebGL2 instancing and WebGL1 transforms passed.');
