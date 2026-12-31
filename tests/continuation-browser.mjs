// Optional browser regression for the integrated monitoring workspace.
// Serve production web assets over an intercepted origin. All responses are local fixtures.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {verifyBatchNotices,verifyBatchReports} from './continuation-report-checks.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');
const web = new URL('../frontend/',import.meta.url);
const origin = 'https://chem-continuation.test';
const screenshots = process.env.CONTINUATION_BROWSER_SCREENSHOTS;
const api = '/api/job-monitor/continuation';
const type = {css:'text/css',mjs:'application/javascript',js:'application/javascript',html:'text/html',svg:'image/svg+xml',woff2:'font/woff2'};
const now = Math.floor(Date.now()/1000);
const lead = randomUUID(), worker = randomUUID(), project = randomUUID(), other = randomUUID();
const instance = {id:'local-builtin',instance_id:'local-builtin',backend:'builtin',model:'test',host_id:'local',enabled:true,name:'Chem Agent'};
const analyst = {id:'local-antigravity',backend:'antigravity',host_id:'local',enabled:true,name:'Antigravity'};
const hosts = ['local','nd2','nd3'].map(id=>({id,name:id,transport:id==='local'?'local':'ssh',enabled:true}));
const thread = {id:worker,title:'Cu(111) 训练集',task:'核对收敛',status:'waiting',instance_id:instance.id,model:'test',host_id:'local',compute_host:'nd2'};
const main = {
  id:project, name:'势函数训练', lead_id:lead, revision:1, host_id:'local', directory:'',
  auto_review:true, goal:'', memory:'', instructions:'', sessions:[{id:worker,title:thread.title},{id:lead,title:'主对话'}], threads:[thread],
};
const second = {...main,id:other,lead_id:randomUUID(),name:'Cu(100) · ' + 'Potential_0.046_eV_'.repeat(6),threads:[]};
second.sessions = [{id:second.lead_id,title:second.name}];
const projects = [main,second];
const policy = {id:project,name:main.name,lead_id:lead,enabled:true,on_failure:true,instruction:'',paused_until:0,revision:1,status:'waiting',reason:''};
const plan = {source:'plan',project_id:project,session_id:worker,session_title:thread.title,plan_id:randomUUID(),node_id:'opt',
  host:'nd2',job_id:'60001',key:'plan-1',title:'Cu(111) · Fmax 0.046 eV/Å',state:'RUNNING',status:'watching',reason:'',updated:now-65};
const manual = {source:'follow',project_id:project,session_id:lead,host:'nd3',job_id:'60002',key:'follow-1',title:'力场训练 · 复核验证集',
  state:'PENDING',status:'watching',reason:'',updated:now-40};
const available = {host:'nd3',job_id:'70001',title:'<img src="invalid"> Cu(100) · 外部作业',submitted:'2026-12-26T10:23:12',state:'RUNNING'};
const host = {id:'nd2',checked:now-29,running:4,pending:6,other:0,unconfirmed:1,stale:false,accounting:true,error:''};
const snapshot = {
  desktop:true,updated:now,
  assistant:{installed:true,running:true,paused:false,wake_enabled:true,interval:120,last_wake:now-640,wake_error:'',
    hosts:[host,{...host,id:'nd3',running:1,pending:2,unconfirmed:0}]},
  projects:[policy,{...policy,id:other,lead_id:second.lead_id,name:second.name,enabled:false,status:'off',instruction:'Other rules'}],
  jobs:[plan,manual,{...plan,job_id:'60003',key:'plan-2',title:'Cu(100) · AIMD 300 K',status:'blocked',reason:'等待审批'},
    {...plan,key:'other-1',job_id:'81234',project_id:other,title:'Another project'}],
  events:['delivered','running','queued','observed'].map((status,i)=>({...plan,id:randomUUID(),job_id:'59995',title:'Cu · 结构优化',
    status,state:'FAILED',detail:'',at:now-600-i*20})),
  available:[available],
};
const writes = [], unexpected = [], errors = [], spaceReads=[];
const messages = new Map();
const result=snapshot.events[0], space='/api/projects/'+project+'/space';
const report={id:'note:report',kind:'report',title:'Cu · 残余力复核',source:'collection',collection_key:result.id,
  state:result.state,host:result.host,job_id:result.job_id,at:new Date().toISOString(),
  body:'Fmax 0.046 eV/Å，待复核。',version:1,versions:1,revision:1};
