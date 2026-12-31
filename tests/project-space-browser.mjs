// Optional isolated Chrome integration. Only local web assets and fake project records are served.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

const {chromium}=createRequire(import.meta.url)('playwright');
const web=new URL('../frontend/',import.meta.url);
const site='https://project-space.test';
const output=process.env.PROJECT_SPACE_BROWSER_SCREENSHOTS;
const touch=process.env.PROJECT_SPACE_BROWSER_TOUCH==='1';
const base='/api/projects/model/space';
const type={css:'text/css',mjs:'application/javascript',js:'application/javascript',html:'text/html',svg:'image/svg+xml',woff2:'font/woff2'};
const when=n=>new Date(Date.UTC(2026,11,26,9-n,23,49)).toISOString();
const note={id:'note:saved',kind:'report',title:'势函数初筛 · 验证集复核',body:'# 势函数初筛 · 验证集复核\n\n**数据划分**\n\n保留 Cu(111) 与 Cu(100) 两组结构。',summary:'保留 Cu(111) 与 Cu(100) 两组结构。',
  at:when(2),source:'note',version:2,revision:2,versions:2,group:'note:saved',session_id:null};
const progress={id:'progress:1',kind:'progress',source:'plan',title:'Cu(111) · 表面结构优化',
  summary:'Fmax 0.028 eV/Å · 电子收敛已核对，离子收敛待复核。',status:'completed',session_id:'lead',plan_id:'plan',node_id:'opt',at:when(1)};
const file={id:'output:1',source:'output',kind:'data',size:25000,title:'validation.csv',name:'validation.csv',path:'fit/validation.csv',
  session_id:'worker',group:'validation',version:2,versions:2,at:when(5),url:'/fixture/table2.csv',download_url:'/fixture/table2.csv?download=1'};
const prior={...file,id:'output:2',version:1,size:21504,at:when(8),url:'/fixture/table1.csv',download_url:'/fixture/table1.csv?download=1'};
const pictures=['训练与验证损失','力分量对照','分子动力学 · 势能','吸附能分布'].map((title,i)=>({
  id:'pic:'+i,source:'output',kind:'image',title,at:when(7+i),session_id:'worker',mime:'image/png',name:'plot-'+i+'.png',
  url:'/fixture/plot-'+i+'.png',download_url:'/fixture/plot-'+i+'.png?download=1',size:124568,
}));
const snapshot={
  project:{id:'model',name:'势函数训练',goal:'比较两轮训练的外推误差，保留验证集与日志。',memory:'训练和验证使用同一套单位。',host_id:'local',directory:'/example/Cu',lead_id:'lead'},
  sessions:[{id:'lead',title:'Main',role:'lead'},{id:'worker',title:'训练与验证',role:'worker'},{id:'other',title:'势函数初筛',role:'chat'}],
  items:[progress,{...progress,id:'progress:2',title:'nd3 · #82190',summary:'Slurm COMPLETED · 科学收敛需另行核对',source:'continuation',status:'delivered',at:when(2)},
    {...progress,id:'progress:3',title:'验证集**划分**',source:'message',session_id:'worker',status:'completed',run_id:'r1',plan_id:'',node_id:'',at:when(5),
      body:'验证集**划分**\n\n| 表面 | MAE |\n| :--- | ---: |\n| Cu(100) | 0.053 |\n\n已按构型分组，保留不同覆盖度的独立验证样本。',
      summary:'已按构型分组，保留不同覆盖度的独立验证样本。'},
    {...progress,id:'progress:4',title:'Cu(100) · 力场训练',summary:'nd2 · 运行中，计划评估力和能量误差。',status:'running',at:when(11)},
    note,{...note,id:'note:saved:1',version:1,revision:1,body:'Old version',summary:'Old version',at:when(30)},
    {id:'report:worker',source:'report',kind:'report',title:'Cu slab 误差分析',summary:'能量与力的误差分开汇总。',body:'# 测试报告',at:when(4),status:'completed',session_id:'worker',run_id:'worker-run'},
    {...file,id:'report:pdf',kind:'report',name:'set.pdf',title:'Dataset · 训练集说明.pdf',source:'input',path:'set.pdf',versions:1,version:1,group:'pdf',at:when(14),url:'/fixture/set.pdf'},
    ...pictures,file,prior,{...file,id:'input:structure',source:'input',kind:'structure',title:'Cu100.extxyz',name:'Cu100.extxyz',version:1,versions:1,
        group:'xyz',path:'Cu100.extxyz',url:'/fixture/xyz',at:when(8)},
    {...file,id:'unsafe',title:'<img src=x onerror=alert(1)> '+ 'CO_'.repeat(80),source:'upload',kind:'document',url:'https://blocked.test/unsafe',download_url:'javascript:1',group:'unsafe'},
  ],pins:['output:2'],truncated:false,
};
const directory={items:[{id:'folder:1',kind:'data',source:'directory',title:'energies.dat',path:'logs/energies.dat',size:2127,at:when(13),url:'/fixture/energies.dat'}],
  available:true,truncated:false};
