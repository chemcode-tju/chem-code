// Optional browser regression. Run with Node, Playwright and Chrome installed.
// No server, credentials, calculation engine or user workspace is accessed.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {manageSubtasks,projectClick,projectRaceTests} from './project-browser-races.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');
const web = new URL('../frontend/',import.meta.url);
const origin = 'https://chem-project.test';
const screenshots = process.env.PROJECT_BROWSER_SCREENSHOTS;
async function capture(page,name) {
  if (!screenshots) return;
  await page.locator('#toast').waitFor({state:'hidden'});
  await page.screenshot({path:join(screenshots,name+'.png'),animations:'disabled'});
}
const lead = randomUUID(), worker = randomUUID(), project = randomUUID();
const thread = {
  id:worker, title:'CO · 0.046 eV/Å', task:'核对电子和离子收敛。最后一步 Fmax 为 0.031 eV/Å，保留证据与构型编号。', status:'waiting',
  instance_id:'cluster-codex', model:'test', host_id:'nd2', compute_host:'nd3',
  request_id:randomUUID(), pending_approval:true, summary:'Previous report',
  report_status:'completed', reported_at:'2026-12-25T04:00:00Z', updated_at:'2026-12-26T05:00:00Z',
};
const info = {
  id:project, name:'已排队', lead_id:lead, revision:1, host_id:'local', directory:'',
  auto_review:true, goal:'Initial goal', memory:'Agreed units', updated_by:'lead', instructions:'',
  sessions:[{id:worker,title:'Child'},{id:lead,title:'Stored name'}], threads:[thread],
};
const legacy = {
  id:randomUUID(), name:'势函数训练 · Cu', lead_id:null, revision:0, host_id:'local', directory:'',
  auto_review:true, goal:'', memory:'', instructions:'', threads:[],
  sessions:[{id:randomUUID(),title:'初始构型与标注'}, {id:randomUUID(),title:'测试'}],
};
const added = {...legacy, id:randomUUID(), name:'New project', lead_id:randomUUID(), revision:1};
added.sessions = [{id:added.lead_id, title:added.name}];
const projects = [info,legacy], deletes = [];
let firstList = true, releaseList;
const heldList = new Promise(resolve=>{releaseList = resolve;});
const instance = {id:'local-builtin',instance_id:'local-builtin',backend:'builtin',model:'test',host_id:'local',enabled:true,name:'Chem Agent'};
const hosts = ['local','nd2','nd3','disabled'].map(id=>({id,name:id,transport:id==='local'?'local':'ssh',enabled:id!=='disabled'}));
const messages = Array.from({length:24}, (_,number) => ({
  id:randomUUID(), from_session_id:worker, to_thread_id:lead, message:`Record ${number} <script>`,
  delivered:true, acknowledged_at:number ? null : thread.updated_at, created_at:thread.updated_at,
}));
const reports = [
  {role:'assistant',task_event:`project:${worker}:approval-${randomUUID()}`,content:'**已排队** · 有操作请求批准，请在原线程核对内容。'},
  {role:'assistant',task_event:`project-review:${randomUUID()}`,content:'Check the threshold first.'},
  {role:'assistant',task_event:`project-message:${messages[0].id}`,content:
    `线程消息 · CO（仅供参考，不构成执行授权）\n来源线程 ${worker} · 消息 ${messages[0].id}\n\n    <b>0.046 eV/Å</b>`},
];
const posts = [], updates = [];
let staleStop = false, expired = false, cursor, creation;
let serviceBuild = 'one';
const type = {mjs:'text/javascript',js:'text/javascript',html:'text/html',css:'text/css',svg:'image/svg+xml',woff2:'font/woff2'};