const tail={id:'file:tail',kind:'document',title:'train.log',name:'nd2-59995-01-train.log',path:'logs/train.log',
  source:'collection',collection_key:result.id,host:result.host,job_id:result.job_id,state:result.state,
  url:'/fixtures/train.log',download_url:'/fixtures/train.log',size:262144,original_size:524288,truncated:true,at:report.at};
const library={project:main,sessions:main.sessions,pins:[],items:[report,
  tail,{...report,id:'note:other',collection_key:randomUUID(),title:'另一次同号作业'}]};
let conflict = false, offline = false, enabled = true;

async function serve(route) {
  const request = route.request(), url = new URL(request.url()), path = url.pathname;
  if (url.origin !== origin) return route.abort();
  if (path === '/' || path === '/monitor/tasks' || path.startsWith('/assets/')) {
    const asset = path.startsWith('/assets/') ? path.slice(8) : 'index.html';
    if (!/^[\w/.-]+$/.test(asset) || asset.includes('..') || asset.split('/').includes('archive')) return route.abort();
    const file = new URL(asset,web);
    if (!file.href.startsWith(web.href) || !existsSync(file)) return route.abort();
    return route.fulfill({body:readFileSync(file),contentType:type[asset.split('.').at(-1)] || 'application/octet-stream'});
  }
  const reply = (json = {}, status = 200) => route.fulfill({json,status});
  const method = request.method();
  if (path.startsWith(api)) {
    const data = request.postDataJSON();
    if (method !== 'GET') writes.push({path,method,data});
    if (path === api && method === 'GET') return offline ? reply({detail:'暂时无法读取'},503) : reply(snapshot);
    if (method === 'PUT' && path === api+'/projects/'+project) {
      if (conflict) {
        conflict = false;
        policy.revision++;
        policy.instruction = 'Latest edit';
        return reply({detail:'冲突'},409);
      }
      if (data.revision !== policy.revision) return reply({detail:'Wrong revision'},409);
      if (data.collection?.patterns?.includes('config.txt')) return reply({detail:[
        {loc:['body','collection','patterns'],type:'value_error',msg:'输入格式有误，请检查字段。'},
      ]},422);
      Object.assign(policy,data,{revision:policy.revision+1,status:!data.enabled?'off':data.paused_until?'paused':'waiting'});
      return reply(snapshot);
    }
    if (path === api+'/check' && method === 'POST') return reply(snapshot);
    if (path === api+'/batches' && method === 'POST') {
      if (data.title==='冲突') return reply({error:{code:'batch_conflict',message:'作业已有接续安排，请先核对原关注或批次。'}},409);
      const {project_id,host,title,instruction,job_ids,report_after}=data;
      const batch={id:randomUUID(),project_id,host,title:title || '批次',instruction,job_ids,report_after,origin:'user',
        status:'watching',done:1,total:job_ids.length,detail:'',created_at:now,updated_at:now,
        members:job_ids.map((job_id,i)=>({job_id,state:i?'RUNNING':'COMPLETED',exit_code:i?'':'0:0',submitted:available.submitted}))};
      snapshot.batches.unshift(batch);
      snapshot.available=snapshot.available.filter(row=>row.host!==host || !job_ids.includes(row.job_id));
      return reply({batch});
    }
    if (path.startsWith(api+'/batches/') && method==='POST') {
      const batch=snapshot.batches.find(row=>row.id===path.split('/').at(-2) && row.project_id===data.project_id);
      if (!batch) return reply({detail:'找不到该批次。'},404);
      if (path.endsWith('/cancel')) batch.status='cancelled';
      else if (path.endsWith('/retry')) batch.status='collecting';
      else return reply({},400);
      return reply({batch});
    }
    if (path === api+'/projects/'+project+'/results/'+result.id+'/retry' && method === 'POST') {
      Object.assign(result.collection,{status:'queued',detail:'等待重新解读',can_retry:false});
      return reply(snapshot);
    }
    if (path === api+'/follows/batch' && method === 'POST') {
      const accepted = data.jobs.slice(1);
      for (const job of accepted) {
        const index = snapshot.available.findIndex(item=>job.job_id===item.job_id);
        snapshot.jobs.push({...manual,...snapshot.available.splice(index,1)[0],key:'batch-'+job.job_id});
      }
      return reply({...snapshot,batch:{changed:accepted.length,errors:[{...data.jobs[0],detail:'队列已变化，请刷新后选择当前作业。'}]}});
    }
    if (path === api+'/follows/remove' && method === 'POST') {
      snapshot.jobs = snapshot.jobs.filter(job=>!data.keys.includes(job.key));
      return reply({...snapshot,batch:{changed:data.keys.length,errors:[]}});
    }
    if (path === api+'/follows' && method === 'POST') {
      snapshot.jobs.unshift({...manual,...available,key:'follow-2'});
      snapshot.available = [];
      return reply(snapshot);
    }
    if (path === api+'/follows/follow-2' && method === 'DELETE') {
      snapshot.jobs.shift();
      snapshot.available = [available];
      return reply(snapshot);
    }
  }
  if (method !== 'GET') {
    unexpected.push(method + ' ' + path);
    return reply({},403);
  }
  if (path === '/auth/status') return reply({enabled:false,user:null});
  if (path === '/health') return reply({model_configured:true,model:'test',agent_backend:'builtin',queue_monitor_enabled:true,continuation_enabled:enabled});
  if (path === '/api/hosting') return reply({hosts,agents:[instance,analyst,{...analyst,host_id:'nd3',id:'other-agent'}]});
  if (path === '/api/hosting/agents/local-antigravity/models') return reply({authenticated:true,models:[
    {id:'gemini-4-neon',name:'Gemini Neon',default:true},{id:'gemini-4-carbon',name:'Gemini Carbon'},
  ]});
  if (path.endsWith('/models')) return reply({models:[{id:'test'}],configured:true});
  if (path.endsWith('/approvals')) return reply({items:[]});
  if (path.startsWith('/api/agents/')) return reply(instance);
  if (path === '/api/chat/activity') return reply({version:1,running:[],desktop_build:'one'});
  if (path === '/api/chat/attention') return reply({items:[]});
  if (path.startsWith('/api/workspaces/')) return reply({files:[]});
  if (path === '/sessions') return reply(projects.flatMap(item=>item.sessions));
  if (path.endsWith('/runs')) return reply([]);
  if (path.endsWith('/chat-requests')) return reply({requests:[],updated_at:'1'});
  if (path.startsWith('/sessions/')) return reply({title:'主对话',messages:messages.get(path.slice(10)) || [],updated_at:'1'});
  if (path === '/api/projects') return reply(projects);
  if (path === '/api/projects/'+project || path === '/api/projects/'+project+'/overview') return reply(main);
  if (path === space) {
    spaceReads.push(url.search);
    return reply(library);
  }
  if (path === space+'/directory') return reply({items:[],available:false});
  if (path === tail.url) return route.fulfill({body:'EXAMPLE: iteration=800, loss=0.055',contentType:'text/plain'});
  if (path === '/api/job-monitor/hosts') return reply({hosts:hosts.slice(1),timing:{queue_seconds:0,revision:1}});
  if (path.match(/^\/api\/job-monitor\/nd[23]\/jobs$/)) return reply({jobs:[]});
  if (path === '/api/job-monitor/wakes') return reply({sessions:main.sessions,instruction:'',scheduler_enabled:true,schedules:[]});
  if (path === '/api/job-monitor/wakes/workflows') return reply({plans:[],unreadable:0});
  return reply();
}