const scope={source:'collection',job_id:'72354',host:'nd2',state:'COMPLETED',session_id:'lead',
  collection_key:'5402f2d5-ac7a-4ba3-9aa8-12db3fe58d02',at:when(0)};
const analysis={...note,...scope,id:'note:collect',group:'report:collect',title:'Cu · 训练误差分析',derived:true,
  body:'## 结果复核\n\nFmax 0.028 eV/Å，需核对验证集。',summary:'Fmax 0.028 eV/Å，需核对验证集。'};
const collection=[
  analysis,{...progress,...scope,id:'note:status',title:'已取回 3 个文件',summary:'本地报告和图表已保存',derived:true},
  {...file,...scope,id:'data:csv'},{...pictures[0],...scope,id:'image:plot',derived:true},
  {...file,...scope,id:'log:tail',kind:'document',truncated:true,title:'train.log',name:'train.log',group:'logs',path:'logs/train.log'},
  {...analysis,id:'note:other',title:'另一个作业',collection_key:'nd3:job',host:'nd3',at:when(2)},
];
const empty={project:{id:'empty',name:'全新项目',host_id:'local',directory:'',lead_id:null},sessions:[],items:[],pins:[],truncated:false};
const writes=[],unexpected=[],errors=[],plots=[],spaceReads=[];
const oldKey='d73b3230-9955-4a48-af68-8b92b2c3a67a';
const oldFile={...file,...scope,collection_key:oldKey,id:'file:old',group:'old-file',at:when(100)};
const oldReport={...analysis,collection_key:oldKey,id:'note:old',group:'old-note',at:when(100),title:'较早的报告'};
let readError=false, directoryError=false, conflict=false, hold=null;
async function serve(route) {
  const request=route.request(), url=new URL(request.url()), path=url.pathname;
  if (url.origin!==site) { unexpected.push(url.origin); return route.abort(); }
  if (path==='/' || path.startsWith('/assets/')) {
    const asset=path==='/'?'index.html':path.slice(8);
    if (!/^[\w/.-]+$/.test(asset) || asset.includes('..') || asset.split('/').includes('archive')) return route.abort();
    const file=new URL(asset,web);
    if (!file.href.startsWith(web.href) || !existsSync(file)) return route.abort();
    const contents=readFileSync(file);
    const body=asset!=='index.html'?contents:contents.toString().replace(/<script[^>]+src="\/assets\/app\.mjs[^"]*"[^>]*><\/script>/,'').replace('auth-checking workspace-shell','workspace-shell');
    return route.fulfill({body,contentType:type[asset.split('.').at(-1)] || 'application/octet-stream'});
  }
  if (path.startsWith('/fixture/plot-')) return route.fulfill({body:plots[Number(path.at(-5))],contentType:'image/png'});
  if (path==='/fixture/table2.csv') {
    const rows=Array.from({length:64},(_,i)=>[i+1,(9+22*Math.exp(-i/11)).toFixed(3),
      i===21?'':(0.048+0.11*Math.exp(-i/8)+Math.sin(i)*0.003).toFixed(4)].join(','));
    return route.fulfill({body:['Epoch,Energy MAE (meV/atom),Force MAE (eV/Å)',...rows].join('\n'),contentType:'text/csv'});
  }
  const reply=(json,status=200)=>route.fulfill({json,status});
  const method=request.method();
  if (path==='/api/projects/empty/space') return reply(empty);
  if (path==='/api/projects/empty/space/directory') return reply({available:false,reason:'请先为项目绑定本机目录。',items:[]});
  if (method==='GET' && path===base) {
    spaceReads.push(url.search);
    if (hold) { const next=hold; hold=null; await next.promise; return reply(next.snapshot); }
    if (url.searchParams.get('collection')===oldKey && snapshot.truncated) {
      return reply({...snapshot,items:[...snapshot.items,oldReport]});
    }
    return readError ? reply({message:'暂时不可用'},503):reply(snapshot);
  }
  if (method==='GET' && path===base+'/directory') return directoryError ? reply({message:'目录错误'},503):reply(directory);
  if (method!=='GET') {
    const data=request.postDataJSON();
    writes.push({method,path,data});
    if (method==='PUT' && path===base+'/pin') {
      snapshot.pins=snapshot.pins.filter(id=>id!==data.item_id);
      if (data.pinned) snapshot.pins.unshift(data.item_id);
      return reply({pins:snapshot.pins});
    }
    if (method==='POST' && path===base+'/notes') {
      const id='note:'+writes.length;
      const created={...data,id,group:id,version:1,versions:1,revision:1,source:'note',at:when(-1)};
      snapshot.items.unshift(created);
      return reply(created,201);
    }
    if (method==='PUT' && path===base+'/notes/note%3Asaved') {
      if (conflict) { conflict=false; return reply({message:'Conflict'},409); }
      const next={...note,...data,version:3,versions:3,revision:3,at:when(-2)};
      snapshot.items=snapshot.items.map(item=>item.id===note.id ? {...item,id:'note:saved:2',versions:3}:item);
      snapshot.items.unshift(next);
      return reply(next);
    }
    if (method==='PUT' && path===base+'/notes/note%3Acollect') {
      const next={...analysis,...data,version:3,versions:3,revision:3,at:when(-2)};
      snapshot.items=snapshot.items.map(item=>item.id===analysis.id ? {...item,id:'note:collect:2',versions:3}:item);
      snapshot.items.unshift(next);
      return reply(next);
    }
  }
  unexpected.push(method+' '+path);
  return reply({},400);
}