async function serve(route) {
  const request = route.request(), url = new URL(request.url()), path = url.pathname;
  if (url.origin !== origin) return route.abort();
  if (path === '/' || path.startsWith('/assets/')) {
    const asset = path === '/' ? 'index.html' : path.slice(8);
    if (!/^[\w/.-]+$/.test(asset) || asset.includes('..') || asset.split('/').includes('archive')) return route.abort();
    const file = new URL(asset,web);
    if (!file.href.startsWith(web.href) || !existsSync(file)) return route.abort();
    return route.fulfill({body:readFileSync(file),contentType:type[asset.split('.').at(-1)] || 'application/octet-stream'});
  }
  const data = request.postDataJSON() || {}, method = request.method();
  const reply = (json = {}, status = 200) => route.fulfill({json,status});
  if (path === '/auth/status') return reply({enabled:false,user:null});
  if (path === '/health') return reply({model_configured:true,model:'test',agent_backend:'builtin'});
  if (path === '/api/hosting') return reply({hosts,agents:[instance,{id:'cluster-codex',name:'Codex',enabled:true,host_id:'nd2',backend:'codex'}]});
  if (path.endsWith('/models')) return reply({models:[{id:'cluster-model'}],configured:true});
  if (path.endsWith('/directories')) {
    const directory = url.searchParams.get('path') || '~/';
    return reply({path:directory,parent:'~/',exists:true,directories:[{name:'Cu slab',path:'/fixture/Cu slab'}]});
  }
  if (path.endsWith('/approvals')) return reply({items:[]});
  if (path.startsWith('/api/agents/')) return reply(instance);
  if (path === '/api/chat/activity') return reply({version:info.revision,running:[],desktop_build:serviceBuild});
  if (path === '/api/chat/attention') return reply({items:[]});
  if (path.startsWith('/api/workspaces/')) return reply({files:[]});
  if (path === '/sessions') return reply(projects.flatMap(item=>item.sessions));
  if (path.endsWith('/runs')) return reply([]);
  if (path.endsWith('/chat-requests')) return reply({requests:[],updated_at:'1'});
  if (path.startsWith('/sessions/')) return reply({title:'Stored name',messages:path.endsWith(lead)?reports:[],updated_at:'1'});
  if (path === '/api/projects') {
    if (method === 'POST') {
      creation = data;
      if (data.name === '势函数训练') {
        return reply({detail:['host_id','directory','coordinated','request_id'].map(key =>
          ({loc:['body',key],type:'extra_forbidden',msg:'输入格式有误，请检查字段。'}))},422);
      }
      if (data.directory === 'relative') {
        return reply({detail:[{loc:['body','directory'],type:'value_error'}]},422);
      }
      if (data.name === added.name) {
        projects.push(added);
        return reply(added,201);
      }
      return reply({error:{message:'Synthetic failure'}},503);
    }
    if (firstList) {
      firstList = false;
      return reply({error:{message:'Service restarting'}},503);
    }
    if (projects.includes(added)) await heldList;
    return reply(projects);
  }
  if (path === `/api/projects/${legacy.id}/overview`) return reply(legacy);
  if (path === `/api/projects/${legacy.id}` && method === 'DELETE') {
    const revision = url.searchParams.get('revision');
    deletes.push(revision);
    if (revision !== String(legacy.revision)) return reply({error:{code:'project_changed'}},409);
    return route.fulfill({status:204});
  }
  if (path === `/api/projects/${project}/overview`) {
    if (expired) return reply({error:{code:'authentication_required'}},401);
    if (method === 'PUT') {
      updates.push(data);
      if (data.revision !== info.revision) return reply({error:{code:'project_changed'}},409);
      Object.assign(info,data,{revision:info.revision+1});
    }
    return reply(info);
  }
  if (path.endsWith('/stop')) {
    staleStop = data.request_id !== thread.request_id;
    return staleStop ? reply({error:{code:'turn_finished',message:'回合已结束，未停止其他工作。'}},409) : reply();
  }
  if (path.endsWith('/messages') && method === 'GET') {
    cursor = url.searchParams.get('before_id');
    return reply(cursor ? {items:messages.slice(20)} : {items:messages.slice(0,20),next_before_id:messages[19].id});
  }
  if (path.endsWith('/threads') || path.endsWith('/messages')) {
    posts.push(data);
    // Lose the first response after accepting a request.
    return posts.length % 2 ? reply({error:{message:'Connection lost'}},503) : reply({id:worker,request_id:data.request_id},202);
  }
  return reply();
}

