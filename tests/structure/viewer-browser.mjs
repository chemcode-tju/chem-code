// Optional browser regression. Playwright and Chrome are development tools only.
// Every request is routed in memory. No Chem Code server, credentials or user files are used.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import {gzipSync} from 'node:zlib';

const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const url='http://viewer.test/structures';
const web=new URL('../../frontend/',import.meta.url);

async function serve(route){
 const target=new URL(route.request().url());
 if(target.origin!==new URL(url).origin)return route.abort();
 if(target.pathname==='/')return route.fulfill({contentType:'text/html',body:'<iframe style="width:100%;height:92vh" src="/structures?embed=1"></iframe>'});
 const asset=target.pathname==='/structures'?'viewers/structure/index.html':target.pathname.replace('/assets/','');
 if(!/^[a-zA-Z0-9_/.-]+$/.test(asset)||asset.includes('..')||asset.toLowerCase().split('/').includes('archive'))return route.abort();
 const file=new URL(asset,web);
 if(!file.href.startsWith(web.href)||!fs.existsSync(file))return route.abort();
 const contentType=/\.m?js$/.test(asset)?'application/javascript':undefined;
 return route.fulfill({body:fs.readFileSync(file),contentType:contentType||({'html':'text/html','css':'text/css','svg':'image/svg+xml'})[asset.split('.').at(-1)]});
}

