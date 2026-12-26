import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const viewer = new URL('../src/chemistry_agent/web/structure/', import.meta.url);

function navigationFixture() {
  const app=readFileSync(new URL('app.js',viewer),'utf8');
  const errors=[],positions=[];
  const context=vm.createContext({
    doc:{count:4,complete:true,source:{},async get(){return {frame:{atoms:[]}};}},
    readGeneration:1,frameIndex:0,frameData:{atoms:[]},navigationTask:null,navigationTarget:null,
    playbackGeneration:0,selection:[],displayState:{transition(){}},StructureSelection:{remap:()=>[]},
    drift:null,activeRecord:null,$:()=>({open:false}),stop(){},render(){},status(message){if(message)errors.push(message);},
    CustomEvent:class {constructor(type,{detail}){this.detail=detail;}},
    window:{dispatchEvent(event){positions.push(event.detail.frameIndex);}},
  });
  vm.runInContext(app.slice(app.indexOf('async function go('),app.indexOf('function setExportAvailable(')),context);
  vm.runInContext(app.slice(app.indexOf('async function resolveStructureSelection('),app.indexOf('$("open-empty").onclick')),context);
  return {context,errors,positions};
}

test('rapid scrubbing survives an obsolete failed frame read without dropping the newest request',async()=>{
  const {context,errors,positions}=navigationFixture();
  let rejectFirst;
  const get=context.doc.get;
  context.doc.get=index=>index===1?new Promise((_,reject)=>{rejectFirst=reject;}):get(index);
  const reads=[context.go(1),context.go(2),context.go(3)];
  rejectFirst(Error('obsolete read failed'));
  await Promise.all(reads);
  assert.deepEqual(positions,[3]);assert.equal(context.frameIndex,3);assert.deepEqual(errors,[]);
  context.doc.get=async()=>{throw Error('current read failed');};
  await context.go(1);
  assert.deepEqual(errors,['current read failed']);assert.equal(context.frameIndex,3);
});

test('a delayed step lookup cannot replace a newer explicit frame',async()=>{
  const {context,positions}=navigationFixture();
  let resolve;
  context.doc.findIonicStep=()=>new Promise(done=>{resolve=done;});
  const previous=context.seekStructure({ionicStep:1});
  await context.seekStructure({frameIndex:3});
  resolve(1);
  await previous;
  assert.equal(context.frameIndex,3);assert.deepEqual(positions,[3]);
});

test('a closed document stops indexing an unavailable frame instead of spinning on advance',async()=>{
  const {context}=navigationFixture();
  const store={count:1,complete:false,async advance(){
    if(this.disposed)throw Error('second call would spin on a disposed index');
    this.disposed=true;
  }};
  await assert.rejects(context.resolveStructureSelection(store,{frameIndex:2}),/关闭|切换/);
  await assert.rejects(context.resolveStructureSelection(context.doc,{frameIndex:-1}),/范围|写入/);
});

test('disposing a store immediately releases a pending prefetch waiter',async()=>{
  const context=vm.createContext({});
  vm.runInContext(readFileSync(new URL('trajectory-store.js',viewer),'utf8'),context);
  let release,disposals=0;
  const store=new context.StructureTrajectory.FrameStore('synthetic.xyz',{
    count:2,complete:true,
    readMany:()=>new Promise(done=>{release=done;}),
    dispose(){disposals++;},
  });
  const loading=store.prefetch(0,1),waiting=store.get(1);
  await Promise.resolve();
  store.dispose();store.dispose();
  try{
    const result=await Promise.race([waiting.catch(error=>error.message),new Promise(done=>setImmediate(()=>done('still waiting')))]);
    assert.match(result,/关闭/);
    assert.equal(disposals,1);
  }finally{release();await loading;}
});

test('one slow animation tick advances only the configured stride', async () => {
  const app = readFileSync(new URL('app.js', viewer), 'utf8');
  const visited = [];
  let tick, now = 0;
  const context = vm.createContext({
    timer:null, viewVisible:true, doc:{count:100}, frameIndex:10,
    streamComplete:true, playbackGeneration:0, playback:{fps:24, speed:1, step:3, loop:true},
    performance:{now:()=>now}, requestAnimationFrame:callback=>{tick=callback;return 1;},
    displayPlayback(){},
    async go(index) {visited.push(index);context.frameIndex=index;},
  });
  vm.runInContext(app.slice(app.indexOf('function startPlayback('), app.indexOf('$("play").onclick')), context);
  context.startPlayback();
  await tick(now=40);
  await tick(now=360);
  await tick(now=425);
  assert.deepEqual(visited, [13, 16, 19]);
});