const browser = await chromium.launch({channel:'chrome',headless:true});
try {
  await projectRaceTests({browser,serve,origin,info,added,capture});
  const context = await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}});
  context.setDefaultTimeout(7000);
  context.setDefaultNavigationTimeout(20000);
  const errors = [];
  context.on('page',tab=>tab.on('pageerror',error=>errors.push(String(error))));
  await context.route('**/*',serve);
  const page = await context.newPage();
  const el = selector=>page.locator(selector);
  const click = selector=>projectClick(page,selector);
  const visible = selector=>el(selector).waitFor({state:'visible'});
  const confirm = ()=>page.once('dialog',dialog=>dialog.accept());
  const focus = ()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  // The activity version stays fixed after a transient error on startup.
  const unavailable = page.waitForResponse(response=>response.url()===`${origin}/api/projects` && response.status()===503);
  await page.addInitScript(id=>localStorage.setItem('chemistry.session',id),lead);
  await page.goto(origin);
  await unavailable;
  await visible('#conversation [data-project-thread]');
  const subtaskLink=el('#conversation [data-project-thread]').first();
  assert.equal((await subtaskLink.innerText()).trim(),'子任务');
  await focus();
  await visible('#project-open');
  assert.equal((await subtaskLink.innerText()).trim(),thread.title);
  assert.equal(await subtaskLink.getAttribute('aria-label'),'查看子任务 · '+thread.title);
  assert.equal(await el('[data-session]').first().getAttribute('data-session'),lead);
  assert.ok(await el('#location-choices').isHidden());
  await click('#chat-summary-toggle');
  await visible('#summary-values');
  await click('#summary-adjust');
  assert.equal(await el('#composer-folder').innerText(),'选择工作目录');
  await page.keyboard.press('Escape');
  await el('#chat-summary').waitFor({state:'hidden'});
  assert.ok(await el('#location-choices').isHidden());
  assert.equal(await el('#conversation [data-plan-report]').count(),0);
  assert.equal(await el('#conversation article').count(),3);
  assert.equal(await el('#conversation pre').textContent(),'<b>0.046 eV/Å</b>');
  const [child] = await Promise.all([context.waitForEvent('page'),click('#conversation [target="_blank"]')]);
  await child.locator('#project-return').waitFor();
  await child.waitForFunction(()=>document.title.includes('0.046 eV/Å'));
  assert.equal(await child.evaluate(()=>window.opener),null);
  assert.equal(await child.evaluate(()=>localStorage.getItem('chemistry.session')),lead);
  await child.close();
  await page.bringToFront();

  // A pre-project folder can be reused without posting anything or losing the chosen location.
  await click('#new-project');
  await el('#project-name').fill(' ' + legacy.name + ' ');
  await el('#project-directory').fill('/Users/demo/Desktop/test');
  assert.match(await el('#project-existing').textContent(), /2 条对话/);
  assert.equal(await el('#project-save').textContent(), '另建同名项目');
  for (const width of [1440,390,320]) {
    await page.setViewportSize({width,height:800});
    assert.ok(await el('#project-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await capture(page,`existing-project-${width}`);
  }
  await page.setViewportSize({width:1440,height:900});
  let duplicatePrompt = '';
  page.once('dialog', dialog => { duplicatePrompt = dialog.message(); return dialog.dismiss(); });
  await click('#project-save');
  assert.match(duplicatePrompt, /同名项目/);
  await click('[data-use-project]');
  await visible('#project-enable-row');
  assert.ok(await el('#project-enable').isChecked());
  assert.ok(await el('#project-existing').isHidden());
  assert.equal(await el('#project-save').textContent(), '启用并打开主对话');
  assert.equal(await el('#project-directory').inputValue(), '/Users/demo/Desktop/test');
  await click('#cancel-project');
  await click('#new-project');
  await el('#project-host').selectOption('nd2');
  await el('#project-directory').fill('~/vasp');
  await el('#project-name').fill(legacy.name);
  const stale = page.waitForResponse(r => r.url().endsWith('/' + legacy.id + '/overview'));
  legacy.lead_id = randomUUID();
  await click('[data-use-project]');
  await stale;
  await visible('#project-error');
  assert.match(await el('#project-error').textContent(), /项目已更新/);
  assert.equal(await el('#project-directory').inputValue(), '~/vasp');
  legacy.lead_id = null;
  await el('#project-name').fill(info.name);
  assert.equal(await el('[data-use-project]').textContent(), '打开主对话');
  await click('[data-use-project]');
  await el('#project-dialog').waitFor({state:'hidden'});
  assert.equal(creation, undefined);
  assert.deepEqual(updates, []);

  // A replaced Mac application used to serve new JS from an old Python process.
  await click('#new-project');
  await el('#project-name').fill('势函数训练');
  await el('#project-directory').fill('/fixture/Desktop/test');
  await click('#project-save');
  await visible('#project-error');
  assert.match(await el('#project-error').textContent(), /后台版本过旧/);
  const original = creation;
  for (const width of [1440,768,390]) {
    await page.setViewportSize({width,height:800});
    assert.ok(await el('#project-dialog').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await capture(page,`service-mismatch-${width}`);
  }
  await page.setViewportSize({width:1440,height:900});
  serviceBuild = 'two';
  await focus();
  await page.waitForFunction(()=>document.getElementById('toast').textContent.includes('Chem Code 已更新'));
  assert.equal(await el('#project-name').inputValue(),'势函数训练');
  assert.equal(await el('#project-directory').inputValue(),original.directory);
  await click('#project-save');
  await visible('#project-error');
  assert.deepEqual(creation,original);
  await el('#project-name').fill('New project');
  await el('#project-directory').fill('relative');
  await click('#project-save');
  await visible('#project-error');
  assert.match(await el('#project-error').textContent(), /项目目录无效/);
  assert.equal(await el('#project-directory').getAttribute('aria-invalid'),'true');
  await el('#project-directory').fill('/fixture/Desktop/test');
  assert.ok(await el('#project-error').isHidden());
  assert.equal(await el('#project-directory').getAttribute('aria-invalid'),null);
  await click('#project-close');

  await click('#new-project');
  for (const selector of ['#project-instructions','#project-memory','#project-goal','#project-review']) assert.ok(await el(selector).isHidden());
  await el('#project-name').fill('Cu reference');
  await el('#project-host').selectOption('nd2');
  await click('#project-browse');
  await click('#folder-dialog .folder-item');
  await click('#folder-dialog [data-folder-select]');
  await click('#project-save');
  await visible('#project-error');
  const {request_id, ...created} = creation;
  assert.match(request_id,/^[a-f0-9-]{36}$/);
  assert.deepEqual(created,{name:'Cu reference',coordinated:true,host_id:'nd2',directory:'/fixture/Cu slab'});
  await click('#project-save');
  await visible('#project-error');
  assert.equal(creation.request_id,request_id);
  await el('#project-name').fill('Edited after a lost response');
  await click('#project-save');
  await visible('#project-error');
  assert.notEqual(creation.request_id,request_id);
  await click('#project-close');

  // A slow refresh after creation must respect a newer manual navigation.
  await click('#new-project');
  await el('#project-name').fill(added.name);
  const refreshing = page.waitForRequest(request=>request.url()===`${origin}/api/projects` && request.method()==='GET');
  await click('#project-save');
  await refreshing;
  await click(`[data-session="${worker}"]`);
  await visible('#project-return');
  releaseList();
  await el(`[data-project="${added.id}"]`).waitFor({state:'attached'});
  await visible('#message-input:enabled');
  assert.equal(new URL(page.url()).searchParams.get('session'),worker);
  await click('#project-return');
  await visible('#conversation [data-project-thread]');
  if (await el('#desk-new-task').isVisible()) {
    assert.ok(await el('#project-delegate').isHidden());
    await click('#project-pane-toggle');
  }
  await visible('#project-delegate');

  // Another window enables the folder and then changes the coordinated project.
  await click(`[data-edit-project="${legacy.id}"]`);
  await el('.project-menu').getByRole('menuitem',{name:'项目设置'}).click();
  await el('#project-name').fill('Local rename');
  Object.assign(legacy,{lead_id:randomUUID(),revision:1,instructions:'Shared instructions',memory:'Keep this'});
  legacy.sessions = [{id:legacy.lead_id,title:legacy.name}];
  confirm();
  await click('#delete-project');
  await visible('#project-retry');
  assert.deepEqual(deletes,['0']);
  assert.equal(await el('#project-name').inputValue(),'Local rename');
  confirm();
  await click('#project-retry');
  await visible('#project-instructions');
  assert.equal(await el('#project-instructions').inputValue(),'Shared instructions');
  await el('#project-instructions').fill('Unpublished edit');
  legacy.revision++;
  confirm();
  await click('#delete-project');
  await visible('#project-retry');
  assert.deepEqual(deletes,['0','1']);
  assert.equal(await el('#project-instructions').inputValue(),'Unpublished edit');
  await click('#project-close');

  await manageSubtasks(page);
  await click('#project-memory-edit');
  info.memory = 'Agent update';
  info.revision++;
  await focus();
  await page.waitForFunction(()=>document.getElementById('project-memory').value==='Agent update');
  await el('#project-memory').fill('My local edit');
  info.revision++;
  await click('#project-memory-save');
  await visible('#project-retry');
  assert.equal(await el('#project-memory').inputValue(),'My local edit');
  assert.ok(!('instructions' in updates[0]));
  confirm();
  await click('#project-retry');
  await page.waitForFunction(()=>document.getElementById('project-memory').value==='Agent update');
  await click('#project-memory-cancel');
  await click('#project-edit');
  await el('#project-instructions').fill('Cite references separately.');
  await click('#project-save');
  await el('#project-dialog').waitFor({state:'hidden'});
  assert.equal(info.instructions,'Cite references separately.');
  assert.ok(!('memory' in updates.at(-1)));

  await manageSubtasks(page);
  await visible('[data-stop-thread]');
  thread.request_id = randomUUID();
  confirm();
  await click('[data-stop-thread]');
  await visible('#project-error');
  assert.ok(staleStop);
  await click('#project-add-thread');
  await el('#project-task-name').fill('Check model');
  await el('#project-task').fill('Check the reference units.');
  await el('#project-agent').selectOption('cluster-codex');
  await el('#project-model').selectOption('cluster-model');
  await el('#project-compute').selectOption('nd3');
  assert.deepEqual(await el('#project-compute option').evaluateAll(rows=>rows.map(row=>row.value)),['','nd2','nd3']);
  for (const selector of ['#project-task-submit','#project-message-send']) {
    if (selector === '#project-message-send') {
      await click('#project-inbox');
      await click('#project-mail-more');
      await page.waitForFunction(()=>document.querySelectorAll('.project-message').length===24);
      assert.equal(cursor,messages[19].id);
      assert.match(await el('#project-mail-list').innerText(),/已确认收到/);
      assert.ok(!await el('#project-message-wake').isChecked());
      await el('#project-message-wake').check();
      await el('#project-message').fill('Confirm the threshold.');
    }
    await click(selector);
    await visible('#project-error');
    await click(selector);
    if (selector === '#project-task-submit') await visible('#project-overview');
    else await page.waitForFunction(()=>!document.getElementById('project-message').value);
    assert.deepEqual(posts.at(-1),posts.at(-2));
  }
  assert.equal(posts[0].instance_id,'cluster-codex');
  assert.equal(posts[0].model,'cluster-model');
  assert.equal(posts[0].compute_host,'nd3');
  assert.equal(posts[2].from_session_id,lead);
  assert.equal(posts[2].to_thread_id,worker);
  assert.equal(posts[2].wake,true);
  assert.ok(!await el('#project-message-wake').isChecked());
  await el('#project-message').fill('A note to read later.');
  await click('#project-message-send');
  await visible('#project-error');
  await el('#project-message-wake').check();
  await click('#project-message-send');
  await page.waitForFunction(()=>!document.getElementById('project-message').value);
  assert.equal(posts[4].wake,false);
  assert.equal(posts[5].wake,true);
  assert.notEqual(posts[4].request_id,posts[5].request_id);
  await click('#project-mail-back');
  await page.evaluate(async ()=>(await import('/assets/components/i18n.mjs')).setLanguage('en'));
  assert.equal(await el('#conversation-title').textContent(),'Main chat');
  assert.equal(await el('#project-context-name').textContent(),'已排队');
  for (const width of [1440,768,390,320]) {
    await page.setViewportSize({width,height:800});
    await capture(page,`overview-${width}`);
    assert.ok(await el('#project-dialog').evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+1));
    assert.ok(await el('#project-context').evaluate(bar=>bar.scrollWidth<=bar.clientWidth+1));
    if (width === 390) assert.ok(await el('.project-thread summary span').evaluate(item=>
      Math.abs(item.clientHeight - 2 * parseFloat(getComputedStyle(item).lineHeight)) < 1));
  }
  // Only offer task filters for a non-trivial set. They must survive refresh
  // while the selected category is populated and clear when it is empty.
  info.threads.push(...['Cu(100) · 训练集','吸附能','力误差','外推测试'].map((title,i)=>({
    ...thread,id:randomUUID(),title,status:i ? 'completed' : 'running',pending_approval:false,
  })));
  await click('#project-refresh');
  await visible('#project-thread-filters');
  const filter=key=>'#project-thread-filters [data-filter="'+key+'"]';
  const visibleThreads=()=>el('#project-threads .project-thread:visible').count();
  assert.equal(await visibleThreads(),5);
  await click(filter('attention')+' span');
  assert.equal(await visibleThreads(),1);
  assert.equal(await el('.project-thread:visible').getAttribute('data-thread-id'),thread.id);
  await click(filter('active'));
  assert.equal(await visibleThreads(),1);
  await click('#project-refresh');
  await visible(filter('active')+'[aria-pressed=true]');
  await visible('#project-refresh:enabled');
  assert.equal(await visibleThreads(),1);
  for (const [width,language] of [[390,'en'],[768,'zh-CN'],[1440,'zh-CN']]) {
    await page.setViewportSize({width,height:860});
    await page.emulateMedia({colorScheme:'dark'});
    await page.evaluate(async lang=>(await import('/assets/components/i18n.mjs')).setLanguage(lang),language);
    await capture(page,'threads-'+width);
    assert.ok(await el('#project-dialog').evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+1));
  }
  info.threads[1].status='completed';
  await click('#project-refresh');
  await visible(filter('')+'[aria-pressed=true]');
  assert.equal(await visibleThreads(),5);
  info.threads.splice(1);
  await click('#project-refresh');
  await el('#project-thread-filters').waitFor({state:'hidden'});
  assert.equal(await visibleThreads(),1);
  await click('#project-memory-edit');
  expired = true;
  await click('#project-memory-save');
  await visible('#login-screen');
  assert.ok(await el('#project-dialog').isHidden());
  assert.equal(await el('#project-memory').inputValue(),'');
  assert.equal(await el('#project-instructions').inputValue(),'');
  assert.equal(await el('#project-list').textContent(),'');
  assert.deepEqual(errors,[]);
  console.log('Project browser regression passed.');
} finally {
  await browser.close();
}