const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  const context=await browser.newContext({hasTouch:touch,serviceWorkers:'block',viewport:{width:1440,height:900},locale:'zh-CN'});
  context.setDefaultTimeout(6000);
  await context.route('**/*',serve);
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(String(error)));
  const el=selector=>page.locator(selector);
  const visible=selector=>el(selector).first().waitFor({state:'visible'});
  const hidden=selector=>el(selector).first().waitFor({state:'hidden'});
  const click=selector=>el(selector).first().click();
  const tab=name=>click('#ps-nav [data-ps-tab="'+name+'"]');
  const action=(name,scope='')=>click(scope+' [data-ps-action="'+name+'"]');
  const row=id=>'[data-ps-item="'+id+'"]';
  const open=(id='model',draft=null)=>page.evaluate(([id,draft])=>window.space.open(id,draft),[id,draft]);
  const refresh=()=>page.evaluate(()=>window.space.refresh());
  const capture=async name=>{
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    if (output) await page.screenshot({path:join(output,name+'.png')});
    const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('#project-space,.ps-main,#ps-content,#ps-editor,.ps-entry,.ps-header,.ps-picture,.ps-job-row,#ps-job')]
      .filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1).map(node=>[node.id || node.className,node.scrollWidth-node.clientWidth]));
    assert.deepEqual(overflow,[],name);
  };
  try {
    await page.goto(site);
    const bytes=await page.evaluate(async()=>{
      // Simulated curves only. No model, project records or external image hosts.
      const {createProjectSpace}=await import('/assets/projects/project-space.mjs');
      const {createMarkdownRenderer}=await import('/assets/components/core.mjs');
      const renderer=createMarkdownRenderer(window.markdownit);
      window.events=[];
      const event=(name,item,project)=>window.events.push([name,item.id,!!document.getElementById('project-space').open,project?.id||null]);
      Object.defineProperty(navigator,'clipboard',{value:{writeText:value=>window.copied=value}});
      window.space=createProjectSpace({
        async api(path,options) {
          const response=await fetch(path,options);
          const json=await response.json();
          if (!response.ok) throw Object.assign(Error(json.message),{status:response.status});
          return json;
        },
        toast:text=>window.events.push(['toast',text]),markdown:text=>renderer.render(text),
        source:item=>event('source',item),preview:item=>event('preview',item),
        quote:(item,project)=>event('quote',item,project),upload:project=>event('upload',project),
      });
      return [0,1,2,3].map(index=>{
        const canvas=document.createElement('canvas');
        canvas.width=480;canvas.height=300;
        const ctx=canvas.getContext('2d');
        ctx.fillStyle='#fafafa';ctx.fillRect(0,0,480,300);
        ctx.strokeStyle='#767676';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(46,20);ctx.lineTo(46,254);ctx.lineTo(455,254);ctx.stroke();
        ctx.fillStyle='#383838';ctx.font='16px system-ui';ctx.fillText('Example · '+['Epoch','Reference','Time','Energy'][index],210,285);
        ctx.fillText(['Loss','Force','Energy','Count'][index],54,29);
        ctx.strokeStyle=['#176480','#188c7b','#5347a4','#b15f30'][index];ctx.fillStyle=ctx.strokeStyle;ctx.lineWidth=3;
        ctx.beginPath();
        for(let i=0;i<395;i++){
          const x=i+54;
          if(index===0)ctx.lineTo(x,210-157*Math.exp(-i/70)+Math.sin(i)*3);
          if(index===1)ctx.fillRect(x,238-i*0.52-Math.sin(i*54.1)*9+9*Math.cos(i*72),3,4);
          if(index===2)ctx.lineTo(x,180-80*Math.sin(i/65)+12*Math.sin(i*.89)+8*Math.cos(i*.23));
          if(index===3 && i%14===0)ctx.fillRect(x,250,11,-196*Math.exp(-((i-200)**2)/7400));
        }
        ctx.stroke();
        return canvas.toDataURL().split(',')[1];
      });
    });
    plots.push(...bytes.map(value=>Buffer.from(value,'base64')));
    await open();
    await visible('.ps-overview .ps-timeline');
    await page.waitForFunction(()=>[...document.querySelectorAll('#project-space img')].every(image=>image.complete));
    await capture('overview');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'ps-title');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.psAction),'refresh');
    assert.equal(await page.evaluate(()=>document.activeElement.matches(':focus-visible')),true);
    assert.equal(await el(row(note.id)+' .ps-sample').first().innerText(),'数据划分 保留 Cu(111) 与 Cu(100) 两组结构。');
    assert.equal(await el('.ps-overview .ps-timeline article').count(),3);
    assert.equal(await el(row('progress:3')+' .ps-open strong').innerText(),'验证集划分');
    assert.equal(await el(row('progress:3')+' .ps-sample').innerText(),snapshot.items[2].summary);
    assert.ok((await el('.ps-overview .ps-picture').first().boundingBox()).y<710);
    assert.equal(writes.length,0);
    assert.equal(await el('#ps-nav [data-ps-tab="data"] .ps-count').textContent(),'2');
    await tab('image');
    await capture('gallery');
    await action('read',row('pic:0'));
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['preview','pic:0',true,null]);
    await tab('data');
    await visible(row('output:1'));
    await el(row('output:1')+' select').selectOption('output:2');
    await visible(row('output:2'));
    assert.match(await el(row('output:2')+' a').getAttribute('href'),/table1\.csv/);
    await action('read',row('output:2'));
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['preview','output:2',true,null]);
    await action('read',row('folder:1'));
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['preview','folder:1',true,null]);
    await hidden('#ps-source');
    await click('#ps-filters-toggle');
    await el('#ps-source').selectOption('directory');
    assert.equal(await el('#ps-filters-toggle span').textContent(),'1');
    assert.equal(await el('#ps-content article').count(),1);
    await el('#ps-session').selectOption('worker');
    await visible('.ps-empty');
    await action('clear','.ps-empty');
    await visible(row('output:2'));
    await tab('report');
    await el(row(note.id)).hover();
    await action('pin',row(note.id));
    await visible(row(note.id)+' [data-ps-action="pin"][aria-pressed="true"]');
    assert.deepEqual(writes.at(-1),{path:base+'/pin',method:'PUT',data:{item_id:note.id,pinned:true}});
    await tab('pins');
    assert.equal(await el('#ps-content article').count(),2);
    const trigger=el(row(note.id)+' [data-item-actions]');
    await el(row(note.id)+' .ps-open').click({button:'right'});
    await visible(row(note.id)+' .item-actions');
    assert.equal(await trigger.getAttribute('aria-expanded'),'true');
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    assert.ok(await trigger.evaluate(el=>el===document.activeElement));
    await trigger.press('ArrowDown');
    await action('copy',row(note.id));
    await hidden(row(note.id)+' .item-actions');
    assert.equal(await page.evaluate(()=>window.copied),note.summary);
    await tab('report');
    await el(row(note.id)+' select').selectOption('note:saved:1');
    await visible(row('note:saved:1'));
    assert.equal(await el(row('note:saved:1')+' [data-ps-action="edit"]').count(),0);
    await action('read',row('note:saved:1'));
    assert.match(await el('.ps-reading').innerText(),/Old version/);
    await el('.ps-reading select').selectOption(note.id);
    await action('edit','.ps-reading');
    await el('#ps-body').fill('**0.013 eV/Å** · 训练误差');
    await action('render');
    assert.equal(await el('#ps-rendered strong').innerText(),'0.013 eV/Å');
    await refresh();
    assert.equal(await el('#ps-body').inputValue(),'**0.013 eV/Å** · 训练误差');
    await click('#ps-save');
    await hidden('#ps-editor');
    assert.equal(writes.at(-1).data.revision,2);
    await visible('.ps-reading [data-ps-action="edit"]');
    await action('edit','.ps-reading');
    await el('#ps-body').fill('Unsent draft');
    conflict=true;
    await click('#ps-save');
    await visible('#ps-save-error');
    assert.equal(await el('#ps-save').isDisabled(),true);
    assert.equal(await el('#ps-body').inputValue(),'Unsent draft');
    await action('save-copy');
    await hidden('#ps-editor');
    assert.deepEqual(writes.at(-1).data,{title:note.title,body:'Unsent draft',kind:'report'});
    await action('back');
    await tab('all');
    await el('#ps-search').fill('验证 0.028');
    assert.equal(await el('#ps-content article').count(),0);
    await el('#ps-search').fill('0.028   eV/Å');
    assert.equal(await el('#ps-content article').count(),1);
    await action('source',row(progress.id));
    await hidden('#project-space');
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['source',progress.id,false,null]);
    const draft={kind:'report',session_id:'lead',run_id:'reply',title:'原报告',body:'**原答复**'};
    const count=writes.length;
    await open('model',draft);
    assert.equal(writes.length,count);
    assert.equal(await el('#ps-note-title').inputValue(),draft.title);
    assert.equal(await el('#ps-type').inputValue(),'report');
    await el('#ps-body').fill('修改后的报告');
    await click('#ps-save');
    await hidden('#ps-editor');
    assert.deepEqual(writes.at(-1).data,{...draft,body:'修改后的报告'});
    await action('quote','.ps-reading');
    await hidden('#project-space');
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['quote','note:'+writes.length,false,'model']);
    await open('empty');
    await capture('empty');
    assert.doesNotMatch(await el('#project-space').innerText(),/请先为项目绑定/);
    await tab('data');
    await visible('.ps-empty');
    await tab('overview');
    await action('upload','.ps-empty');
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['upload','empty',true,null]);
    await page.evaluate(()=>window.space.notice('Upload failed',true));
    await visible('#ps-notice.ps-error');
    assert.equal(await el('#ps-notice').innerText(),'Upload failed');
    await action('write','.ps-empty');
    await el('#ps-note-title').fill('未保存记录');
    page.once('dialog',dialog=>dialog.dismiss());
    await page.keyboard.press('Escape');
    await visible('#ps-editor');
    page.once('dialog',dialog=>dialog.accept());
    await page.keyboard.press('Escape');
    await hidden('#project-space');
    directoryError=true;
    await open();
    await visible('#ps-status .ps-error');
    assert.equal(await el('#ps-nav [data-ps-tab="data"] .ps-count').textContent(),'1');
    directoryError=false;
    await action('retry-directory','#ps-status');
    await hidden('#ps-status .ps-error');
    directory.available=false;
    directory.reason='目录读取仍在等待，请检查系统访问提示后刷新。';
    directory.access='waiting';
    await refresh();
    await visible('#ps-status [data-ps-action="retry-directory"]');
    assert.match(await el('#ps-status').innerText(),/系统访问/);
    delete directory.access;
    delete directory.reason;
    directory.available=true;
    await action('retry-directory','#ps-status');
    await hidden('#ps-status [data-ps-action="retry-directory"]');
    readError=true;
    await refresh();
    await visible('#ps-status .ps-error');
    await visible('.ps-overview');
    readError=false;
    // A slow refresh from the old project must not populate a newly opened one.
    let unblock;
    hold={promise:new Promise(resolve=>{unblock=resolve;}),snapshot};
    const started=page.waitForRequest(req=>new URL(req.url()).pathname===base);
    await page.evaluate(()=>{window.delayed=window.space.refresh();});
    await started;
    await open('empty');
    unblock();
    await page.evaluate(()=>window.delayed);
    assert.equal(await el('#ps-name').textContent(),empty.project.name);
    await open();
    await page.setViewportSize({width:768,height:960});
    await capture('tablet');
    await tab('all');
    await capture('tablet-all');
    assert.equal(await el(row('unsafe')+' img,'+row('unsafe')+' a').count(),0);
    await page.setViewportSize({width:390,height:844});
    await tab('overview');
    await capture('phone');
    await tab('image');
    await capture('phone-gallery');
    await page.emulateMedia({colorScheme:'dark'});
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('en');});
    await el('#ps-filters-toggle').click();
    await el('#ps-source').selectOption('output');
    await capture('phone-en');
    await tab('all');
    await capture('phone-list');
    await action('write','.ps-header');
    await el('#ps-note-title').fill('Cu slab');
    await el('#ps-body').fill('Sample **test**');
    await capture('phone-edit');
    page.once('dialog',dialog=>dialog.accept());
    await action('discard');
    await page.setViewportSize({width:1440,height:900});
    await tab('overview');
    await capture('desktop-en');
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('zh-CN');});
    assert.equal(await el('#ps-title').textContent(),'资料空间');
    assert.equal(await el('#ps-name').textContent(),snapshot.project.name);
    await page.evaluate(()=>window.space.reset());
    await hidden('#project-space');
    await page.evaluate(()=>window.space.notice('Upload complete'));
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['toast','Upload complete']);
    // A link from a single report must show the entire matching job, including data and figures.
    snapshot.items.unshift(...collection);
    await open();
    await tab('collections');
    assert.equal(await el('.ps-job-row').count(),2);
    await capture('collections');
    await tab('all');
    await click('#ps-filters-toggle');
    await el('#ps-source').selectOption('collection');
    await el('#ps-search').fill('nd2 #72354 Fmax');
    assert.equal(await el('#ps-content [data-ps-item]').count(),1);
    const beforeScope=spaceReads.length;
    await action('open-job',row(analysis.id));
    await visible('#ps-job');
    assert.equal(spaceReads.length,beforeScope);
    assert.match(await el('#ps-job').innerText(),/nd2 · #72354 · Slurm COMPLETED/);
    assert.equal(await el('#ps-source').inputValue(),'');
    assert.equal(await el('#ps-search').inputValue(),'');
    assert.equal(await el('#ps-content [data-ps-item]').count(),5);
    assert.match(await el('#ps-content').innerText(),/仅日志尾段/);
    assert.doesNotMatch(await el('#ps-content').innerText(),/另一个作业/);
    await capture('job');
    await tab('data');
    assert.equal(await el('#ps-content [data-ps-item]').count(),1);
    await refresh();
    assert.equal(await el('#ps-content [data-ps-item]').count(),1);
    await tab('collections');
    await page.setViewportSize({width:768,height:940});
    await capture('job-tablet');
    await page.setViewportSize({width:390,height:844});
    await capture('job-phone');
    await action('read',row('image:plot'));
    assert.deepEqual(await page.evaluate(()=>window.events.at(-1)),['preview','image:plot',true,null]);
    await el(row(analysis.id)).hover();
    await click(row(analysis.id)+' [data-item-actions]');
    await action('edit',row(analysis.id));
    await visible('#ps-editor [data-ps-action="save-copy"]');
    await el('#ps-body').fill('用户修订 · 0.028 eV/Å');
    await click('#ps-save');
    await hidden('#ps-editor');
    assert.equal(writes.at(-1).path,base+'/notes/note%3Acollect');
    assert.equal(writes.at(-1).data.revision,2);
    await visible('.ps-reading');
    assert.match(await el('.ps-reading').innerText(),/用户修订/);
    await action('edit','.ps-reading');
    await action('save-copy','#ps-editor');
    await hidden('#ps-editor');
    assert.equal(writes.at(-1).method,'POST');
    assert.equal(writes.at(-1).path,base+'/notes');
    assert.equal(writes.at(-1).data.revision,undefined);
    await hidden('#ps-job');
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(()=>window.space.open('model',null,{key:'missing',host:'nd2',job_id:'99'}));
    assert.equal(spaceReads.at(-1),'');
    await visible('.ps-empty');
    assert.equal(await el('#ps-content [data-ps-item]').count(),0);
    await action('clear-job');
    assert.equal(await el('.ps-job-row').count(),2);
    await page.evaluate(()=>window.space.reset());
    // Leave the space open while a new result appears. Editing suspends auto-refresh.
    await page.clock.install();
    await open();
    await tab('data');
    const arrived={...directory.items[0],id:'folder:2',title:'fresh.dat',path:'logs/fresh.dat'};
    directory.items.push(arrived);
    await page.clock.fastForward(31000);
    await visible(row(arrived.id));
    await action('write','.ps-header');
    await el('#ps-body').fill('保留我的草稿');
    directory.items.pop();
    await page.clock.fastForward(31000);
    assert.equal(await el('#ps-body').inputValue(),'保留我的草稿');
    page.once('dialog',dialog=>dialog.accept());
    await action('discard');
    await visible(row(arrived.id));
    await page.clock.fastForward(31000);
    await hidden(row(arrived.id));
    // A project outgrows its normal history limit while viewing a complete job.
    const oldQuery='?collection='+oldKey;
    snapshot.items.unshift(oldFile,oldReport);
    await refresh();
    await tab('collections');
    await click('.ps-job-row'+row(oldFile.id)+',.ps-job-row'+row(oldReport.id));
    await visible(row(oldReport.id));
    snapshot.items=snapshot.items.filter(item=>item.id!==oldReport.id);
    snapshot.truncated=true;
    await refresh();
    assert.deepEqual(spaceReads.slice(-2),['',oldQuery]);
    await visible(row(oldReport.id));
    await action('clear-job');
    await refresh();
    assert.equal(spaceReads.at(-1),'');
    await click('.ps-job-row'+row(oldFile.id));
    await visible(row(oldReport.id));
    assert.equal(spaceReads.at(-1),oldQuery);
    assert.equal(await el('#ps-content [data-ps-item]').count(),2);
    await refresh();
    assert.equal(spaceReads.at(-1),oldQuery);
    oldReport.title='轮询更新较早的报告';
    await page.clock.fastForward(31000);
    await el(row(oldReport.id)).filter({hasText:oldReport.title}).waitFor();
    assert.equal(spaceReads.at(-1),oldQuery);
    // Leave a scoped read in flight while returning to the full list.
    await action('clear-job');
    await refresh();
    let release;
    hold={promise:new Promise(resolve=>{release=resolve;}),snapshot:{
      ...snapshot,project:{...snapshot.project,name:'stale'},items:[oldReport],
    }};
    const staleStarted=page.waitForRequest(req=>req.url()===site+base+oldQuery);
    const staleEnded=page.waitForResponse(res=>res.url()===site+base+oldQuery);
    await click('.ps-job-row'+row(oldFile.id));
    await staleStarted;
    await visible(row(oldFile.id));
    await action('clear-job');
    assert.equal(await el('.ps-job-row').count(),3);
    assert.equal(await el('[data-ps-action="refresh"]').first().isEnabled(),true);
    release();
    await staleEnded;
    await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
    assert.equal(await el('#ps-name').innerText(),snapshot.project.name);
    assert.equal(await el('.ps-job-row').count(),3);
    // Neither obsolete keys nor user-controlled strings are ever sent as a scope.
    await page.evaluate(key=>window.space.open('model',null,{key:key+'&x=1'}),oldKey);
    assert.equal(spaceReads.at(-1),'');
    await visible('.ps-empty');
    await page.evaluate(()=>window.space.reset());
    // A long synthetic report keeps scientific units and normalized heading levels.
    const title='Cu(100) · 势函数验证集误差';
    const table='| 体系 | 能量 MAE (meV/atom) | 力 MAE (eV/Å) |\n| --- | ---: | ---: |\n| Cu(100) | 3.41 | 0.046 |\n| CO / Cu(100) | 5.19 | 0.053 |';
    const sections=['验证集概况','吸附构型','残差分布','力分量对照','分子动力学','偏差来源','下一轮采样'];
    const body=['# '+title,...sections.flatMap((label,i)=>[
      (i===1 ? '### ' : '## ')+label,
      '固定训练集与验证集的划分，分别统计能量与力的平均绝对误差。**按构型分组**，避免相邻帧跨集合。',
      table,
      '这里是演示数据。Slurm 显示 COMPLETED，科学收敛仍需另行核对。'
    ])].join('\n\n');
    const report={...note,id:'note:outline',group:'outline',title,body,version:1,versions:1};
    snapshot.items=[report,progress,...pictures];
    snapshot.truncated=false;
    await open();
    await tab('report');
    await action('read',row(report.id));
    const outline=el('.ps-outline');
    await visible('.ps-outline summary');
    assert.equal(await el('.ps-outline nav button').count(),sections.length);
    assert.equal(await el('.ps-outline button[data-level="1"]').innerText(),sections[1]);
    assert.equal(await el('.ps-paper .markdown h1:visible').count(),0);
    assert.match(await el('.ps-paper .markdown').innerText(),/0\.046/);
    for (const scheme of ['light','dark']) for (const lang of ['zh-CN','en']) {
      await page.emulateMedia({colorScheme:scheme});
      await page.evaluate(async language=>(await import('/assets/components/i18n.mjs')).setLanguage(language),lang);
      for (const width of [1440,768,390]) {
        await page.setViewportSize({width,height:width===390?844:900});
        await capture(`report-${width}-${lang}-${scheme}`);
        assert.equal(await outline.evaluate(item=>item.open),width===1440);
        if (width!==1440) await click('.ps-outline summary');
        await el('.ps-outline nav button').nth(2).click();
        await page.waitForFunction(()=>document.getElementById('ps-content').scrollTop>30);
        assert.equal(await outline.evaluate(item=>item.open),width===1440);
        assert.equal(await page.evaluate(()=>document.activeElement.textContent),sections[2]);
        if (width===1440) {
          await page.waitForFunction(()=>document.querySelector('.ps-outline button[aria-current]')?.textContent==='残差分布');
        }
        await el('#ps-content').evaluate(content=>{content.scrollTop=0;});
      }
    }
    await action('back');
    assert.equal(await el('.ps-outline').count(),0);
    await page.evaluate(()=>window.space.reset());
    // Use the real preview integration instead of the earlier callback spy.
    snapshot.items=[file,...pictures];
    await page.reload();
    await page.evaluate(async()=>{
      const {projectMaterials}=await import('/assets/projects/project-materials.mjs');
      const {createMarkdownRenderer}=await import('/assets/components/core.mjs');
      const renderer=createMarkdownRenderer(window.markdownit);
      window.space=projectMaterials({
        api:path=>fetch(path).then(response=>response.json()),
        markdown:text=>renderer.render(text),toast:message=>{throw Error(message);},
      });
    });
    await open();
    await tab('data');
    await action('read',row(file.id));
    await visible('#material-preview-body .file-preview-table td');
    const previewTabs=el('#material-preview-body .material-table-tabs button');
    assert.equal(await previewTabs.count(),3);
    assert.equal(await el('#material-preview-actions a').getAttribute('download'),file.name);
    await capture('preview-table-phone');
    await previewTabs.nth(2).click();
    await visible('.material-curve svg');
    await el('.material-curve select').last().selectOption('2');
    assert.equal(await el('.material-curve svg circle').count(),63);
    assert.match(await el('.material-curve figcaption').innerText(),/Force MAE \(eV\/Å\)/);
    for (const width of [390,768,1440]) {
      await page.emulateMedia({colorScheme:width===768?'light':'dark'});
      await page.setViewportSize({width,height:width===390?844:900});
      await capture('preview-chart-'+width);
      assert.ok(await el('#material-preview-body').evaluate(body=>body.scrollWidth<=body.clientWidth+1));
    }
    await previewTabs.nth(0).click();
    await visible('#material-preview-body pre');
    await previewTabs.nth(1).click();
    await visible('#material-preview-body .file-preview-table td');
    await capture('preview-table');
    await click('#material-preview-close');
    await tab('image');
    await action('read',row(pictures[0].id));
    await visible('#material-preview-body img');
    await capture('preview-image');
    await el('#material-preview-actions .file-action').press('Enter');
    await visible('#material-preview-body img.actual-size');
    await click('#material-preview-body img.actual-size');
    assert.equal(await el('#material-preview-body img.actual-size').count(),0);
    await page.setViewportSize({width:390,height:844});
    await capture('preview-image-phone');
    if (touch) {
      const targets=await el('#material-preview-actions > *, #material-preview-close, .ps-header button:visible')
        .evaluateAll(nodes=>nodes.filter(node=>node.clientWidth).map(node=>node.getBoundingClientRect())
          .map(({width,height})=>Math.min(width,height)));
      assert.ok(targets.length>=6 && targets.every(size=>size>=44));
    }
    await page.keyboard.press('Escape');
    await el('#project-material-preview').waitFor({state:'hidden'});
    await visible('#project-space');
    await page.evaluate(()=>window.space.reset());
    assert.deepEqual(unexpected,[]);
    assert.deepEqual(errors,[]);
    console.log('Project space browser regression passed.');
  } catch (error) {
    console.error({unexpected,errors});
    if (output) await page.screenshot({path:join(output,'diagnostic.png')});
    throw error;
  }
} finally {
  await browser.close();
}
