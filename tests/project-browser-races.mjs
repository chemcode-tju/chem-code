// Invoked by project-browser.mjs. Each case gets a clean offline browser context.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function projectClick(page, selector) {
  if (/^\[data-(new-in|edit-project)=/.test(selector)) {
    await page.locator('.project-heading:has(' + selector + ')').hover();
  }
  await page.locator(selector).click();
}

export async function manageSubtasks(page) {
  await page.click('#project-open');
  await page.locator('.project-menu').getByRole('menuitem',{name:/管理子任务|Manage subtasks/}).click();
}

function gate() {
  let release;
  const wait = new Promise(resolve=>{release = resolve;});
  return {wait,release};
}

const cases = {
  async providerCapacity({page,worker,click,route,reply,capture}) {
    const error = 'UNAVAILABLE (code 503): No capacity available for model gemini-test on the server';
    const warnings = Array.from({length:8}, (_,i)=>`\n⚠ API error (attempt ${i+1}): ${error}\n`).join('');
    const log = warnings + `⚠ Our servers are experiencing high traffic right now, please try again in a minute. (${error})\n`;
    await route('/sessions/'+worker, request=>reply(request, {title:'模型状态',messages:[
      {role:'user',content:'你是什么模型？'}, {role:'assistant',content:log},
      {role:'user',content:'核对结果'}, {role:'assistant',content:'Fmax = 0.046 eV/Å'},
    ]}));
    await click(`[data-session="${worker}"]`);
    const note = page.locator('.capacity-notice');
    await note.waitFor();
    assert.match(await note.innerText(),/8 次尝试/);
    assert.equal(await note.locator('pre').textContent(), log);
    assert.ok(await note.locator('pre').isHidden());
    assert.match(await page.innerText('#conversation'),/0.046 eV\/Å/);
    assert.equal(await page.locator('.turn').first().locator('[data-collect-report]').count(),0);
    await page.fill('#message-input','核对模型');
    await click('[data-restore-question]');
    assert.equal(await page.inputValue('#message-input'), '核对模型\n\n你是什么模型？');
    await page.fill('#message-input','');
    for (const width of [1440,390,320]) {
      await page.setViewportSize({width,height:800});
      await capture(page,`model-capacity-${width}`);
      await note.locator('summary').click();
      assert.ok(await note.locator('pre').isVisible());
      assert.ok(await note.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
      await note.locator('summary').click();
    }
  },

  async immediateEntry({page,click,added,input,route,reply,origin}) {
    const saving = gate();
    await route('/api/projects',async (request,next)=>{
      if (request.method() !== 'POST') return next();
      await saving.wait;
      return reply(request,added,201);
    });
    await input.fill('Previous draft');
    await click('#new-project');
    await page.fill('#project-name',added.name);
    assert.equal(await page.textContent('#project-save'), '另建同名项目');
    page.once('dialog', dialog => dialog.accept());
    await click('#project-save');
    try {
      // Browsers can report a textarea behind a modal as editable while
      // ignoring all input. The first paste must wait for the target lead.
      assert.ok(await input.isDisabled(),'Background composer was editable during creation');
      assert.ok(await page.locator('#send-button').isDisabled());
    } finally { saving.release(); }
    await input.fill('First pasted question');
    const [sent] = await Promise.all([page.waitForRequest(`${origin}/chat/requests`),click('#send-button')]);
    assert.equal(sent.postDataJSON().session_id,added.lead_id);
    assert.equal(sent.postDataJSON().message,'First pasted question');
    await click('#project-open');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#project-dialog',{state:'hidden'});
    assert.ok(await input.isEditable(),'Closing a modal must unlock the current chat');
  },

  async creation({page,click,added,info,lead,origin,input,route,reply}) {
    const list = gate();
    let created = false;
    await route('/api/projects',async (request,next)=>{
      if (request.method()==='POST') {
        created = true;
        return reply(request,added,201);
      }
      if (created) {
        await list.wait;
        return reply(request,[info,added]);
      }
      return next();
    });
    try {
      await input.fill('Draft for the original lead');
      await click('#new-project');
      await page.fill('#project-name',added.name);
      await click('#project-save');
      await page.waitForSelector('#project-dialog',{state:'hidden'});
      await input.fill('First question for the new project');
      const [sent] = await Promise.all([page.waitForRequest(`${origin}/chat/requests`),click('#send-button')]);
      assert.equal(sent.postDataJSON().session_id,added.lead_id);
      assert.equal(await page.evaluate(id=>JSON.parse(localStorage.getItem(`chemistry.draft.local.${id}`)).text,lead),
        'Draft for the original lead');
    } finally { list.release(); }
  },

  async partialCreateResponse({page,click,added,route,reply}) {
    const attempts = [];
    await route('/api/projects',(request,next)=>{
      if (request.method()!=='POST') return next();
      attempts.push(request.postDataJSON());
      if (attempts.length===1) return request.route.fulfill({status:201,contentType:'application/json',body:'{"id":'});
      return reply(request,added,201);
    });
    await click('#new-project');
    await page.fill('#project-name',added.name);
    // This fixture lists a same-name project. Only a fresh request should ask to create another.
    page.once('dialog', dialog => dialog.accept());
    await click('#project-save');
    await page.waitForSelector('#project-error',{timeout:2000});
    assert.equal(await page.inputValue('#project-name'),added.name);
    await click('#project-save');
    await page.waitForFunction(id=>new URL(location.href).searchParams.get('session')===id,added.lead_id);
    assert.deepEqual(attempts[0],attempts[1]);
    // An empty overview offers one labelled action, with the toolbar shortcut
    // available again when the user closes the pane or changes tabs.
    const pane = page.locator('#project-pane-toggle');
    await pane.waitFor({state:'visible'});
    if (await pane.getAttribute('aria-expanded')!=='true') await pane.click();
    await click('#desk-tab-threads');
    const emptyTask = page.locator('#desk-thread-list [data-desk="task"]');
    await emptyTask.waitFor({state:'visible'});
    const delegate = page.locator('#project-delegate');
    assert.ok(await delegate.isHidden());
    await click('#desk-tab-materials');
    await delegate.waitFor({state:'visible'});
    await click('#desk-tab-threads');
    assert.ok(await delegate.isHidden());
    await pane.click();
    await delegate.waitFor({state:'visible'});
  },

  async materialUpdates({page,info,lead,route,reply,click,capture}) {
    const pane=page.locator('#project-pane-toggle');
    const files=page.locator('#desk-files');
    const stale=gate();
    const pending=gate();
    let serial=0, version=11;
    const sample=(folder)=>({
      id:'file:'+folder,title:'train.csv',path:folder+'/train.csv',url:'/fixtures/'+folder,
      kind:'data',source:'collection',collection_key:'batch',host:'nd2',job_id:'Cu',
      at:'2026-12-30T06:00:00Z',session_id:lead,
    });
    const data=()=>({project:info,sessions:info.sessions,pins:[],items:[
      {id:'report',kind:'report',source:'note',title:'Report '+version},
      sample('502_1'),sample('501_1'),
    ]});
    await route('/api/chat/activity',req=>reply(req,{version,running:[]}));
    await route('/api/projects/'+info.id+'/space',async req=>{
      const value=data();
      if (++serial===2) { pending.release(); await stale.wait; }
      return reply(req,value);
    });
    if (await pane.getAttribute('aria-expanded')!=='true') await pane.click();
    await click('#desk-tab-materials');
    await files.getByText('Report 11').waitFor();
    const signal=async n=>{
      version=n;
      info.sessions.find(item=>item.id===lead).updated_at='2026-12-31T00:'+n+':00Z';
      const loaded=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/projects');
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
      await loaded;
    };
    try {
      await signal(12);
      await Promise.race([pending.wait,page.waitForTimeout(1600)]);
      assert.equal(serial,2);
      assert.match(await files.innerText(),/Report 11/);
      await signal(13);
      await files.getByText('Report 13').waitFor();
      stale.release();
      await page.waitForTimeout(90);
      assert.equal(serial,3);
      assert.doesNotMatch(await files.innerText(),/Report 1[12]/);
      assert.match(await files.innerText(),/502_1\//);
      assert.match(await files.innerText(),/501_1\//);
      await capture(page,'materials-updated');
      await click('#desk-tab-threads');
      await signal(14);
      await page.waitForTimeout(120);
      assert.equal(serial,3);
      await click('#desk-tab-materials');
      await files.getByText('Report 14').waitFor();
      assert.equal(serial,4);
    } finally { stale.release(); }
  },

  async switching({page,worker,input,route}) {
    const history = gate();
    await route(`/sessions/${worker}`,async (_,next)=>{await history.wait;return next();});
    try {
      await input.fill('Main chat draft');
      const locked = await page.evaluate(id=>{
        localStorage.setItem(`chemistry.draft.local.${id}`,JSON.stringify({text:'Original worker draft'}));
        document.querySelector(`[data-session="${id}"]`).click();
        window.dispatchEvent(new Event('pagehide'));
        return document.querySelector('#message-input').disabled;
      },worker);
      assert.ok(locked,'The composer must be locked as soon as the target chat changes');
      history.release();
      await page.waitForSelector('#project-return');
      assert.equal(await input.inputValue(),'Original worker draft');
    } finally { history.release(); }
  },

  async unavailableHistory({page,click,worker,route,reply,input}) {
    let attempts = 0;
    await route(`/sessions/${worker}`,request=>{
      if (++attempts===1) return reply(request,{error:{message:'Reconnecting'}},503);
      return reply(request,{title:'Worker',messages:[{role:'assistant',content:'Recovered worker history'}],updated_at:'1'});
    });
    await page.evaluate(id=>localStorage.setItem(`chemistry.draft.local.${id}`,JSON.stringify({text:'My worker correction'})),worker);
    await click(`[data-session="${worker}"]`);
    await page.getByText('Recovered worker history').waitFor({timeout:3000});
    assert.equal(new URL(page.url()).searchParams.get('session'),worker);
    assert.equal(await input.inputValue(),'My worker correction');
  },

  async delayedPoll({page,click,lead,worker,route,origin}) {
    const old = gate();
    await route(`/sessions/${worker}/chat-requests`,async (_,next)=>{await old.wait;return next();});
    try {
      const poll = id=>page.waitForRequest(`${origin}/sessions/${id}/chat-requests?compact=true`,{timeout:2500});
      await Promise.all([poll(worker),click(`[data-session="${worker}"]`)]);
      await Promise.all([poll(lead),click('#project-return')]);
    } finally { old.release(); }
  },

  async agentBinding({page,click,input,worker,route,reply,origin}) {
    let attempts = 0;
    await route(`/api/agents/sessions/${worker}`,request=>{
      if (++attempts===1) return reply(request,{error:{message:'Could not load worker configuration'}},503);
      return reply(request,{backend:'builtin',model:'worker-model',instance_id:'local-builtin',host_id:'local'});
    });
    await click(`[data-session="${worker}"]`);
    await page.waitForSelector('#project-return');
    await input.fill('Use the worker model');
    const [sent] = await Promise.all([page.waitForRequest(`${origin}/chat/requests`),click('#send-button')]);
    assert.equal(sent.postDataJSON().session_id,worker);
    assert.equal(sent.postDataJSON().model,'worker-model');
  },

  async approvalScope({page,lead,worker,route,reply}) {
    const item = {id:randomUUID(),title:'Action in the lead only',details:{host:'fixture'}};
    await route(`/api/agents/sessions/${lead}/approvals`,request=>reply(request,{items:[item]}));
    await page.waitForSelector('[data-approval-id]');
    const cleared = await page.evaluate(id=>{
      document.querySelector(`[data-session="${id}"]`).click();
      return !document.querySelector('[data-approval-id]');
    },worker);
    assert.ok(cleared,'Do not expose approvals from another thread during navigation');
  },

  async explicitModelChange({page,click,lead,route,reply}) {
    const saves = [];
    await route(`/api/agents/sessions/${lead}`,(request,next)=>{
      if (request.method()!=='PUT') return next();
      const body = request.postDataJSON();
      saves.push(body);
      // A one-time choice must stay one-time even if an API echoes the field.
      return reply(request,body);
    });
    await click('#agent-picker');
    await click('#conversation-model-panel [data-value="cluster-model"]');
    await page.waitForSelector('#conversation-model-panel:not([aria-busy])');
    await page.keyboard.press('Escape');
    await click('#permission-picker');
    await click('.permission-menu [data-row="0"]');
    assert.equal(await page.isVisible('#location-choices'),false);
    await click('#chat-summary-toggle');
    await click('#summary-adjust');
    await click('#monitor-picker');
    await page.getByRole('menuitemradio',{name:'nd2'}).click();
    await page.waitForSelector('#monitor-picker:enabled');
    await click('#summary-close');
    assert.equal(await page.isVisible('#location-choices'),false);
    assert.equal(saves.length,3);
    assert.equal(saves[0].refresh_instance,true);
    assert.equal(saves[1].permission,'user');
    assert.equal(saves[2].monitor_host,'nd2');
    assert.ok(saves.slice(1).every(body=>!body.refresh_instance));
  },

  async slowActivity({page,info,route,reply,origin}) {
    const first = gate(), later = gate();
    let requests = 0;
    const focus = ()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    const activity = `${origin}/api/chat/activity`;
    await Promise.all([page.waitForResponse(activity),focus()]);
    await route('/api/chat/activity',async request=>{
      await (++requests===1 ? first : later).wait;
      return reply(request,{version:99,running:[]});
    });
    try {
      info.name = 'Changes from another window';
      await Promise.all([page.waitForRequest(activity),focus()]);
      await focus();
      first.release();
      await page.waitForFunction(name=>document.querySelector('#project-context-name').textContent===name,info.name,{timeout:2500});
    } finally { first.release(); later.release(); }
  },

  async secondWindow({context,page,origin,lead,worker,input}) {
    const child = await context.newPage();
    await child.goto(`${origin}/?session=${lead}&project_window=1`);
    await child.waitForSelector('#project-open');
    await input.fill('Edited in the original window');
    await child.click(`[data-session="${worker}"]`);
    await child.waitForSelector('#project-return');
    const text = await page.evaluate(id=>JSON.parse(localStorage.getItem(`chemistry.draft.local.${id}`)).text,lead);
    assert.equal(text,'Edited in the original window','A stale window must not flush its unchanged draft over another window');
  },

  async projectDrafts({click,info,added,input}) {
    await click(`[data-new-in="${info.id}"]`);
    await input.fill('Unsent in project A');
    await click(`[data-new-in="${added.id}"]`);
    assert.equal(await input.inputValue(),'');
    await input.fill('Unsent in project B');
    await click(`[data-new-in="${info.id}"]`);
    assert.equal(await input.inputValue(),'Unsent in project A');
    await click(`[data-new-in="${added.id}"]`);
    assert.equal(await input.inputValue(),'Unsent in project B');
  },

  async projectAttachments({page,click,info,added,route,reply}) {
    const file = {id:randomUUID(),name:'A-only.txt',size:7};
    await route('/api/files',request=>reply(request,file));
    await click(`[data-new-in="${info.id}"]`);
    await page.setInputFiles('#file-picker',{name:file.name,mimeType:'text/plain',buffer:Buffer.from('Fixture')});
    await page.waitForSelector('#attachment-list .attachment-chip');
    await click(`[data-new-in="${added.id}"]`);
    assert.equal(await page.locator('#attachment-list .attachment-chip').count(),0);
    await click(`[data-new-in="${info.id}"]`);
    assert.match(await page.innerText('#attachment-list'),/A-only/);
  },

  async attachmentHandoff({page,click,info,route,reply,input,origin}) {
    const session = randomUUID(), file = {id:randomUUID(),name:'Attached-once.txt',size:7};
    let outbound;
    await route('/api/files',request=>reply(request,file));
    await route('/sessions',(request,next)=>request.method()==='POST' ? reply(request,{id:session,title:'New chat'}) : next());
    await route('/chat/requests',request=>{
      outbound = request.postDataJSON();
      return reply(request,{error:{message:'Uncertain delivery'}},503);
    });
    await click(`[data-new-in="${info.id}"]`);
    await page.setInputFiles('#file-picker',{name:file.name,mimeType:'text/plain',buffer:Buffer.from('Fixture')});
    await page.waitForSelector('#attachment-list .attachment-chip');
    await input.fill('Use this one attachment');
    await click('#send-button');
    await page.waitForSelector('#retry-message');
    await click(`[data-new-in="${info.id}"]`);
    assert.equal(await page.locator('#attachment-list .attachment-chip').count(),0);
    await page.goto(`${origin}/?session=${session}`);
    await page.waitForSelector('#retry-message');
    assert.match(await page.innerText('#attachment-list'),/Attached-once/);
    // The recovered receipt consumes its own files, keeping the next draft intact.
    await route('/api/files',request=>reply(request,{...file,id:randomUUID(),name:'Next.txt'}));
    await page.setInputFiles('#file-picker',{name:'Next.txt',mimeType:'text/plain',buffer:Buffer.from('Fixture')});
    await page.waitForFunction(()=>document.querySelectorAll('#attachment-list .attachment-chip').length===2);
    await input.fill('A later question');
    await route(`/sessions/${session}/chat-requests`,request=>reply(request,{
      updated_at:'1',requests:[{id:outbound.request_id,session_id:session,body:outbound,status:'completed'}],
    }));
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForSelector('#retry-message',{state:'hidden'});
    assert.equal(await input.inputValue(),'A later question');
    assert.deepEqual(await page.locator('#attachment-list a.file-open[download]').allTextContents(),['Next.txt']);
  },

  async uncertainSend({input,page,click,route,reply}) {
    const slow = gate(), sent = [];
    await route('/chat/requests',async request=>{
      const body = request.postDataJSON();
      sent.push(body);
      if (sent.length === 1) {
        await slow.wait;
        return reply(request,{id:randomUUID(),status:"queued"});
      }
      return reply(request,{id:body.request_id,status:"completed"});
    });
    await input.fill("Repeat only after confirmation");
    try {
      await Promise.all([page.waitForRequest(request=>new URL(request.url()).pathname==="/chat/requests"),click('#send-button')]);
      await page.waitForSelector('#chat-form[aria-busy="true"]');
      await page.locator('#chat-form').evaluate(form=>form.requestSubmit());
      assert.equal(sent.length,1);
    } finally { slow.release(); }
    await page.waitForSelector('#retry-message');
    assert.equal(await input.inputValue(),"Repeat only after confirmation");
    await click('#send-button');
    await page.waitForSelector('#retry-message',{state:'detached'});
    await page.waitForSelector('#chat-form[aria-busy="false"]');
    assert.equal(sent.length,2);
    assert.deepEqual(sent[1],sent[0],"Retrying an unchanged draft keeps its original request id");
    assert.equal(await input.inputValue(),"");
  },

  async changedFilesAfterDisconnect({page,click,route,reply,input,origin}) {
    const original = {id:randomUUID(),name:'old.txt',size:7};
    const replacement = {id:randomUUID(),name:'next.txt',size:7};
    const sent = [];
    await route('/chat/requests',request=>{
      const body = request.postDataJSON();
      sent.push(body);
      if (sent.length < 3) return reply(request,{error:{message:'Uncertain delivery'}},503);
      return reply(request,{id:body.request_id,status:'completed'});
    });
    async function attach(file) {
      await route('/api/files',request=>reply(request,file));
      await page.setInputFiles('#file-picker',{name:file.name,mimeType:'text/plain',buffer:Buffer.from('Fixture')});
      await page.waitForSelector(`[data-remove-file="${file.id}"]`);
    }
    const send = async selector => {
      await Promise.all([page.waitForResponse(origin+'/chat/requests'),click(selector)]);
      await page.waitForSelector('#chat-form[aria-busy="false"]');
    };
    await attach(original);
    await input.fill('Read this attachment');
    await send('#send-button');
    await page.locator("#attachment-list .attachment-chip").hover();
    await click(`[data-remove-file="${original.id}"]`);
    await attach(replacement);
    await send('#retry-message');
    assert.deepEqual(sent[1],sent[0],"The retry button sends the original request, including its original files");
    await send('#send-button');
    assert.deepEqual(sent[2].file_ids,[replacement.id],"The main composer sends the visibly selected attachment");
    assert.notEqual(sent[2].request_id, sent[0].request_id);
    assert.equal(await page.locator('#attachment-list .attachment-chip').count(),0);
  },

  async consecutiveSends({page,click,lead,route,reply,input}) {
    const sidebar = gate(), firstPoll = gate(), sent = [];
    let delayed = false;
    await route('/api/projects',async (_,next)=>{
      if (sent.length===1) await sidebar.wait;
      return next();
    });
    await route('/chat/requests',request=>{
      const body = request.postDataJSON();
      const receipt = {id:body.request_id,body,session_id:lead,status:'queued',editable:true};
      sent.push(receipt);
      return reply(request,receipt,202);
    });
    await route(`/sessions/${lead}/chat-requests`,async request=>{
      const requests = sent.slice();
      if (requests.length===1) { delayed = true; await firstPoll.wait; }
      return reply(request,{requests,updated_at:'1'});
    });
    try {
      await input.fill('First queued message');
      await click('#send-button');
      await page.waitForSelector('[data-receipt]');
      await input.fill('Second queued message');
      await page.waitForSelector('#send-button:enabled',{timeout:1800});
      await click('#send-button');
      await page.waitForFunction(()=>document.querySelectorAll('[data-receipt]').length===2);
      assert.equal(delayed,true);
      sidebar.release();
      firstPoll.release();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      assert.equal(await page.locator('[data-receipt]').count(),2);
      assert.deepEqual(sent.map(row=>row.body.message),['First queued message','Second queued message']);
    } finally { sidebar.release(); firstPoll.release(); }
  },

  async retiredReceipts({page,route,reply,lead}) {
    const failed = {session_id:lead,status:'failed',error:'Historical request failed'};
    const requests = [
      {...failed,id:randomUUID(),retryable:false,body:{message:''}},
      {...failed,id:randomUUID(),retryable:false,body:{message:'Quarantined'}},
      {...failed,id:randomUUID(),body:{session_id:lead,message:'Valid older message'}},
    ];
    await route(`/sessions/${lead}/chat-requests`,request=>reply(request,{updated_at:'1',requests}));
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(()=>document.querySelectorAll('[data-receipt]').length===3);
    assert.deepEqual(await page.locator('[data-retry-request]').evaluateAll(nodes=>nodes.map(n=>n.dataset.retryRequest)),[requests[2].id]);
    assert.equal(await page.locator(`[data-receipt="${requests[0].id}"] .user-message`).count(),0);
    requests[2].retryable = false;
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForSelector('[data-retry-request]',{state:'detached'});
  },

  async retryIdentity({page,click,route,reply,lead,origin,input}) {
    // A saved worker prompt may omit optional fields. Adding defaults changes
    // the persisted body, and generating a new id would start an unrelated turn.
    const body = {session_id:lead,message:'A failed worker request',file_ids:[randomUUID()]};
    const item = {id:randomUUID(),session_id:lead,status:'failed',body};
    await route(`/sessions/${lead}/chat-requests`,request=>reply(request,{updated_at:'1',requests:[item]}));
    await route('/api/files',request=>reply(request,{id:randomUUID(),name:'Next-draft.txt',size:7}));
    let attempts = 0;
    await route('/chat/requests',request=>++attempts===1
      ? reply(request,{error:{message:'Retry interrupted'}},503) : reply(request,{...item,status:'queued'}));
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.setInputFiles('#file-picker',{name:'Next-draft.txt',mimeType:'text/plain',buffer:Buffer.from('Fixture')});
    await page.waitForSelector('#attachment-list .attachment-chip');
    await input.fill('Do not replace this draft');
    const saved = ()=>page.evaluate(id=>localStorage.getItem(`chemistry.draft.local.${id}`),lead);
    const draft = await saved();
    for (let attempt=0;attempt<2;attempt++) {
      const [retry] = await Promise.all([
        page.waitForResponse(`${origin}/chat/requests?retry=true`),click('[data-retry-request]'),
      ]);
      await page.waitForSelector('#chat-form[aria-busy="false"]');
      assert.deepEqual(retry.request().postDataJSON(),{...body,request_id:item.id});
      assert.equal(await saved(),draft);
      assert.equal(await input.inputValue(),'Do not replace this draft');
      assert.equal(await page.textContent('#attachment-list a.file-open[download]'),'Next-draft.txt');
    }
    // The server can fail again before the first poll with exactly the same
    // error and timestamp. Its receipt must replace the optimistic queued row.
    await page.waitForSelector(`[data-retry-request="${item.id}"]`,{timeout:1800});
  },

  async assignment({page,origin,click,info,input,route,reply}) {
    const session = randomUUID(), operations = [];
    await route('/sessions', (request,next)=>request.method()==='POST' ? reply(request,{id:session,title:'New chat'}) : next());
    await route(`/api/projects/sessions/${session}`,request=>{
      operations.push(request.postDataJSON().project_id);
      return operations.length===1 ? reply(request,{error:{message:'Temporarily offline'}},503) : reply(request,{});
    });
    await route('/chat/requests', (request,next)=>{operations.push('sent');return next();});
    await click(`[data-new-in="${info.id}"]`);
    await input.fill('For this project only');
    await click('#send-button');
    const [sent] = await Promise.all([page.waitForResponse(`${origin}/chat/requests`),click('#retry-message')]);
    assert.equal(sent.request().postDataJSON().session_id,session);
    assert.deepEqual(operations,[info.id,info.id,'sent']);
  },

  async memoryReload({page,click,info,route,reply}) {
    const overview = `/api/projects/${info.id}/overview`;
    const slow = gate();
    let reload = false;
    await route(overview,async (request,next)=>{
      if (request.method()==='PUT') return reply(request,{error:{code:'project_changed'}},409);
      if (reload) await slow.wait;
      return next();
    });
    try {
      await manageSubtasks(page);
      await click('#project-memory-edit');
      await page.fill('#project-memory','Original draft');
      await click('#project-memory-save');
      await page.waitForSelector('#project-retry');
      reload = true;
      page.once('dialog',dialog=>dialog.accept());
      await click('#project-retry');
      await page.fill('#project-memory','Typed after confirming the reload');
      slow.release();
      await page.waitForSelector('#project-dialog:not([aria-busy])');
      assert.equal(await page.inputValue('#project-memory'),'Typed after confirming the reload');
      await page.waitForSelector('#project-retry');
    } finally { slow.release(); }
  },

  async collaborativeMemory({page,context,origin,info,click,route,reply,capture}) {
    const other = await context.newPage();
    const overview = `/api/projects/${info.id}/overview`;
    let interrupt = false;
    await route('/api/chat/activity',request=>reply(request,{version:info.revision,running:[]}));
    await route(overview,request=>{
      if (request.method()==='PUT') {
        Object.assign(info,request.postDataJSON(),{revision:info.revision+1});
      } else if (interrupt && request.page===page) {
        interrupt = false;
        return reply(request,{error:{message:'Transient outage'}},503);
      }
      return reply(request,info);
    });
    await other.goto(`${origin}/?session=${info.lead_id}&project_window=1`);
    await manageSubtasks(other);
    await page.bringToFront();
    await manageSubtasks(page);
    await click('#project-memory-edit');
    async function editElsewhere(text) {
      await other.click('#project-memory-edit');
      await other.fill('#project-memory',text);
      await other.click('#project-memory-save');
      await other.waitForSelector('#project-overview');
      await page.bringToFront();
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    }
    interrupt = true;
    await editElsewhere('Confirmed by the other window');
    await page.waitForSelector('#project-retry');
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(()=>document.querySelector('#project-memory').value==='Confirmed by the other window');
    await page.fill('#project-memory','An unsaved note');
    await editElsewhere('A newer revision');
    await page.waitForSelector('#project-retry');
    assert.equal(await page.inputValue('#project-memory'),'An unsaved note');
    await capture(page,'memory-conflict');
  },

  async inbox({page,click,info,worker,lead,route,reply,capture}) {
    const peer = randomUUID(), inbox = `/api/projects/${info.id}/messages`;
    info.threads.push({id:peer,title:'Check solvent',status:'idle'});
    const peerMessage = {id:randomUUID(),from_session_id:peer,to_thread_id:lead,message:'Check water'};
    let items = [peerMessage];
    await route(inbox,request=>reply(request,{items}));
    await manageSubtasks(page);
    await click('#project-inbox');
    await page.setViewportSize({width:390,height:800});
    await page.evaluate(()=>{document.documentElement.dataset.theme = 'dark';});
    await page.selectOption('#project-recipient',worker);
    await page.fill('#project-message','For the first worker only');
    await page.check('#project-message-wake');
    await click(`[data-reply-thread="${peer}"]`);
    assert.equal(await page.inputValue('#project-recipient'),peer);
    assert.equal(await page.inputValue('#project-message'),'','Replying to a different worker must not readdress an unsent draft');
    assert.ok(!await page.isChecked('#project-message-wake'));
    await page.fill('#project-message','Reply to the other worker');
    await page.selectOption('#project-recipient',worker);
    assert.equal(await page.inputValue('#project-message'),'For the first worker only');
    items = [{...peerMessage,id:randomUUID(),message:'Cross-window delivery'},...items];
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.locator('#project-mail-list').getByText('Cross-window delivery').waitFor();
    assert.equal(await page.locator(`[data-reply-thread="${peer}"]`).count(),2);
    assert.ok(!(await page.innerText('#project-mail-list')).includes(peer));
    assert.equal(await page.inputValue('#project-recipient'),worker);
    assert.equal(await page.inputValue('#project-message'),'For the first worker only');
    await capture(page,'inbox-dark-390');
  },

  async sendReceipt({page,click,info,route,reply}) {
    let count = 0, offline = false;
    await route(`/api/projects/${info.id}/messages`,request=>{
      if (request.method()==='POST') {
        offline = true;
        count++;
        return reply(request,{...request.postDataJSON(),id:randomUUID(),source:'user',status:'queued'});
      }
      return offline ? reply(request,{error:{message:'Offline after sending'}},503) : reply(request,{items:[]});
    });
    await manageSubtasks(page);
    await click('#project-inbox');
    await page.check('#project-message-wake');
    await page.fill('#project-message','Follow-up one');
    await click('#project-message-send');
    await page.waitForSelector('#project-retry');
    assert.match(await page.innerText('#project-mail-list'),/Follow-up one/);
    await page.fill('#project-message','Follow-up two');
    await click('#project-message-send');
    await page.waitForSelector('#project-retry');
    assert.equal(count,2);
    assert.equal(await page.locator('.project-message').count(),2);
    assert.match(await page.innerText('.project-message:first-child'),/Follow-up two/);
  },
};

export async function projectRaceTests({browser,serve,origin,info:base,added,capture}) {
  const failures = [];
  for (const [name,exercise] of Object.entries(cases)) {
    const context = await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}});
    context.setDefaultTimeout(5000);
    context.setDefaultNavigationTimeout(20000);
    const info = structuredClone(base), lead = info.lead_id, worker = info.threads[0].id;
    const errors = [];
    context.on('page',tab=>tab.on('pageerror',error=>errors.push(String(error))));
    const handlers = new Map();
    const route = (path,handler)=>handlers.set(path,handler);
    const reply = (request,json,status=200)=>request.route.fulfill({json,status});
    await context.route('**/*',async raw=>{
      const request = raw.request(), path = new URL(request.url()).pathname;
      const handle = handlers.get(path);
      const next = ()=>{
        if (path==='/api/projects') return raw.fulfill({json:name==='creation' ? [info] : [info,added]});
        if (path===`/api/projects/${info.id}/overview`) return raw.fulfill({json:info});
        if (path==='/chat/requests') return raw.fulfill({json:{id:request.postDataJSON().request_id,status:'completed'}});
        return serve(raw);
      };
      return handle ? handle({route:raw,page:request.frame().page(),method:()=>request.method(),postDataJSON:()=>request.postDataJSON()},next) : next();
    });
    try {
      const page = await context.newPage();
      await page.goto(`${origin}/?session=${lead}`);
      await page.waitForSelector('#project-open');
      await exercise({page,context,origin,info,added,lead,worker,route,reply,capture,input:page.locator('#message-input'),click:selector=>projectClick(page,selector)});
      assert.deepEqual(errors,[]);
    } catch (error) {
      failures.push(`${name} — ${error.stack}`);
    } finally { await context.close(); }
  }
  assert.equal(failures.length,0,failures.join('\n'));
  console.log(`Project concurrency regression passed (${Object.keys(cases).length} isolated scenarios).`);
}