test('prefetch batches raw neighbors, while a jump can read independently', async () => {
  const parser = readFileSync(new URL('parser.js', viewer), 'utf8');
  const store = readFileSync(new URL('trajectory-store.js', viewer), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(parser, context);
  vm.runInContext(store, context);
  const frame = index => `1\nframe ${index}\nH ${index} 0 0\n`;
  let release;
  const singles = [], batches = [];
  const trajectory = new context.StructureTrajectory.FrameStore('play.xyz', {
    count:40,
    async read(index) {singles.push(index);return frame(index);},
    async readMany(indices, onFrame) {
      batches.push([...indices]);
      await new Promise(resolve=>{release=resolve;});
      for(const index of indices)onFrame(index,frame(index));
    },
  });
  trajectory.put(0,frame(0));
  const batch = trajectory.prefetch(0,2);
  const neighbor = trajectory.get(2);
  const jumped = await trajectory.get(35);
  assert.equal(jumped.frame.atoms[0].x,35);
  release();
  await batch;
  assert.equal((await neighbor).frame.atoms[0].x,2);
  assert.equal(trajectory.cache.get(4).frame,null);
  assert.equal((await trajectory.get(4)).frame.atoms[0].x,4);
  assert.deepEqual(singles,[35]);
  assert.deepEqual(batches,[[2,4,6,8,10,12,14,16]]);
});

test('a missing analysis range retries only the affected frames and retains the original error', async () => {
  const context = vm.createContext({});
  for(const file of ['parser.js','trajectory-store.js'])vm.runInContext(readFileSync(new URL(file,viewer),'utf8'),context);
  const singles = [];
  const trajectory = new context.StructureTrajectory.FrameStore('analysis.xyz', {
    count:3,
    async read(index) {
      singles.push(index);
      if(index===2)throw Error('synthetic source expired');
      return '1\nfirst\nH 1 0 0\n';
    },
    async seriesMany() {
      const result=Array(3);
      result[1]='1\nsecond\nH 2 0 0\n';
      return result;
    },
  });
  const read=trajectory.seriesReader(2,1);
  assert.equal((await read(0)).frame.atoms[0].x,1);
  assert.equal((await read(1)).frame.atoms[0].x,2);
  await assert.rejects(read(2),/synthetic source expired/);
  assert.deepEqual(singles,[0,2]);
});

test('the index grows even with a full timeline and frame prefetch in flight', async () => {
  const context = vm.createContext({setTimeout});
  vm.runInContext(readFileSync(new URL('trajectory-store.js', viewer), 'utf8'), context);
  let releaseIndex, releaseFrames;
  const source = {
    count:300,
    complete:false,
    scanDelay:0,
    async advance() {
      await new Promise(resolve=>{releaseIndex=resolve;});
      source.count=600;
      source.complete=true;
    },
    async readMany(indices, onFrame) {
      onFrame(indices[0], '1\nfirst\nH 0 0 0\n');
      await new Promise(resolve=>{releaseFrames=resolve;});
    },
  };
  vm.runInContext(readFileSync(new URL('parser.js', viewer), 'utf8'), context);
  const trajectory = new context.StructureTrajectory.FrameStore('xyz.extxyz', source);
  const prefetch = trajectory.prefetch(0,1);
  const progressed = [];
  const scan = trajectory.scan(()=>progressed.push(trajectory.count));
  const first = await trajectory.get(1);
  assert.equal(first.frame.atoms[0].elem,'H');
  assert.ok(trajectory.prefetchTask, 'the first frame is usable while later ones are loading');
  try {
    await new Promise(resolve=>setTimeout(resolve,15));
    assert.equal(typeof releaseIndex, 'function', 'prefetch must not block indexing');
    releaseIndex();
    await scan;
    assert.deepEqual(progressed,[600]);
  } finally {
    trajectory.dispose();
    releaseFrames();
    await prefetch;
  }
});

test('play can start at the first available frame and waits for the selected stride', async () => {
  const app = readFileSync(new URL('app.js', viewer), 'utf8');
  const seen = [];
  let tick, now = 0;
  const context = vm.createContext({
    timer:null, viewVisible:true, doc:{count:1}, frameIndex:0,
    streamComplete:false, playbackGeneration:0, playback:{fps:60, speed:1, step:3, loop:true},
    performance:{now:()=>now}, requestAnimationFrame:callback=>{tick=callback;return 1;},
    displayPlayback(){},
    async go(index) {seen.push(index);context.frameIndex=index;},
  });
  vm.runInContext(app.slice(app.indexOf('function startPlayback('), app.indexOf('$("play").onclick')), context);
  context.startPlayback();
  assert.equal(typeof tick,'function');
  await tick(now=17);
  context.doc.count=3;
  await tick(now=34);
  assert.deepEqual(seen,[]);
  context.doc.count=4;
  await tick(now=51);
  assert.deepEqual(seen,[3]);
});

test('the sequential scan keeps remote blocks for playback and later seeks', async () => {
  const blockSize = 2 * 1024 * 1024;
  const bytes = new Uint8Array(blockSize * 4 + 12);
  for(let block=0;block<5;block++) bytes.fill(65+block,block*blockSize,Math.min(bytes.length,(block+1)*blockSize));
  const calls=[];
  const context = vm.createContext({
    URL, Blob, Promise,
    location:{origin:'http://localhost'},
    async fetch(url) {
      const start=Number(url.searchParams.get('offset'));
      const length=Number(url.searchParams.get('length'));
      assert.equal(url.searchParams.get('snapshot'),calls.length?'v1':null);
      calls.push(start);
      return {
        ok:true, headers:{get:key=>key==='X-Trajectory-Snapshot'?'v1':String(bytes.length)},
        async blob(){return new Blob([bytes.subarray(start,start+length)]);},
      };
    },
  });
  vm.runInContext(readFileSync(new URL('browser-trajectory.js', viewer), 'utf8'), context);
  const adapter=vm.runInContext("StructureBrowserTrajectory.open({name:'sample.gro',url:'/api/file-browser/trajectory'})",context);
  const file=await adapter.initialize();
  assert.equal(await file.slice(0,7).text(),'AAAAAAA');
  // Two reads of the same aligned block share the same in-flight request.
  await Promise.all([file.slice(100000,100008).text(),file.slice(100004,100012).text()]);
  assert.equal(calls.filter(start=>start===0).length,2);
  for(let start=blockSize;start<bytes.length;start+=blockSize)await file.slice(start,start+8).text();
  const afterScan=calls.length;
  assert.equal(await file.slice(blockSize-3,blockSize+4).text(),'AAABBBB');
  assert.equal(await file.slice(bytes.length-5,bytes.length).text(),'EEEEE');
  assert.equal(calls.length,afterScan);
});

test('remote XDATCAR indexes without streaming coordinates and seeks using the latest cell', async () => {
  const header = cell => '铜\r\n1\r\n'+cell+' 0 0\r\n0 2 0\r\n0 0 2\r\nCu\r\n1\r\n';
  const frame = step => 'Direct configuration= '+step+'\r\n0.5 0 0\r\n';
  const chunks = [header(2),frame(2),header(6),frame(1),frame(2)].map(part=>Buffer.from(part));
  const bytes = Buffer.concat(chunks);
  const [a,b,c,d] = chunks.map((_,i)=>chunks.slice(0,i+1).reduce((n,part)=>n+part.length,0));
  const origin = 'http://localhost';
  const requests = [];
  const context = vm.createContext({
    URL, setTimeout, location:{origin},
    async fetch(url) {
      const params = url.searchParams;
      const offset = Number(params.get('offset'));
      const length = Number(params.get('length'));
      requests.push({offset,length,index:params.has('index'),snapshot:params.get('snapshot')});
      if(!params.has('index'))return new Response(bytes.subarray(offset,offset+length),{
        headers:{'X-Trajectory-Size':String(bytes.length),'X-Trajectory-Snapshot':'frozen'},
      });
      const first = params.get('first') === 'true';
      return Response.json({
        snapshot:'frozen', size:bytes.length, headerOffset:first?0:b,
        spans:first?[[a,b,0,a,2]]:[[c,d,b,c,1],[d,bytes.length,b,c,2]],
        nextOffset:first?b:bytes.length, text:first?bytes.subarray(0,b).toString():null,
      });
    },
  });
  for(const path of ['parser.js','trajectory-store.js','browser-trajectory.js']) {
    vm.runInContext(readFileSync(new URL(path, viewer), 'utf8'),context);
  }
  const adapter=vm.runInContext("StructureBrowserTrajectory.open({name:'dynamics.xdatcar',url:'/api/file-browser/trajectory'})",context);
  const store=await adapter.openIndexed();
  assert.equal((await store.get(0)).frame.atoms[0].x,1);
  assert.equal(await store.findIonicStep(2),2);
  assert.equal(store.count,3);
  assert.equal(requests.length,2,'indexing uses only JSON requests');
  await store.prefetch(0,1);
  for(const index of [2,1]) {
    const {frame:parsed,text} = await store.get(index);
    assert.equal(parsed.atoms[0].x,3);
    assert.ok(text.startsWith(header(6)));
  }
  assert.equal(requests.filter(call=>!call.index && call.offset===b).length,1);
  assert.ok(requests.slice(1).every(call=>call.snapshot==='frozen'));
});

for (const afterFirst of [false,true]) {
  test(`XDATCAR keeps the snapshot when a large frame appears ${afterFirst?'after indexing starts':'at file open'}`, async () => {
    const header = cell => `Cu\n1\n${cell} 0 0\n0 2 0\n0 0 2\nCu\n1\n`;
    const frame = (step, padding='') => `Direct configuration= ${step}\n0.5 0 0${padding}\n`;
    const indexed = afterFirst ? header(2)+frame(2) : '';
    const tail='Direct configuration= 3\n'+(afterFirst?'0 0':'');
    const bytes = Buffer.from(indexed+header(6)+frame(1, ' '.repeat(8*1024**2))+frame(2)+tail);
    const requests = [];
    const context = vm.createContext({
      URL, Blob, TextDecoder, location:{origin:'http://localhost'},
      async fetch(url) {
        const query=url.searchParams;
        const start=Number(query.get('offset')), length=Number(query.get('length'));
        assert.equal(query.get('snapshot'), requests.length ? 'frozen' : null);
        requests.push({start,length,index:query.has('index')});
        if (!query.has('index')) return new Response(bytes.subarray(start,start+length),{
          headers:{'X-Trajectory-Size':String(bytes.length),'X-Trajectory-Snapshot':'frozen'},
        });
        const batch={snapshot:'frozen',size:bytes.length,nextOffset:indexed.length,headerOffset:0};
        if (afterFirst && query.get('first')==='true') {
          return Response.json({...batch,spans:[[header(2).length,indexed.length,0,header(2).length,2]],text:indexed});
        }
        return Response.json({...batch,spans:[],rangeFallback:true});
      },
    });
    for (const path of ['parser.js','trajectory-store.js','browser-trajectory.js']) {
      vm.runInContext(readFileSync(new URL(path, viewer), 'utf8'),context);
    }
    const adapter=vm.runInContext("StructureBrowserTrajectory.open({name:'XDATCAR',url:'/api/file-browser/trajectory'})",context);
    const store=await adapter.openIndexed();
    assert.equal((await store.get(0)).frame.atoms[0].x,afterFirst?1:3);
    assert.equal(await store.findIonicStep(2),afterFirst?2:1);
    assert.equal(store.source.incompleteTail,true);
    for (const index of [afterFirst?1:0,store.count-1]) {
      assert.equal((await store.get(index)).frame.atoms[0].x,3);
    }
    assert.equal(requests.filter(request=>request.index).length,afterFirst?2:1);
    assert.ok(requests.filter(request=>!request.index).length>=5);
    assert.ok(requests.filter(request=>!request.index).every(request=>request.length<=2*1024**2));
  });
}

test('explicit 5× speed samples five trajectory steps per tick at a 60 fps target', async () => {
  const app=readFileSync(new URL('app.js', viewer),'utf8');
  const visited=[];
  let tick, now=0;
  const context=vm.createContext({
    timer:null, viewVisible:true, doc:{count:100}, frameIndex:0,
    streamComplete:true, playbackGeneration:0, playback:{fps:60,speed:5,step:2,loop:true},
    performance:{now:()=>now}, requestAnimationFrame:callback=>{tick=callback;return 1;},
    displayPlayback(){},
    async go(index){visited.push(index);context.frameIndex=index;},
  });
  vm.runInContext(app.slice(app.indexOf('function startPlayback('),app.indexOf('$("play").onclick')),context);
  context.startPlayback();
  await tick(now=17);
  await tick(now=34);
  await tick(now=51);
  assert.deepEqual(visited,[10,20,30]);
});
