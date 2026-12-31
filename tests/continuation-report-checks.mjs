import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

/** Run inside the continuation fixture's origin. All jobs, submissions and materials are synthetic. */
export async function verifyBatchReports({page,el,click,visible,hidden,capture,refresh,view,rows,snapshot,
  project,other,available,writes,api,library,report,spaceReads}) {
  const tab='#continuation-views [data-view="batches"]';
  const create='#continuation-new-report', modal='#continuation-report[open]', group='#continuation-group';
  const picked=el('[data-cont-action="pick"]');
  const setLanguage=language=>page.evaluate(async lang=>{ (await import('/assets/components/i18n.mjs')).setLanguage(lang); },language);
  const showList=()=>el('#continuation-views').evaluate(node=>node.scrollIntoView({block:'start'}));
  const initial=writes.length;
  await hidden(tab);
  snapshot.batches=[];
  snapshot.available=['30501','30502','30503'].map((job_id,i)=>({...available,job_id,
    title:'训练集 · 复核 '+(i+1),host:i===2?'nd3':'nd2'}));
  await refresh();
  await visible(tab);
  await view('available');
  await click('#continuation-all');
  assert.ok(await el(group).isDisabled());
  await visible('#continuation-group-hint');
  await picked.last().uncheck();
  await hidden('#continuation-group-hint');
  assert.equal(await el(group).innerText(),'整批汇报 2 项');
  assert.match(await el('#continuation-batch').innerText(),/逐个关注 2 项/);
  await showList();
  await capture('batch-select');
  await click(group);
  await visible(modal);
  assert.ok(await el('#report-host').isDisabled());
  assert.equal(await el('#report-host').inputValue(),'nd2');
  assert.equal(await el('#report-ids').inputValue(),'30501, 30502');
  await page.keyboard.press('Escape');
  await hidden(modal);
  assert.equal(writes.length,initial);
  await click(group);
  await el('#report-title').fill('训练集 · 对照');
  await click('#report-create');
  await hidden(modal);
  await visible(tab+'[aria-pressed=true]');
  await visible('.report-row');
  const current=snapshot.batches[0];
  assert.deepEqual(writes.at(-1),{path:api+'/batches',method:'POST',data:{
    project_id:project,host:'nd2',job_ids:['30501','30502'],title:'训练集 · 对照',
    submitted:{'30501':available.submitted,'30502':available.submitted},
  }});
  assert.equal(writes.length,initial+1);
  assert.match(await rows.innerText(),/已结束 1 \/ 2/);
  await click('.report-members summary');
  assert.match(await rows.innerText(),/COMPLETED.*2026-12-26.*0:0/);
  assert.match(await rows.innerText(),/RUNNING/);
  current.updated_at+=120;
  current.members[1].state='COMPLETING';
  await refresh();
  await el('.report-members[open]').filter({hasText:'COMPLETING'}).waitFor();
  const cancel='[data-cont-action="batch-cancel"]';
  page.once('dialog',dialog=>dialog.dismiss());
  await click(cancel);
  assert.equal(writes.length,initial+1);
  page.once('dialog',dialog=>dialog.accept());
  await click(cancel);
  await hidden(cancel);
  assert.deepEqual(writes.at(-1),{path:api+'/batches/'+current.id+'/cancel',method:'POST',data:{project_id:project}});
  assert.match(await rows.innerText(),/已停止等候/);
  await click('.report-members summary');

  // Independently add completed arrays, including local timing, conflict recovery and retries.
  await click(create);
  await el('#report-host').selectOption('nd3');
  await el('#report-ids').fill('32001_1 至 32002_5');
  await click('#report-create');
  assert.match(await el('#report-error').innerText(),/同一数组/);
  assert.equal(writes.length,initial+2);
  const ids=[32001,32002].flatMap(parent=>Array.from({length:5},(_,i)=>parent+'_'+(i+1)));
  const source='32001_1 至 32001_5, 32002_1 至 32002_5，32001_1';
  await el('#report-ids').fill(source);
  assert.equal(await el('#report-count').innerText(),'已选 10 项');
  await el('#report-title').fill('冲突');
  await el('#report-instruction').fill('对比各组验证集力误差，标出异常作业。');
  await hidden('#report-after');
  await click('#report-timing summary');
  await el('#report-after').fill('2020-01-10T17:50');
  await click('#report-create');
  assert.match(await el('#report-error').innerText(),/未来的本地时间/);
  assert.equal(writes.length,initial+2);
  const time=await page.evaluate(()=>{
    const date=new Date(Date.now()+86400000);
    return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
  });
  const seconds=await page.evaluate(text=>new Date(text).getTime()/1000,time);
  await el('#report-after').fill(time);
  await click('#report-create');
  await el('#report-error').filter({hasText:'作业已有接续安排'}).waitFor();
  assert.equal(await el('#report-ids').inputValue(),source);
  assert.equal(await el('#report-after').inputValue(),time);
  await el('#report-title').fill('两组势函数训练');
  await capture('batch-dialog');
  await page.setViewportSize({width:390,height:844});
  await capture('batch-dialog-phone');
  await click('#report-create');
  await hidden(modal);
  await rows.filter({hasText:'两组势函数训练'}).waitFor();
  assert.deepEqual(writes.at(-1),{path:api+'/batches',method:'POST',data:{
    project_id:project,host:'nd3',job_ids:ids,title:'两组势函数训练',instruction:'对比各组验证集力误差，标出异常作业。',report_after:seconds,
  }});
  const history=snapshot.batches[0];
  history.progress_id='note:progress';
  const item={...report,host:history.host,collection_key:history.id,job_id:history.title,
    id:history.progress_id,kind:'progress',title:'本批进展',body:'已核对十项作业。'};
  library.items=[item,{...item,id:'note:unrelated',collection_key:current.id,title:'另一个批次'}];
  await refresh();
  await click('[data-cont-action="batch-progress"]');
  await visible('#project-space[open] .ps-reading');
  assert.equal(spaceReads.at(-1),'?collection='+history.id);
  assert.match(await el('.ps-reading').innerText(),/已核对十项作业/);
  await click('[data-ps-action="close"]');
  history.status='failed';
  history.detail='暂时无法读取';
  await refresh();
  const retry='[data-cont-action="batch-retry"]';
  page.once('dialog',dialog=>dialog.accept());
  await click(retry);
  await hidden(retry);
  assert.deepEqual(writes.at(-1),{path:api+'/batches/'+history.id+'/retry',method:'POST',data:{project_id:project}});
  history.status='delivered';
  history.done=history.total;
  history.detail='';
  history.report_id='note:batch-report';
  history.members.forEach(row=>Object.assign(row,{state:'COMPLETED',exit_code:'0:0'}));
  library.items.push({...item,id:history.report_id,kind:'report',title:'训练结果',body:'验证集力误差为 0.046 eV/Å。'});
  await refresh();
  await visible('[data-cont-action="batch-report"]');
  await el('.report-members summary').first().click();
  await showList();
  await capture('batch-list-phone');
  await page.setViewportSize({width:1440,height:900});
  await showList();
  await capture('batch-list');
  await click('[data-cont-action="batch-report"]');
  await visible('#project-space[open] .ps-reading');
  assert.equal(spaceReads.at(-1),'?collection='+history.id);
  assert.match(await el('.ps-reading').innerText(),/0\.046 eV\/Å/);
  assert.match(await el('#ps-job').innerText(),/nd3 · 两组势函数训练/);
  await click('[data-ps-action="back"]');
  assert.equal(await el('#ps-content [data-ps-item]').count(),2);
  assert.doesNotMatch(await el('#ps-content').innerText(),/另一个批次/);
  await click('[data-ps-action="close"]');
  await el('#continuation-search').fill('#32001_3');
  assert.equal(await rows.count(),1);
  await el('#continuation-project').selectOption(other);
  assert.equal(await rows.count(),0);
  assert.ok(await el(create).isDisabled());
  await el('#continuation-project').selectOption(project);
  assert.equal(await rows.count(),2);
  await page.setViewportSize({width:768,height:950});
  await setLanguage('en');
  await showList();
  await capture('batch-list-en');
  await click(create);
  await visible(modal);
  assert.equal(await el('#report-heading').innerText(),'New batch report');
  await capture('batch-dialog-en');
  await click('#report-cancel');
  await hidden(modal);
  snapshot.assistant.hosts.forEach(row=>row.stale=true);
  await refresh();
  await visible('#continuation-new-report:disabled');
  assert.match(await el('#continuation-hint').innerText(),/Wait for the monitor/);
  await setLanguage('zh-CN');
  assert.equal(writes.length,initial+5);
}