const browser = await chromium.launch({channel:'chrome',headless:true});
try {
  const context = await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900},locale:'zh-CN'});
  context.setDefaultTimeout(6500);
  await context.route('**/*',serve);
  const page = await context.newPage();
  page.on('pageerror',error=>errors.push(String(error)));
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>window.copied=text}}));
  const el = selector=>page.locator(selector);
  const click = selector=>el(selector).click();
  const visible = selector=>el(selector).waitFor({state:'visible'});
  const hidden = selector=>el(selector).waitFor({state:'hidden'});
  const capture = async name=>{
    if (screenshots) {
      await hidden('#toast');
      await page.screenshot({path:join(screenshots,name+'.png')});
    }
    const overflow = await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('#monitor-tasks-scroll,#continuation,#project-context,.continuation-list,.continuation-row,.continuation-servers,.collection-fields,.collection-models,.collection-result,#collection-policy,#ps-content,#continuation-report,#report-form,.report-members,.report-members table,.batch-actions,[data-batch-event]')]
      .filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1)
      .map(node=>[node.id || node.className,node.scrollWidth-node.clientWidth]));
    assert.deepEqual(overflow,[],name);
  };
  const refresh = async () => {
    const response = page.waitForResponse(res=>res.url()===origin+api);
    await click('#wake-refresh');
    await response;
  };
  const quick = '#project-continuation-toggle';
  async function watchTab() {
    await visible('#project-pane-toggle');
    if (await el('#project-pane-toggle').getAttribute('aria-expanded') !== 'true') await click('#project-pane-toggle');
    await click('#desk-tab-watch');
    await visible('#project-continuation-open');
  }
  const view = name=>click('[data-view="'+name+'"]:is(button)');
  const rows = el('#continuation-rows article');
  try {
    await page.goto(origin+'/?session='+lead);
    await watchTab();
    await visible(quick+'[aria-checked="true"]');
    await capture('chat');
    await click(quick);
    await visible(quick+'[aria-checked="false"]');
    assert.deepEqual(writes.at(-1),{path:api+'/projects/'+project,method:'PUT',
      data:{enabled:false,instruction:'',on_failure:true,paused_until:0,revision:1}});
    await click(quick);
    await visible(quick+'[aria-checked="true"]');
    await click('#project-continuation-open');
    await visible('#continuation-content');
    assert.equal(await el('#continuation-project').inputValue(),project);
    assert.equal(await rows.count(),3);
    assert.equal(await el('#wake-scope').isVisible(),false);
    await capture('desktop');
    await click('#continuation-copy');
    const summary = await page.evaluate(()=>window.copied);
    assert.match(summary,/#60001/);
    assert.doesNotMatch(summary,/81234|70001|Other rules/);
    await el('#continuation-host').selectOption('nd2');
    assert.equal(await rows.count(),2);
    await el('#continuation-search').fill('#60003');
    assert.equal(await rows.count(),1);
    await click('#continuation-clear');
    await view('attention');
    assert.equal(await rows.count(),1);
    await view('events');
    assert.equal(await rows.count(),4);
    assert.match(await rows.first().innerText(),/接续完成/);
    await capture('history');
    await view('available');
    assert.equal(await rows.count(),1);
    assert.equal(await el('#continuation-rows img').count(),0);
    const follow = '[data-cont-action="follow"]';
    page.once('dialog',dialog=>dialog.dismiss());
    await click(follow);
    assert.equal(writes.length,2);
    page.once('dialog',dialog=>dialog.accept());
    await click(follow);
    await hidden(follow);
    assert.deepEqual(writes.at(-1),{method:'POST',path:api+'/follows',data:{
      project_id:project,host:available.host,job_id:available.job_id,submitted:available.submitted}});
    await view('jobs');
    assert.equal(await rows.count(),4);
    page.once('dialog',dialog=>dialog.accept());
    await rows.first().locator('[data-cont-action="unfollow"]').click();
    await page.waitForFunction(()=>document.querySelectorAll('#continuation-rows article').length===3);
    assert.equal(writes.at(-1).path,api+'/follows/follow-2');
    assert.equal(writes.at(-1).method,'DELETE');
    // Across filtered pages, only picked, still identical allocations can be followed.
    await view('available');
    const candidates = Array.from({length:54},(_,index)=>({...available,title:'MACE · seed '+index,job_id:String(71000+index)}));
    snapshot.available = [available,...candidates];
    await refresh();
    await visible('#continuation-more');
    await el('#continuation-search').fill('MACE');
    await click('#continuation-all');
    const batch = '#continuation-batch';
    assert.match(await el(batch).innerText(),/50.+势函数训练/s);
    assert.equal(await rows.count(),20);
    await click('#continuation-more');
    await click('#continuation-more');
    assert.equal(await el('#continuation-rows input:checked').count(),50);
    assert.equal(await el('#continuation-rows input:disabled').count(),4);
    await click('#continuation-all');
    await hidden(batch);
    for (let index=0;index<4;index++) await rows.nth(index).locator('input').check();
    snapshot.available[1] = {...candidates[0],submitted:'2026-12-27T10:23:12'};
    await refresh();
    await el(batch).filter({hasText:'关注 3 项'}).waitFor();
    await capture('batch');
    page.once('dialog',dialog=>dialog.accept());
    await click(batch);
    await visible('#continuation-result');
    assert.match(await el('#continuation-result').innerText(),/#71001/);
    assert.deepEqual(writes.at(-1),{path:api+'/follows/batch',method:'POST',data:{project_id:project,
      jobs:candidates.slice(1,4).map(({host,job_id,submitted})=>({host,job_id,submitted}))}});
    assert.equal(await el('#continuation-rows input:checked').count(),1);
    await view('jobs');
    await hidden(batch);
    await click('#continuation-all');
    assert.match(await el(batch).innerText(),/取消关注 2 项/);
    page.once('dialog',dialog=>dialog.accept());
    await click(batch);
    await hidden(batch);
    assert.deepEqual(writes.at(-1),{path:api+'/follows/remove',method:'POST',data:{project_id:project,keys:['batch-71002','batch-71003']}});
    snapshot.available = [available];
    await click('#continuation-clear');
    await el('#continuation-delay').selectOption('1');
    await hidden('#continuation-delay');
    assert.ok(Math.abs(policy.paused_until-Date.now()/1000-3600)<3);
    assert.equal(policy.enabled,true);
    await click('#continuation-toggle');
    await visible('#continuation-delay');
    assert.equal(policy.paused_until,0);
    await click('#continuation-edit');
    await el('#continuation-instruction').fill('仅核对输出，保留 0.046 eV/Å。');
    await el('#continuation-failure').uncheck();
    await refresh();
    await el('#continuation-project').selectOption(other);
    assert.equal(await el('#continuation-instruction').inputValue(),'Other rules');
    await page.setViewportSize({width:390,height:844});
    await capture('phone-long');
    await el('#continuation-project').selectOption(project);
    await visible('#continuation-form');
    assert.equal(await el('#continuation-instruction').inputValue(),'仅核对输出，保留 0.046 eV/Å。');
    await capture('phone-rules');
    await click('#continuation-save');
    await hidden('#continuation-form');
    assert.equal(policy.on_failure,false);
    assert.equal(policy.instruction,'仅核对输出，保留 0.046 eV/Å。');
    await capture('phone');
    await page.emulateMedia({colorScheme:'dark'});
    await page.evaluate(async()=>{ (await import('/assets/components/i18n.mjs')).setLanguage('en'); });
    await visible('#continuation-check:enabled');
    await capture('phone-en');
    await page.setViewportSize({width:768,height:945});
    await view('events');
    await capture('tablet-en');
    await page.setViewportSize({width:1440,height:900});
    await view('jobs');
    await capture('desktop-en');
    await click('#continuation-edit');
    await el('#continuation-instruction').fill('Pending edit');
    conflict = true;
    await click('#continuation-save');
    await visible('#continuation-conflict');
    assert.equal(await el('#continuation-instruction').inputValue(),'Pending edit');
    assert.equal(await el('#continuation-save').isDisabled(),true);
    await click('#continuation-cancel');
    assert.equal(await el('#continuation-instruction').inputValue(),'Latest edit');
    await click('#continuation-check');
    await visible('#continuation-check:enabled');
    assert.deepEqual(writes.at(-1),{path:api+'/check',method:'POST',data:{}});
    offline = true;
    await refresh();
    await visible('#continuation-error');
    assert.equal(await el('#continuation-toggle').isDisabled(),true);
    offline = false;
    snapshot.assistant.running = false;
    await click('#continuation-error button');
    await hidden('#continuation-error');
    await view('available');
    assert.equal(await el(follow).isDisabled(),true);
    await click('#continuation-queue');
    await visible('#queue-continuation');
    await el('#queue-host').selectOption('nd3');
    await click('#queue-continuation');
    await visible('#continuation-views [data-view="available"][aria-pressed="true"]');
    assert.equal(await el('#continuation-host').inputValue(),'nd3');
    await el('#continuation-project').selectOption(other);
    assert.equal(await el('#continuation-host').inputValue(),'nd3');
    assert.equal(await el(follow).isDisabled(),true);
    const otherPolicy=snapshot.projects.pop();
    await refresh();
    await visible('#continuation-empty');
    assert.equal(await el('#continuation-project').inputValue(),'');
    assert.equal(await el('#continuation-chat').isDisabled(),true);
    await el('#continuation-project').selectOption(project);
    await click('#continuation-clear');
    snapshot.desktop = false;
    await refresh();
    await hidden('#continuation-background');
    await click('#monitor-schedules');
    await visible('#monitor-task-list');
    await visible('#wake-scope');
    await click('#monitor-projects');
    await visible('#continuation');
    await view('jobs');
    await rows.first().locator('[data-cont-action="chat"]').click();
    await visible('#project-return');
    assert.equal(new URL(page.url()).searchParams.get('session'),worker);
    await watchTab();
    assert.equal(await el(quick).isVisible(),false);
    await click('#project-continuation-open');
    await click('#continuation-chat');
    await watchTab();
    await visible(quick);
    await page.setViewportSize({width:390,height:844});
    await capture('chat-phone-en');
    // A model can be configured while follow-up is off. The preset must never enable it.
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('zh-CN');});
    await page.setViewportSize({width:1440,height:900});
    policy.collection={enabled:false,mode:'lead',choice:null,patterns:[],focus:''};
    policy.enabled=false;
    policy.status='off';
    snapshot.desktop=true;
    snapshot.assistant.running=true;
    await watchTab();
    await click('#project-continuation-open');
    await visible('#collection-toggle');
    await click('#collection-toggle');
    await visible('#collection-toggle[aria-checked="true"]');
    assert.equal(policy.enabled,false);
    assert.match(await el('#collection-summary').innerText(),/接续恢复后生效/);
    await click('#continuation-toggle');
    await visible('#continuation-delay');
    assert.equal(policy.collection.enabled,true);
    assert.equal(writes.at(-1).data.collection,undefined);
    await click('#collection-edit');
    await hidden('#continuation-instruction');
    await el('#collection-mode').selectOption('local');
    await hidden('#collection-focus');
    await el('#collection-mode').selectOption('custom');
    assert.match(await el('#collection-mode-note').innerText(),/Gemini/);
    assert.equal(await el('#continuation-save').isDisabled(),true);
    await click('#collection-model');
    const menu='.collection-model-menu .agent-menu-column';
    await el(menu+' button').filter({hasText:'Antigravity · Gemini'}).click();
    await visible(menu+' [title="gemini-4-carbon"]');
    assert.equal(await el(menu+' [title="other-agent"]').count(),0);
    await capture('gemini');
    await click(menu+' [title="gemini-4-carbon"]');
    assert.match(await el('#collection-model').innerText(),/Gemini Carbon/);
    await el('#collection-focus').fill('核对 0.046 eV/Å 与验证集力误差');
    await el('#collection-patterns').fill('results/*/file.csv');
    await visible('#collection-validation');
    assert.equal(await el('#continuation-save').isDisabled(),true);
    await el('#collection-patterns').fill('results/*.csv\nOUTCAR\n');
    await hidden('#collection-validation');
    await refresh();
    assert.equal(await el('#collection-patterns').inputValue(),'results/*.csv\nOUTCAR\n');
    assert.equal(await el('#collection-toggle').isDisabled(),true);
    await page.setViewportSize({width:390,height:844});
    await el('#collection-mode').scrollIntoViewIfNeeded();
    await capture('collection-settings-phone');
    await click('#collection-model');
    await el(menu+' button').filter({hasText:'Antigravity · Gemini'}).click();
    await visible(menu+' [title="gemini-4-neon"]');
    await capture('gemini-phone');
    await click(menu+' [title="gemini-4-carbon"]');
    await el('#collection-patterns').fill('config.txt');
    await click('#continuation-save');
    await visible('#continuation-error');
    assert.match(await el('#continuation-error').innerText(),/取回路径/);
    assert.match(await el('#collection-model').innerText(),/Gemini Carbon/);
    assert.equal(policy.collection.mode,'lead');
    await el('#collection-patterns').fill('results/*.csv\nOUTCAR\n');
    await click('#continuation-save');
    await hidden('#continuation-form');
    assert.deepEqual(writes.at(-1).data.collection,{mode:'custom',enabled:true,patterns:['results/*.csv','OUTCAR'],
      choice:{backend:'antigravity',instance_id:'local-antigravity',model:'gemini-4-carbon'},focus:'核对 0.046 eV/Å 与验证集力误差'});
    assert.equal(policy.instruction,'Latest edit');
    assert.equal(policy.on_failure,false);
    assert.match(await el('#collection-summary').innerText(),/Gemini Carbon/);
    // Collection can fail while the scheduler and original lead have both finished.
    policy.on_failure=true;
    result.collection={status:'partial',detail:'模型解读超时，本地报告和文件已保存',files:3,derived:2,model:'gemini-4-carbon',
      report_id:report.id,can_retry:true,updated:now-10};
    snapshot.events[1].collection={status:'retry',files:0,derived:0,next_retry:now+80,updated:now-50,detail:'文件正在变化，稍后重新读取。'};
    await refresh();
    await view('collections');
    await visible('[data-cont-action="retry-results"]');
    assert.equal(await rows.count(),2);
    await el('#continuation-views').evaluate(node=>node.scrollIntoView());
    await capture('collection-phone');
    await page.setViewportSize({width:1440,height:900});
    await el('#continuation-views').evaluate(node=>node.scrollIntoView());
    await capture('collection');
    await click('[data-cont-action="results"]');
    await visible('#project-space[open] #ps-job');
    assert.equal(spaceReads.at(-1),'?collection='+result.id);
    assert.match(await el('#ps-job').innerText(),/nd2 · #59995/);
    assert.equal(await el('#ps-content [data-ps-item]').count(),2);
    assert.match(await el('#ps-content').innerText(),/0\.046 eV/);
    assert.doesNotMatch(await el('#ps-content').innerText(),/另一次同号作业/);
    await click('#ps-content [data-ps-item="file:tail"] .ps-open');
    await visible('#project-material-preview[open] pre');
    assert.match(await el('#material-preview-path').innerText(),/nd2 · #59995 · logs\/train.log · 仅日志尾段 · 256 KiB \/ 512 KiB/);
    assert.equal(await el('#material-preview-actions a').innerText(),'下载日志尾段');
    assert.equal(await el('#material-preview-actions a').getAttribute('download'),tail.name);
    await click('#material-preview-close');
    await click('[data-ps-action="clear-job"]');
    assert.equal(await el('#project-space .ps-job-row').count(),2);
    await click('[data-ps-action="close"]');
    const retryButton='[data-cont-action="retry-results"]';
    const beforeRetry=writes.length;
    page.once('dialog',dialog=>dialog.dismiss());
    await click(retryButton);
    assert.equal(writes.length,beforeRetry);
    page.once('dialog',dialog=>dialog.accept());
    await click(retryButton);
    await hidden(retryButton);
    assert.equal(writes.length,beforeRetry+1);
    assert.equal(writes.at(-1).path,api+'/projects/'+project+'/results/'+result.id+'/retry');
    assert.equal(writes.at(-1).method,'POST');
    assert.equal(writes.at(-1).data,null);
    await click('#collection-space');
    await visible('#project-space[open] #ps-content');
    await el('#ps-content .ps-job-row').first().waitFor();
    assert.equal(spaceReads.at(-1),'');
    assert.equal(await el('#project-space .ps-job-row').count(),2);
    await click('[data-ps-action="configure"]');
    await hidden('#project-space');
    await visible('#collection-mode');
    assert.equal(await el('#continuation-project').inputValue(),project);
    assert.equal(await el('#collection-mode').inputValue(),'custom');
    assert.equal(writes.length,beforeRetry+1);
    await click('#continuation-cancel');
    snapshot.events[1].collection={status:'failed',detail:'已停止整理',files:0,derived:0,updated:now-50,
      can_retry:false,has_materials:false};
    await refresh();
    const stopped=rows.filter({hasText:'已停止整理'});
    await stopped.waitFor();
    assert.equal(await stopped.locator('[data-cont-action="results"]').count(),0);
    snapshot.events[1].collection.has_materials=true;
    await refresh();
    await stopped.locator('[data-cont-action="results"]').waitFor();
    await page.evaluate(async()=>{ (await import('/assets/components/i18n.mjs')).setLanguage('en'); });
    await page.setViewportSize({width:768,height:950});
    await el('#monitor-tasks-scroll').evaluate(node=>node.scrollTop=0);
    await capture('collection-en');
    // After setup the empty state should open the relevant list without enrolling anyone.
    await page.evaluate(async()=>{ (await import('/assets/components/i18n.mjs')).setLanguage('zh-CN'); });
    const savedWrites=writes.length;
    library.items=[];
    snapshot.jobs=snapshot.jobs.filter(row=>row.project_id!==project);
    snapshot.events=[];
    snapshot.available=[available];
    await refresh();
    for(const width of [390,1440]) {
      await page.setViewportSize({width,height:900});
      await click('#collection-space');
      await visible('#project-space [data-ps-action="monitor"]');
      assert.match(await el('#ps-content').innerText(),/自动整理已开启/);
      assert.match(await el('#ps-content').innerText(),/选择队列作业/);
      assert.doesNotMatch(await el('#ps-content').innerText(),/中开启自动整理/);
      await capture('collection-standby-'+width);
      await click('[data-ps-action="monitor"]');
      await visible('#continuation-views [data-view="available"][aria-pressed="true"]');
      await visible('[data-cont-action="follow"]');
      assert.equal(await el('#continuation-project').inputValue(),project);
      assert.equal(writes.length,savedWrites);
    }
    snapshot.jobs.push(plan);
    await refresh();
    await click('#collection-space');
    await visible('#project-space [data-ps-action="monitor"]');
    assert.match(await el('#ps-content').innerText(),/查看已登记作业/);
    await click('[data-ps-action="monitor"]');
    await visible('#continuation-views [data-view="jobs"][aria-pressed="true"]');
    assert.equal(writes.length,savedWrites);
    snapshot.projects.push(otherPolicy);
    await verifyBatchReports({page,el,click,visible,hidden,capture,refresh,view,rows,snapshot,project,other,
      available,writes,api,library,report,spaceReads});
    await verifyBatchNotices({page,el,click,visible,hidden,capture,origin,snapshot,project,other,
      messages,lead,worker,writes,api,library,report,spaceReads});
    enabled = false;
    await page.goto(origin+'/monitor/tasks');
    await visible('#monitor-task-list');
    await hidden('#monitor-modes');
    await hidden('#queue-continuation');
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
    console.log('Continuation browser regression passed.');
  } catch (error) {
    console.error({url:page.url(),unexpected,errors});
    if (screenshots) await page.screenshot({path:join(screenshots,'failure.png')});
    throw error;
  }
} finally {
  await browser.close();
}