const fixture=(name,text)=>({name,mimeType:'application/octet-stream',buffer:Buffer.from(text)});
const trajectory=Array.from({length:16},(_,i)=>'3\nLattice="8 0 0 0 8 0 0 0 8" Properties=species:S:1:pos:R:3:forces:R:3:charge:R:1 energy='+(-10+i/10)+'\nO 3 3 3 0.1 0 0 -0.8\nH '+(4-i/20)+' 3 3 0 0.2 0 0.4\nH 3 4 3.6 0 0 0.3 0.4\n').join('');
const poscar=['tilted test','1','2 0 0','1 2 0','0 0 3','Cu','1','Selective dynamics','Direct','.25 .5 .75 T T F',''].join('\n')+'\n';
const grid=poscar+'2 2 2\n0 12 24 36 48\n6.0D+1 72 84\n';
const pdb=[
  'ATOM      1  N   GLY A   1       0.000   0.000   0.000  1.00  5.00           N  ',
  'ATOM      2  CA  GLY A   1       1.450   0.000   0.000  1.00  5.00           C  ',
  'ATOM      3  C   GLY A   1       2.010   1.400   0.000  1.00  5.00           C  ',
  'ATOM      4  O   GLY A   1       2.460   1.900   1.020  1.00  5.00           O  ',
  'ATOM      5  N   ALA A   2       2.100   2.040  -1.000  1.00  5.00           N  ',
  'ATOM      6  CA  ALA A   2       2.600   3.410  -1.110  1.00  5.00           C  ',
  'ATOM      7  C   ALA A   2       4.120   3.500  -1.040  1.00  5.00           C  ',
  'ATOM      8  O   ALA A   2       4.520   4.650  -1.010  1.00  5.00           O  ',
  'ATOM      9  CB  ALA A   2       1.970   4.230  -2.150  1.00  5.00           C  ',
  'HETATM   10 ZN    ZN A 101       7.000   6.000   5.000  1.00  5.00          ZN  ',
  'HETATM   11  O   HOH A 102       9.000   7.000   6.000  1.00  5.00           O  '
].join('\n');
const xtcSample=require('./fixtures/xtc-reference.json').fixtures[0];
const xtc=Buffer.concat(xtcSample.frames.map(item=>Buffer.from(item.data,'base64')));
const gro='water\n6\n'+Array.from({length:6},(_,i)=>'    1MOL      C'+String(i+1).padStart(5)+'   0.100   0.200   0.300').join('\n')+'\n2 3 4\n';
async function download(page,selector){
 const [item]=await Promise.all([page.waitForEvent('download'),page.click(selector)]);
 const file=await item.path();
 return {name:item.suggestedFilename(),bytes:fs.readFileSync(file)};
}
async function checkStructure(page,name){
 await page.waitForFunction(name=>document.querySelector('#filename').textContent===name||document.querySelector('#status').classList.contains('loading-grid')===false&&!document.querySelector('#status').hidden,name);
 await page.waitForFunction(()=>!document.querySelector('#status').classList.contains('loading-grid'));
 const error=await page.locator('#status').textContent();assert.equal(error,'',name+': '+error);
 assert.equal(await page.locator('#filename').textContent(),name);
 await page.waitForFunction(()=>typeof doc==='object'&&!!doc&&doc.complete&&streamComplete);
}
async function local(page){
 await page.goto(url);await page.waitForSelector('#open-empty');
 const open=async(name,text)=>{await page.setInputFiles('#file-picker',fixture(name,text));await checkStructure(page,name);};
 const click=selector=>page.click(selector);
 await open('water.extxyz',trajectory);
 assert.equal(await page.locator('#frame-total').textContent(),'16');
 assert.equal(await page.evaluate(()=>views.panes.filter(pane=>pane.ready).length),1);
 const canvas=await page.locator('.viewport:not([hidden]) .view-canvas').boundingBox();
 await page.keyboard.down('Shift');
 await page.mouse.move(canvas.x+canvas.width*.25,canvas.y+canvas.height*.25);
 await page.mouse.down();
 await page.mouse.move(canvas.x+canvas.width*.75,canvas.y+canvas.height*.75,{steps:6});
 await page.mouse.up();await page.keyboard.up('Shift');
 assert.equal(await page.evaluate(()=>selection.length),3);
 await click('#clear-selection');
 await click('#next');await page.waitForFunction(()=>frameIndex===1);assert.equal(await page.inputValue('#frame-number'),'2');
 await page.keyboard.press('ArrowRight');
 await page.waitForFunction(()=>frameIndex===2);assert.equal(await page.inputValue('#frame-number'),'3');
 await click('#trajectory-toggle');assert.equal(await page.locator('#trajectory-toggle').getAttribute('aria-expanded'),'false');
 await click('#trajectory-toggle');
 await click('#play');await page.waitForFunction(()=>frameIndex!==2);await click('#play');
 await page.locator('#frame-number').fill('11');await page.keyboard.press('Enter');
 await page.waitForFunction(()=>frameIndex===10);assert.equal(await page.inputValue('#frame-number'),'11');
 await click('#first');await page.waitForFunction(()=>frameIndex===0);
 await click('#view-menu>summary');await click('#cell-repeat>summary');await click('[data-repeat="221"]');
 await page.waitForFunction(()=>views.images?.total===4);
 assert.equal(await page.evaluate(()=>frameData.atoms.length),3);
 await click('[data-repeat="111"]');await page.keyboard.press('Escape');
 await click('#more-tools');
 for(const [layout,count] of [['dual',2],['quad',4],['single',1]]){
   await page.selectOption('#layout',layout);
   assert.equal(await page.locator('.viewport:not([hidden])').count(),count);
 }
 await page.keyboard.press('Escape');
 console.log('pass playback, single step, folding, 2x2x1, dual/quad');
 await click('#inspector-toggle');await click('#workbench-tab');
 await page.selectOption('#lab-color','charge');
 await click('[data-lab=plot]');await page.selectOption('#lab-field','charge');
 await click('#lab-run');await page.waitForFunction(()=>document.querySelector('#lab-plot').innerText.includes('16 帧样本'));
 for(const name of ['paths','surface','compare','slice','map']){
   await click(`[data-lab="${name}"]`);
   assert(await page.locator('#lab-'+name).isVisible());
 }
 await click('#inspector-close');
 await click('#export-menu>summary');
 const {bytes}=await download(page,'#source-download');assert.equal(bytes.toString(),trajectory);
 await click('#export-menu>summary');await click('#structure-export');
 let exported=await download(page,'#structure-save');
 assert.match(exported.bytes.toString(),/charge:R:1/);
 await page.evaluate(()=>document.querySelector('#snapshot-dpi').value='96');
 await click('#export-menu>summary');await click('#snapshot');
 await page.waitForFunction(()=>!document.querySelector('#snapshot-save').disabled);
 for(const [format,prefix] of [['png','89504e47'],['jpeg','ffd8ff'],['pdf','25504446']]){
  await page.selectOption('#snapshot-format',format);
  await page.waitForFunction(()=>!document.querySelector('#snapshot-save').disabled);
  exported=await download(page,'#snapshot-save');
  assert(exported.bytes.toString('hex').startsWith(prefix));
 }
 await click('#snapshot-close');
 const afterSnapshot=await page.evaluate(()=>({
   memory:!!snapshotData,preview:document.querySelector('#snapshot-preview').hasAttribute('src'),
   canvas:!!document.querySelector('.export-canvas'),
 }));
 // Deliberately fail a browser encoder once and ensure retry uses a fresh canvas.
 await page.evaluate(()=>{
   const encode=HTMLCanvasElement.prototype.toBlob;
   HTMLCanvasElement.prototype.toBlob=function(callback){
     HTMLCanvasElement.prototype.toBlob=encode;
     queueMicrotask(()=>callback(null));
   };
 });
 await click('#export-menu>summary');await click('#snapshot');
 await page.waitForFunction(()=>document.querySelector('#snapshot-result').textContent.includes('无法编码快照'));
 assert.equal(await page.locator('#snapshot-save').isDisabled(),true);
 assert.equal(await page.locator('.export-canvas').count(),0);
 await page.selectOption('#snapshot-format','png');
 await page.waitForFunction(()=>!document.querySelector('#snapshot-save').disabled);
 await click('#snapshot-close');
 console.log('pass analysis, source, extxyz, png, jpeg, pdf download');
 await click('#export-menu>summary');await click('#animation-export');
 await page.locator('#animation-end').fill('999');await click('#animation-save');
 assert.match(await page.locator('#animation-result').textContent(),/帧范围/);
 await page.locator('#animation-end').fill('16');await page.selectOption('#animation-edge','720');
 await page.evaluate(()=>{
   document.querySelector('#animation-save').click();
   if(!document.querySelector('#animation-fields').disabled)throw Error('Animation export did not start');
   document.querySelector('#animation-close').click();
 });await page.waitForFunction(()=>!document.querySelector('#animation-fields').disabled);
 assert.match(await page.locator('#animation-result').textContent(),/已取消/);
 await page.locator('#animation-end').fill('6');await page.locator('#animation-stride').fill('2');
 const animation=await download(page,'#animation-save');
 assert.match(animation.name,/\.apng$/);
 assert.equal(animation.bytes.readUint32BE(animation.bytes.indexOf('acTL')+4),3);
 assert.equal(await page.inputValue('#frame-number'),'1');await click('#animation-close');
 console.log('pass animation invalid range, cancel, stride, frozen mappings, APNG download');
 await click('#file-menu>summary');await click('#source-toggle');
 assert((await page.inputValue('#source')).includes('charge:R:1'));
 await open('POSCAR',poscar);
 const afterReplacement=await page.evaluate(()=>({
   sourceBytes:document.querySelector('#source').value.length,
   canvas:!!document.querySelector('.export-canvas'),
 }));
 assert.deepEqual({afterSnapshot,afterReplacement},{
    afterSnapshot:{memory:false,preview:false,canvas:false},afterReplacement:{sourceBytes:0,canvas:false},
 });
 await click('#export-menu>summary');await click('#structure-export');await page.selectOption('#structure-format','vasp');
 exported=await download(page,'#structure-save');assert.match(exported.bytes.toString(),/T T F/);
 await open('CHGCAR',grid);assert.equal(await page.evaluate(()=>frameData.volume.blocks[0].integral),42);
 await open('protein.pdb',pdb);assert.equal(await page.evaluate(()=>!!frameData.protein),true);
 await open('water.extxyz.gz',gzipSync(trajectory));
 assert.equal(await page.locator('#frame-total').textContent(),'16');
 await page.setInputFiles('#file-picker',fixture('md.xtc',xtc));await page.waitForSelector('#topology-dialog');
 await page.setInputFiles('#topology-picker',fixture('topology.gro',gro));await checkStructure(page,'md.xtc');
 assert.equal(await page.locator('#frame-total').textContent(),'3');
 console.log('pass POSCAR selective flags, CHGCAR, PDB, gzip, local XTC+GRO');
 await click('#interface-settings>summary');
 await page.selectOption('#theme-mode','dark');
 await page.selectOption('#theme-size','18');await page.selectOption('#language','en');
 await page.keyboard.press('Escape');
 assert.equal(await page.evaluate(()=>document.documentElement.dataset.theme),'dark');
 assert.equal(await page.evaluate(()=>document.documentElement.lang),'en');
 assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--reading-size').trim()),'18px');
 for(const [width,height] of [[1024,750],[768,740],[390,750],[320,630]]){
  await page.setViewportSize({width,height});
  await page.waitForFunction(()=>document.querySelector('#stage').clientWidth>0);
  const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  assert(overflow<=1,'overflow '+width+': '+overflow);
 }
}