/** The notice has a receipt, never a synthetic user message or inferred Markdown link. */
export async function verifyBatchNotices({page,el,click,visible,hidden,capture,origin,snapshot,project,other,
  messages,lead,worker,writes,api,library,report,spaceReads}) {
  const initial=writes.length;
  const batch={...snapshot.batches[0],project_id:project,status:'running',report_id:'',request_id:randomUUID()};
  const foreign={...batch,project_id:other,id:randomUUID(),request_id:randomUUID()};
  snapshot.batches=[batch,foreign];
  snapshot.jobs=[];
  snapshot.events=[];
  snapshot.assistant.hosts.forEach(row=>row.stale=false);
  const event={role:'assistant',task_event:'continuation:'+batch.request_id,
    content:'**整批汇报** · 两组势函数训练\n\n10 个作业已结束，已保存 126 份资料。\n\n本批共用一次主对话接续。'};
  messages.set(lead,[
    {role:'user',content:'训练完成后，统一汇报这批作业。'},
    {role:'assistant',content:'已登记两组训练。'},
    event,
    {...event,task_event:'continuation:'+foreign.request_id,content:'另一项目的批次'},
    {...event,task_event:'continuation:'+randomUUID(),content:'普通接续通知'},
    {role:'assistant',content:'**整批汇报** · 两组势函数训练\n\n本批数据已归档，验证集力误差仍需复核。'},
  ]);
  messages.set(worker,[event]);
  const base={...report,host:batch.host,collection_key:batch.id,job_id:batch.title,state:'COMPLETED',session_id:lead};
  const files=Array.from({length:126},(_,index)=>{
    const file_id=randomUUID(), name=`nd3-batch-7a44f12e-${index}-energy.csv`;
    return {id:'upload:'+file_id,file_id,title:'energy.csv',name,path:`frame-${index}/energy.csv`,kind:'data',size:820,
      group:'upload:'+name,version:1,versions:1,url:'/fixtures/'+file_id,source:'collection',at:report.at,
      host:batch.host,collection_key:batch.id,job_id:batch.title,state:'COMPLETED',session_id:lead};
  });
  library.truncated=true;
  library.items=[...files,{...base,id:batch.progress_id,kind:'progress',title:'训练进展',body:'已确认整批终态。'},
    {...base,id:'note:unrelated',collection_key:foreign.id,title:'同名的另一批'}];
  const materials='#conversation [data-batch-open="materials"]';
  const read='#conversation [data-batch-open="report"]';
  const close='[data-ps-action="close"]';
  await page.setViewportSize({width:1440,height:900});
  await page.goto(origin+'/?session='+lead);
  await visible(materials);
  await hidden(read);
  assert.equal(await el('#conversation .batch-actions').count(),1);
  assert.equal(await el('#conversation [data-batch-event]:visible').count(),1);
  assert.doesNotMatch(await el('#conversation').innerText(),/另一项目的批次|普通接续通知/);
  assert.match(await el('#conversation').innerText(),/已保存 126 份资料/);
  assert.doesNotMatch(await el('#conversation').innerText(),/本批共用一次主对话接续/);
  assert.match(event.content,/本批共用一次主对话接续/);
  assert.match(await el('#conversation .batch-actions').innerText(),/主对话汇报中/);
  assert.equal(await el('#conversation [data-batch-event] [data-collect-report]').count(),0);
  await click(materials);
  await visible('#project-space[open] .ps-job-results');
  assert.equal(spaceReads.at(-1),'?collection='+batch.id);
  const group='#ps-content [data-ps-kind="data"]';
  assert.equal(await el(group+' .ps-count').innerText(),'126');
  assert.equal(await el(group+' [data-ps-item]').count(),36);
  assert.equal(await el(group+' .ps-file-source [data-ps-action=source]').count(),1);
  assert.equal(await el(group+' .ps-entry [data-ps-action=source]').count(),0);
  const captions=el(group+' [data-ps-item] .ps-open strong');
  assert.equal(await captions.locator('.ps-folder').count(),36);
  assert.equal(await captions.first().textContent(),'frame-0/energy.csv');
  assert.equal(await captions.first().evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  for (const expected of [72,108,126]) {
    await click('#ps-content [data-ps-action="more"]');
    assert.equal(await el(group+' [data-ps-item]').count(),expected);
  }
  assert.deepEqual(new Set(await el(group+' [data-ps-item]').evaluateAll(nodes=>nodes.map(n=>n.dataset.psItem))),
    new Set(files.map(file=>file.id)));
  await hidden('#ps-content [data-ps-action="more"]');
  assert.doesNotMatch(await el('#ps-content').innerText(),/同名的另一批/);
  await click(close);

  // The right pane stays open as the automatic report arrives, without a project edit.
  const pane=el('#project-pane-toggle');
  if (await pane.getAttribute('aria-expanded')!=='true') await pane.click();
  await click('#desk-tab-materials');
  await el('#desk-files [data-desk=file]').first().waitFor();
  assert.doesNotMatch(await el('#desk-files').innerText(),/训练汇总报告/);
  const priorReads=spaceReads.length;

  // The answer arrives later. Polling must update the current notice, never add a second one.
  batch.report_id='note:'+randomUUID();
  batch.status='delivered';
  library.items.push({...base,id:batch.report_id,title:'训练汇总报告',at:new Date(Date.now()+60000).toISOString(),body:'验证集力误差为 0.046 eV/Å，需进一步复核。'});
  const poll=page.waitForResponse(response=>response.url()===origin+api);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await poll;
  await visible(read);
  await el('#desk-files').getByText('训练汇总报告').waitFor();
  assert.equal(spaceReads.length,priorReads+1);
  await capture('materials-after-batch');
  await click('#desk-tab-threads');
  assert.equal(await el('#conversation .batch-actions').count(),1);
  assert.equal((await el(read).innerText()).trim(),'批次报告');
  assert.equal(await el(read).getAttribute('aria-label'),'查看批次报告');
  await capture('batch-notice');
  await click(read);
  await visible('#project-space[open] .ps-reading');
  assert.equal(spaceReads.at(-1),'?collection='+batch.id);
  assert.equal(await el('.ps-reading').getAttribute('data-ps-item'),batch.report_id);
  assert.match(await el('.ps-reading').innerText(),/0\.046 eV\/Å/);
  await click('[data-ps-action="back"]');
  assert.equal(await el(group+' .ps-count').innerText(),'126');
  await capture('batch-materials');
  await click(close);
  await page.setViewportSize({width:390,height:844});
  await capture('batch-notice-phone');
  await click(materials);
  await visible('#project-space[open] .ps-job-results');
  assert.equal(await el(group+' .ps-count').innerText(),'126');
  assert.equal(await el(group).evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  await click(group+' .ps-file-source [data-ps-action=source]');
  await hidden('#project-space[open]');
  assert.equal(new URL(page.url()).searchParams.get('session'),lead);
  await page.goto(origin+'/?session='+worker);
  await visible('#conversation[data-history-loaded-ms]');
  await hidden(materials);
  await hidden(read);
  assert.equal(writes.length,initial);
}
