'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../../src/chemistry_agent/web/structure/browser-trajectory.js'),'utf8');
global.StructureParser=require('../../src/chemistry_agent/web/structure/parser.js');
const StructureTrajectory=require('../../src/chemistry_agent/web/structure/trajectory-store.js');
const query=require('../../src/chemistry_agent/web/structure/structure-query.js');

function remote(name,fetch,signal) {
  const context=vm.createContext({URL,Blob,Promise,AbortSignal,location:{origin:'http://localhost'},fetch,StructureTrajectory});
  vm.runInContext(source,context);
  const trajectory=vm.runInContext('StructureBrowserTrajectory',context);
  return trajectory.open({name,url:'/api/file-browser/trajectory?path='+name},signal);
}
const first='1\ninitial\nH 1 2 3\n',second='1\nfinal\nH 4 5 6\n';
const size=first.length+second.length;
const initial={snapshot:'snapshot-1',size,spans:[[0,first.length]],nextOffset:first.length,text:first};
const last={snapshot:'snapshot-1',size,spans:[[first.length,size]],nextOffset:size};
const ranged=(bytes,length=bytes.length,snapshot='snapshot-1')=>new Response(bytes,{headers:{
  'X-Trajectory-Snapshot':snapshot,'X-Trajectory-Size':String(length),
}});

test('frame totals stay unknown until EOF and incomplete tails require final evidence',async()=>{
  const file=remote('trajectory.xyz',async url=>{
    const batch=url.searchParams.get('first')==='true'?initial:last;
    return Response.json({...batch,size:size+3,incompleteTail:true,...(batch===last?{nextOffset:size+3}:{})});
  });
  const store=await file.openIndexed();
  const pending=query.frameCounts(store);
  assert.equal(pending.framesIndexed,1);assert.equal(pending.indexComplete,false);
  assert.equal(pending.totalFrames,null);assert.equal(pending.indexWarning,undefined);
  assert.equal(store.source.incompleteTail,undefined);
  await store.advance();
  const complete=query.frameCounts(store);
  assert.equal(complete.framesIndexed,2);assert.equal(complete.indexComplete,true);
  assert.equal(complete.totalFrames,2);assert.match(complete.indexWarning,/incomplete/i);
  assert.equal(store.source.incompleteTail,true);
});

test('a partial final frame is distinct from malformed interior rows in a frozen range',async()=>{
  const partial=Object.assign(new Blob([first,'2\npartial\nH 0 0 0\n']),{frozen:true});
  const store=await StructureTrajectory.local(partial,'frozen.xyz');
  await store.scan(()=>{});
  assert.equal(store.count,1);assert.equal(store.source.incompleteTail,true);
  const broken=Object.assign(new Blob([first,'1\ninvalid\n\n',second]),{frozen:true});
  const bad=await StructureTrajectory.local(broken,'invalid.xyz');
  await assert.rejects(bad.scan(()=>{}),/不完整|无效/);
  assert.equal(bad.source.incompleteTail,undefined);
  for(const ending of ['H 1 2','H 1 2\n','H'+' '.repeat(65536)+'1 2 3']){
    const data=Object.assign(new Blob([first,'1\nlast\n',ending]),{frozen:true});
    const checked=await StructureTrajectory.local(data,'frozen.xyz');
    await checked.scan(()=>{});
    assert.equal(checked.count,ending.endsWith('3')?2:1);
    assert.equal(checked.source.incompleteTail,ending.endsWith('3')?undefined:true);
  }
});

for(const [reason,patch] of [
  ['stalled index',{spans:[],nextOffset:first.length}],
  ['changed size',{size:size+1}],
  ['changed version',{snapshot:'snapshot-2'}],
  ['range outside source',{spans:[[first.length,size+1]]}],
  ['overlapping frame',{spans:[[first.length-1,size]]}],
]) test('an invalid index batch leaves the last good cursor intact: '+reason,async()=>{
  let attempts=0;
  const file=remote('trajectory.xyz',async url=>{
    const query=url.searchParams;
    if(!query.has('index'))return ranged(second,size);
    if(!attempts++)return Response.json(initial);
    assert.equal(query.get('offset'),String(first.length));
    assert.equal(query.get('snapshot'),initial.snapshot);
    return Response.json(attempts===2?{...last,...patch}:last);
  });
  const store=await file.openIndexed();
  await assert.rejects(store.advance(),/分段|改变/);
  assert.equal(store.count,1);
  assert.equal((await store.get(0)).frame.atoms[0].x,1);
  await store.advance();
  assert.equal(store.count,2);
  assert.equal((await store.get(1)).frame.atoms[0].x,4);
});

test('a short but syntactically valid range is rejected on direct and prefetched reads',async()=>{
  let valid=false;
  const file=remote('trajectory.xyz',async url=>{
    const query=url.searchParams;
    if(query.has('index'))return Response.json(query.get('first')==='true'?initial:last);
    return ranged(valid?second:second.slice(0,-1),size);
  });
  const store=await file.openIndexed();await store.advance();
  await store.prefetch(0,1);
  assert.equal(store.cache.has(1),false);
  await assert.rejects(store.get(1),/不完整/);
  valid=true;
  assert.equal((await store.get(1)).frame.atoms[0].x,4);
});

test('a bad bootstrap or changed aligned range cannot seed the playback cache',async()=>{
  for(const reply of [new Response('bad'),ranged('bad',30),ranged('bad',-1),ranged('bad',3,'')]){
    await assert.rejects(remote('track.xtc',async()=>reply).initialize(),/无效|不完整/);
  }
  const bytes=Buffer.alloc(70000,65);
  let attempts=0;
  const file=await remote('track.xtc',async()=>{
    attempts++;
    if(attempts===1)return ranged(bytes.subarray(0,65536),bytes.length);
    return ranged(bytes,bytes.length,attempts===2?'snapshot-2':'snapshot-1');
  }).initialize();
  await assert.rejects(file.slice(69999,70000).text(),/改变/);
  assert.equal(await file.slice(69999,70000).text(),'A');
  assert.equal(attempts,3);
});

test('aborting the owner invalidates cached bytes as well as in-flight ranges',async()=>{
  const controller=new AbortController();
  const file=await remote('small.gro',async()=>ranged('abcdef'),controller.signal).initialize();
  assert.equal(await file.slice(0,1).text(),'a');
  controller.abort();
  await assert.rejects(file.slice(0,1).text(),/关闭|abort/i);
});

test('cancelling a source download aborts that request without invalidating the displayed trajectory',async()=>{
  const controller=new AbortController();
  let blocked,release,attempts=0;
  const file=remote('water.gro',async(url,{signal})=>{
    if(++attempts!==2)return ranged('abcdef'.slice(0,Number(url.searchParams.get('length'))),6);
    blocked=signal;
    return new Promise((resolve,reject)=>{
      release=()=>resolve(ranged('abcdef'));
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
  },controller.signal);
  const opened=await file.initialize();
  const context=vm.createContext({Blob,AbortController,TextEncoder,originalPick:file});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../../src/chemistry_agent/web/structure/structure-downloads.js'),'utf8'),context);
  const saving=context.StructureDownloads.saveOriginal();
  context.StructureDownloads.cancel();
  try{
    assert.equal(blocked.aborted,true);
    assert.equal(controller.signal.aborted,false);
    assert.equal(await opened.slice(0,1).text(),'a');
    assert.equal(await (await file.original.read(0,3)).text(),'abc');
  }finally{
    release();
    assert.equal((await saving).cancelled,true);
    controller.abort();
  }
});