async function touch(page){
 await page.goto(url);
 await page.setInputFiles('#file-picker',fixture('touch.extxyz',trajectory));
 await checkStructure(page,'touch.extxyz');
 for(const width of [320,390,414,460,485,541,640,768]){
   await page.setViewportSize({width,height:690});
   const boxes=await page.evaluate(()=>{
     const rect=selector=>document.querySelector(selector).getBoundingClientRect().toJSON();
     return ['#mode-menu > summary','#previous','#play','#next','#more-tools','#trajectory-toggle','#timeline',
             '#bottom-toolbar','.viewport:not([hidden]) .axis-gizmo'].map(rect);
   });
   const [rotate,previous,play,next,layout,collapse,timeline,bar,axes]=boxes;
   assert(bar.left>=0&&bar.right<=width,'Toolbar fits '+width);
   assert(rotate.right<=previous.left&&previous.right<=play.left&&play.right<=next.left,'Playback fits '+width);
   assert(next.right<=layout.left&&layout.right<=collapse.left,'View actions fit '+width);
   assert(timeline.width>100&&timeline.top>=play.bottom,'Scrubber fits '+width);
   assert(axes.bottom<=bar.top,'Axes clear the player '+width);
 }
 await page.setViewportSize({width:320,height:690});
 await page.locator('#trajectory-toggle').tap();
 assert(!await page.locator('#timeline').isVisible());
 await page.locator('#trajectory-toggle').tap();
 await page.locator('#more-tools').tap();
 await page.locator('#compact-inspector').tap();
 await page.locator('#workbench-tab').tap();
 assert(await page.locator('#lab-map').isVisible());
 console.log('pass 320–768px touch transport, fold and compact inspector');
}

async function embedded(page){
 const base=new URL(url).origin;
 const requests=[],snapshot='1:0123456789abcdef01234567:0123456789abcdef01234567';
 const dump=steps=>steps.map(i=>`ITEM: TIMESTEP\n${i}\nITEM: NUMBER OF ATOMS\n2\nITEM: BOX BOUNDS pp ff pp\n-2 8\n-3 17\n4 34\nITEM: ATOMS id element xs ys zs\n2 O .5 .5 .5\n1 Cu 0 0 0\n`).join('');
 const samples={'sim/top.gro':Buffer.from(gro),'sim/run.xtc':xtc,'sim/water.xyz.gz':gzipSync(trajectory),'sim/CHGCAR':Buffer.from(grid),'sim/run.dump.gz':gzipSync(dump([0,50,100]))};
 await page.route('**/api/file-browser/trajectory?*',async route=>{
   const query=new URL(route.request().url()).searchParams;
   const name=query.get('path'),data=samples[name],start=Number(query.get('offset')),length=Number(query.get('length'));
   requests.push([name,start,length]);
   if(name==='sim/denied.pdb')return route.fulfill({status:401,json:{error:{message:'synthetic login expired'}}});
   assert(data,'Unexpected file '+name);assert.equal(query.get('source'),'workspace');assert.equal(query.get('session'),'synthetic');
   assert(length<=8*1024*1024);assert(!query.has('index'));
   if(start)assert.equal(query.get('snapshot'),snapshot);
   return route.fulfill({status:200,body:data.subarray(start,start+length),headers:{'X-Trajectory-Size':String(data.length),'X-Trajectory-Snapshot':snapshot}});
 });
 await page.addInitScript(()=>{window.messages=[];window.addEventListener('message',event=>{if(event.source===document.querySelector('iframe')?.contentWindow&&event.origin===location.origin)window.messages.push(event.data);});});
 await page.goto(base+'/');
 const frame=page.frames().find(item=>item.url().includes('embed=1'));
 const receive=async(type,id)=>{
  await page.waitForFunction(([type,id])=>window.messages.some(m=>m.type===type&&m.requestId===id),[type,id]);
  return page.evaluate(([type,id])=>window.messages.find(m=>m.type===type&&m.requestId===id),[type,id]);
 };
 const send=payload=>page.evaluate(payload=>{
  const asFile=item=>new File([item.text],item.name);
  if(payload.files){payload.files=payload.files.map(asFile);payload.file=payload.files[0];}
  else if(payload.file)payload.file=asFile(payload.file);
  document.querySelector('iframe').contentWindow.postMessage(payload,location.origin);
 },payload);
 const open=(requestId,payload)=>send({type:'chem:open-structure',requestId,...payload});
 const remote=(requestId,name,options={})=>open(requestId,{trajectory:{name,url:'/api/file-browser/trajectory?source=workspace&session=synthetic&path=sim/'+encodeURIComponent(name),...options}});
 await receive('chem:viewer-ready',undefined);
 const images=[0,.1,.2].map((x,i)=>({name:'image-'+i+'.vasp',text:poscar.replace('.25 .5',x+' .5')}));
 await open(1,{sequence:true,name:'NEB synthetic',files:images,selection:{frameIndex:2}});
 let loaded=await receive('chem:viewer-loaded',1);
 assert.equal(loaded.frameCount,3);assert.equal(loaded.frameIndex,2);
 await send({type:'chem:seek-structure',requestId:1,navigationId:5,selection:{frameIndex:1}});
 const sought=await receive('chem:viewer-frame',1);assert.equal(sought.frameIndex,1);assert.equal(sought.navigationId,5);
 assert.equal(await frame.evaluate(()=>originalPick),null);
 const xdatcar='restart\n1\n3 0 0\n0 3 0\n0 0 3\nCu\n1\n'+[1,2,1,2,3].map((step,i)=>'Direct configuration= '+step+'\n0 0 '+(i/10)+'\n').join('');
 await open(2,{file:{name:'XDATCAR',text:xdatcar},selection:{ionicStep:2}});
 loaded=await receive('chem:viewer-loaded',2);assert.equal(loaded.ionicStep,2);assert.equal(loaded.frameIndex,3);
 await open(3,{file:{name:'XDATCAR',text:xdatcar},selection:{ionicStep:99}});
 const error=await receive('chem:viewer-error',3);assert.match(error.message,/99/);
 assert.equal(await frame.evaluate(()=>frameIndex),3,'failed opens keep the previous document');
 await open(4,{file:{name:'sample.dump',text:dump([0,15,30,45])},selection:{simulationStep:29}});
 loaded=await receive('chem:viewer-loaded',4);assert.equal(loaded.simulationStep,30);
 await frame.click('#play');
 await send({type:'chem:viewer-visibility',visible:false});
 await frame.waitForFunction(()=>timer===null&&!viewVisible&&resumeWhenVisible);
 await send({type:'chem:viewer-visibility',visible:true});
 await frame.waitForFunction(()=>timer!==null&&viewVisible&&!resumeWhenVisible);
 await frame.click('#play');
 console.log('pass embedded NEB image order, restart step, failed open rollback, MD step and visibility');
 await remote(5,'run.xtc',{topologies:['top.gro']});
 await frame.waitForSelector('#topology-dialog');
 assert.equal(requests.length,0,'No implicit trajectory or topology read before confirmation');
 await frame.click('#topology-open');
 await receive('chem:viewer-loaded',5);await checkStructure(frame,'run.xtc');
 assert.equal(await frame.locator('#frame-total').textContent(),'3');
 assert.deepEqual(requests.map(item=>item[0]),['sim/run.xtc','sim/top.gro']);
 await remote(6,'water.xyz.gz');await receive('chem:viewer-loaded',6);await checkStructure(frame,'water.xyz.gz');
 assert.equal(await frame.locator('#frame-total').textContent(),'16');
 await frame.click('#export-menu>summary');
 const [download]=await Promise.all([page.waitForEvent('download'),frame.click('#source-download')]);
 assert.deepEqual(fs.readFileSync(await download.path()),samples['sim/water.xyz.gz']);
 await remote(7,'CHGCAR');await receive('chem:viewer-loaded',7);
 assert.equal(await frame.evaluate(()=>frameData.volume.blocks[0].integral),42);
 await remote(8,'run.dump.gz');await receive('chem:viewer-loaded',8);await checkStructure(frame,'run.dump.gz');
 assert.equal(await frame.locator('#frame-total').textContent(),'3');
 await remote(9,'denied.pdb');assert.match((await receive('chem:viewer-error',9)).message,/login expired/);
 await open(10,{trajectory:{name:'bad.pdb',url:'https://untrusted.invalid/api/file-browser/trajectory?path=bad.pdb'}});
 assert.match((await receive('chem:viewer-error',10)).message,/地址无效/);
 // A refused replacement must not abort the preceding source's range reader.
 await frame.click('#export-menu>summary');
 const [afterError]=await Promise.all([page.waitForEvent('download'),frame.click('#source-download')]);
 assert.deepEqual(fs.readFileSync(await afterError.path()),samples['sim/run.dump.gz']);
 console.log('pass embedded XTC + topology, gzip, exact source bytes, grid, dump, auth and origin');

 const frames=Array.from({length:7},(_,i)=>'1\nstep '+i+'\nC '+i+' 0 0\n');
 const blob=Buffer.from(frames.join('')+'1\npartial\nC ');
 let offset=0,release;
 const spans=frames.map(text=>[offset,offset+=text.length]);
 const held=new Promise(resolve=>{release=resolve;});
 const reads=[];
 await page.route('**/api/file-browser/trajectory?*',async route=>{
   const query=new URL(route.request().url()).searchParams;
   assert.equal(query.get('path'),'sim/seek.xyz');
   const start=Number(query.get('offset')),length=Number(query.get('length'));
   if(query.has('index')){
     const first=query.get('first')==='true';
     return route.fulfill({json:{snapshot,size:blob.length,spans:first?[spans[0]]:spans.slice(1),
       nextOffset:first?spans[0][1]:blob.length,text:first?frames[0]:null,incompleteTail:!first}});
   }
   assert.equal(query.get('snapshot'),snapshot);
   reads.push(start);
   if(start===spans[1][0]){
     await held;
     return route.fulfill({status:409,json:{error:{message:'obsolete frame failure'}}});
   }
   return route.fulfill({body:blob.subarray(start,start+length),headers:{
      'X-Trajectory-Snapshot':snapshot,'X-Trajectory-Size':String(blob.length),
   }});
 });
 await remote(11,'seek.xyz');loaded=await receive('chem:viewer-loaded',11);await checkStructure(frame,'seek.xyz');
 assert.equal(loaded.framesIndexed,1);assert.equal(loaded.totalFrames,null);
 assert.equal(loaded.indexComplete,false);assert.equal(loaded.indexWarning,undefined);
 assert.equal(await frame.textContent('#frame-total'),'7*');
 assert.match(await frame.getAttribute('#frame-total','title'),/不完整/);
 assert.equal(await frame.locator('#trajectory-warning').evaluate(node=>node.hidden),false);
 assert.deepEqual(reads,[],'building the index must not fetch unrequested coordinates');
 try{
   const started=page.waitForRequest(request=>request.url().includes('trajectory?')&&!new URL(request.url()).searchParams.has('index'));
   await frame.click('#next');await started;
   await frame.click('#last');
 }finally{release();}
 await frame.waitForFunction(()=>frameIndex===6&&navigationTask===null);
 const position=await receive('chem:viewer-position',11);
 assert.equal(position.indexComplete,true);assert.equal(position.totalFrames,7);
 assert.match(position.indexWarning,/incomplete/i);
 assert.deepEqual(reads,[spans[1][0],spans[6][0]]);
 assert.equal(await frame.evaluate(()=>frameData.atoms[0].x),6);
 assert.equal(await frame.textContent('#status'),'');

 let finishConversion;
 const blocked=new Promise(resolve=>{finishConversion=resolve;});
 await page.route('**/structures/convert?*',async route=>{
   await blocked;return route.fulfill({status:500,json:{error:{message:'obsolete conversion failure'}}});
 });
 await frame.evaluate(()=>{
   const original=window.fetch;
   window.fetch=(path,options)=>{
     if(String(path).startsWith('/structures/convert?'))window.convertSignal=options.signal;
     return original(path,options);
   };
   window.priorStore=doc;
 });
 try{
   const started=page.waitForRequest('**/structures/convert?*');
   await open(12,{file:{name:'slow.cif',text:'data_crystal\n_cell_length_a 3\n'}});
   await started;
   await open(13,{file:{name:'fresh.xyz',text:trajectory}});
   await receive('chem:viewer-loaded',13);await checkStructure(frame,'fresh.xyz');
   assert.equal(await frame.getAttribute('#frame-total','title'),'');
   assert.equal(await frame.locator('#trajectory-warning').evaluate(node=>node.hidden),true);
   assert.deepEqual(await frame.evaluate(()=>[window.convertSignal?.aborted,window.priorStore.disposed,window.priorStore.bytes]),[true,true,0]);
 }finally{finishConversion();}
 assert.equal(await page.evaluate(()=>window.messages.some(m=>m.requestId===12)),false);
 console.log('pass delayed 409 during rapid frame clicks, bounded seeks, conversion abort and old store disposal');
}



async function jobMonitor(page) {
 const html=fs.readFileSync(new URL('index.html',web),'utf8');
 const queue=html.match(/<main [^>]*id="queue-page"[^>]*>[\s\S]*?<\/main>/)[0].replace(' hidden>','>');
 const dialog=html.match(/<dialog id="monitor-preferences"[\s\S]*?<\/dialog>/)[0];
 const styles=['design/theme','design/styles','design/solid-glass','workspace/compute/job-monitor'].map(name=>'<link rel="stylesheet" href="/assets/'+name+'.css">').join('');
 const module='<script type="module">import {initJobMonitor} from "/assets/workspace/compute/job-monitor.mjs";initJobMonitor(()=>null).show(true);</script>';
 await page.route('**/monitor',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><head>'+styles+'</head><body class="workspace-shell sidebar-collapsed">'+queue+dialog+module+'</body></html>'}));
 await page.route('**/api/job-monitor/hosts',route=>route.fulfill({json:{hosts:[{id:'test-host',name:'Synthetic host'}]}}));
 await page.route('**/api/job-monitor/test-host/jobs?*',route=>route.fulfill({json:{jobs:[{
    id:'42',name:'Synthetic job',submitted:'2026-01-01',directory:'/synthetic',status:'COMPLETED',partition:'test',elapsed:'00:01'
 }]}}));
 const dump=Buffer.from('ITEM: TIMESTEP\n5\nITEM: NUMBER OF ATOMS\n1\nITEM: BOX BOUNDS pp ff pp\n0 5\n0 5\n0 5\nITEM: ATOMS id type x y z\n1 1 2 2 2\n');
 const samples={'final.xtc':xtc,'top.gro':Buffer.from(gro),'run.dump.gz':gzipSync(dump),'run.dump':dump};
 const metadata={name:'control.in',text:'units metal\ndump_modify v element Cu\n'};
 const requested=[],metadataReads=[];
 await page.route('**/api/file-browser/**',route=>{
   const target=new URL(route.request().url()),query=target.searchParams;
   assert.equal(query.get('source'),'job:test-host');assert.equal(query.get('job_id'),'42');
   assert.equal(query.get('submitted'),'2026-01-01');assert.equal(query.get('history'),'false');
   const path=query.get('path');
   if(target.pathname.endsWith('/directory')){
     if(path==='')return route.fulfill({json:{entries:[{name:'sim',kind:'directory'}]}});
     assert.equal(path,'sim');
     const entries=Object.entries(samples).map(([name,data])=>({name,size:data.length,kind:'file'}));
     entries.push({name:'folder.gro',kind:'directory'},{name:'empty.pdb',size:0,kind:'file'},{name:metadata.name,kind:'file',size:metadata.text.length});
     return route.fulfill({json:{entries}});
   }
   if(target.pathname.endsWith('/companions')){
     assert(['sim/run.dump.gz','sim/run.dump'].includes(path));
     metadataReads.push(path);return route.fulfill({json:{companions:[metadata]}});
   }
   assert.equal(target.pathname,'/api/file-browser/trajectory');
   assert(path.startsWith('sim/'));
   const data=samples[path.slice(4)];assert(data,'Unexpected job file '+path);requested.push(path);
   return route.fulfill({body:data,headers:{'X-Trajectory-Size':String(data.length),'X-Trajectory-Snapshot':'synthetic'}});
 });
 await page.goto(new URL('/monitor',url).href);
 await page.click('[data-job]');await page.click('[data-folder="sim"]');
 await page.frameLocator('#job-viewer-frame').locator('#topology-dialog').waitFor();
 const frame=page.frames().find(item=>item.url().includes('embed=1'));
 assert.deepEqual(await frame.locator('#topology-files option').allTextContents(),['top.gro']);
 assert.deepEqual(requested,[]);assert.deepEqual(metadataReads,[]);
 await frame.click('#topology-open');await checkStructure(frame,'final.xtc');
 assert.deepEqual([...new Set(requested)].sort(),['sim/final.xtc','sim/top.gro']);
 for(const name of ['run.dump.gz','run.dump']){
   await page.click('[data-preview="'+name+'"]');await checkStructure(frame,name);
   assert.equal(await frame.evaluate(()=>frameData.atoms[0].elem),'Cu');
   assert.equal(await page.isVisible('#job-companions'),true);
   assert.equal(await page.isVisible('#job-viewer-latest'),name==='run.dump');
 }
 assert.deepEqual(metadataReads,['sim/run.dump.gz','sim/run.dump']);
 console.log('pass job monitor nested topology confirmation, job-scoped reads, gzip dump metadata and tail eligibility');
}

async function chat(page) {
 const base=new URL(url).origin,session='cccccccc-cccc-4ccc-accc-cccccccccccc';
 const first='11111111-1111-4111-a111-111111111111',second='22222222-2222-4222-a222-222222222222';
 const instance={id:'local-builtin',instance_id:'local-builtin',backend:'builtin',model:'test',host_id:'local',enabled:true,name:'Chem Agent'};
 const messages=[{role:'user',content:'Synthetic structures'},{
    role:'assistant',content:'[first.xyz](/api/files/'+first+')\n\n[second.xyz](/api/files/'+second+')',
 }];
 let finish;
 const hold=new Promise(done=>{finish=done;});
 await page.addInitScript(id=>{
   localStorage.setItem('chemistry.session',id);
   const fetch=window.fetch;
   window.fixtureReads=[];
   window.fetch=function(path,options){
     if(/^\/api\/files\//.test(path)||path.endsWith?.('/structure.extxyz'))
       window.fixtureReads.push({path,signal:options?.signal});
     return fetch.call(window,path,options);
   };
 },session);
 await page.route('**/*',async route=>{
   const target=new URL(route.request().url()),path=target.pathname;
   if(target.origin!==base)return route.abort();
   if(path.startsWith('/assets/')||path==='/structures')return route.fallback();
   if(path==='/')return route.fulfill({contentType:'text/html',body:fs.readFileSync(new URL('index.html',web))});
   if(path==='/api/files/'+first){await hold;return route.fulfill({body:'1\nold\nH 0 0 0\n'});}
   if(path==='/api/files/'+second||path.endsWith('/structure.extxyz'))return route.fulfill({body:trajectory});
   const reply=json=>route.fulfill({json});
   if(path==='/auth/status')return reply({enabled:false,user:null});
   if(path==='/health')return reply({model_configured:true,model:'test',agent_backend:'builtin'});
   if(path==='/api/hosting')return reply({hosts:[{id:'local',name:'local',transport:'local',enabled:true}],agents:[instance]});
   if(path.endsWith('/models'))return reply({models:[{id:'test'}],configured:true});
   if(path.endsWith('/approvals'))return reply({approvals:[]});
   if(path.startsWith('/api/agents/'))return reply(instance);
   if(path==='/api/chat/activity')return reply({version:1,running:[]});
   if(path==='/api/chat/attention')return reply({items:[]});
   if(path.startsWith('/api/workspaces/'))return reply({files:[]});
   if(path==='/sessions')return reply([{id:session,title:'Offline fixtures'}]);
   if(path.endsWith('/runs')||path==='/api/projects')return reply([]);
   if(path.endsWith('/chat-requests'))return reply({requests:[],updated_at:'1'});
   if(path.startsWith('/sessions/'))return reply({messages,title:'Offline fixtures',updated_at:'1'});
   return reply({});
 });
 try {
   await page.goto(base);
   const button=name=>page.locator('#conversation a').filter({hasText:name}).locator('xpath=following-sibling::button[1]');
   const firstRequest=page.waitForRequest(base+'/api/files/'+first);
   await button('first.xyz').click();await firstRequest;
   await button('second.xyz').click();
   await page.frameLocator('#structure-viewer-frame').locator('#filename').filter({hasText:'second.xyz'}).waitFor();
   assert.equal(await page.evaluate(()=>window.fixtureReads[0].signal.aborted),true);
   finish();
   const frame=page.frames().find(item=>item.url().includes('embed=1'));
   await checkStructure(frame,'second.xyz');
   await frame.click('#play');
   await frame.waitForFunction(()=>timer!==null);
   await page.click('#inspector-close');
   await page.locator('#structure-viewer-frame').waitFor({state:'hidden'});
   const paused=await frame.waitForFunction(()=>!viewVisible&&timer===null&&!doc.active,null,{timeout:1500,polling:50})
      .then(()=>true,()=>false);
   await page.click('#tools-toggle');
   await frame.waitForFunction(()=>viewVisible&&timer!==null&&doc.active);
   await page.click('[data-close-tab="structure"]');
   const source=await page.locator('#structure-viewer-frame').getAttribute('src');
   assert.deepEqual({paused,source},{paused:true,source:null});
   for(const [data,name] of [
     [{openKind:'job',openId:first,openName:'result.extxyz'},'result.extxyz'],
     [{stepOutput:'relax',parentJob:first},'optimized-step.extxyz'],
   ]){
     await page.evaluate(data=>{
       const control=document.createElement('button');
       Object.assign(control.dataset,data);document.querySelector('#calculation-cards').append(control);
       control.click();control.remove();
     },data);
     await page.frameLocator('#structure-viewer-frame').locator('#filename').filter({hasText:name}).waitFor();
     assert.equal(await page.evaluate(()=>window.fixtureReads.at(-1).signal?.aborted),false);
     await page.click('[data-close-tab="structure"]');
     assert.equal(await page.evaluate(()=>window.fixtureReads.at(-1).signal.aborted),true);
   }
   console.log('pass chat rapid replacement, dock pause/resume and release on tab close');
 } finally { finish(); }
}

const browser=await chromium.launch({channel:'chrome',headless:true,args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
try {
 for(const run of [local,embedded,chat,jobMonitor,touch]){
   const page=await browser.newPage({viewport:{width:1160,height:800},locale:'zh-CN',isMobile:run===touch,hasTouch:run===touch});
   const errors=[];
   page.on('pageerror',error=>errors.push(error.stack));
   page.setDefaultTimeout(15000);
   await page.route('**/*',serve);
   await run(page);
   assert.deepEqual(errors,[]);
   await page.close();
 }
}finally{await browser.close();}
