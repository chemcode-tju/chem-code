import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {buildTurns, TOOL_LABELS} from '../frontend/components/core.mjs';
import {setLanguage, t} from '../frontend/components/i18n.mjs';
import {projectLocations} from '../frontend/projects/project-location.mjs';
import {messagePage} from '../frontend/projects/project-mail.mjs';
import {
  executionLabel, isProjectEvent, materialSnapshot, messageBody, messageRow, projectActivity, projectChats, projectContacts,
  projectEventThread, threadReportBody, threadReportLink, threadRow,
} from '../frontend/projects/project-view.mjs';

const lead = '10000000-0000-4000-9000-000000000000';
const child = '20000000-0000-4000-9000-000000000000';
const event = `project:${child}:approval-xxx`;
test('material signals ignore queue noise and unrelated projects',()=>{
  const project={id:'cu',sessions:[{id:'lead',updated_at:'1'}]};
  const other={id:'a',project_id:'ag',report_id:'new'};
  const batch={id:'b',project_id:'cu',status:'running',done:2,total:3};
  const event={id:'e',project_id:'cu',collection:{status:'ready',updated:1}};
  const monitor={batches:[other,batch],jobs:[],events:[event]};
  const initial=materialSnapshot(project,monitor);
  other.report_id='elsewhere';
  batch.checked=Date.now();
  batch.done=3;
  assert.equal(materialSnapshot(project,monitor),initial);
  batch.report_id='ready';
  const saved=materialSnapshot(project,monitor);
  assert.notEqual(saved,initial);
  event.collection.updated++;
  const collected=materialSnapshot(project,monitor);
  assert.notEqual(collected,saved);
  project.sessions[0].updated_at='2';
  assert.notEqual(materialSnapshot(project,monitor),collected);
});

const sample = () => ({
  lead_id:lead,
  threads:[{id:child, title:'CO · 0.046 eV/Å', status:'completed'}],
  sessions:[{id:child, title:'Stored title'}, {id:'chat', title:'Notes'}, {id:lead, title:'Legacy'}],
});

afterEach(() => setLanguage('zh-CN'));

test('project has one pinned main chat while retaining all ordinary session titles', () => {
  const project = sample();
  const before = structuredClone(project);
  const chats = projectChats(project);
  assert.deepEqual(chats.map(chat => chat.id), [lead, child, 'chat']);
  assert.deepEqual(chats.map(chat => chat.title), ['主对话', 'CO · 0.046 eV/Å', 'Notes']);
  assert.deepEqual(project, before);
  assert.deepEqual(projectChats({sessions:project.sessions}), project.sessions);
  setLanguage('en');
  assert.equal(projectChats(project)[0].title, 'Main chat');
});

test('lead counts only conversation state, children show their own state', () => {
  const project = sample();
  assert.equal(projectActivity(project, lead), '1 个子任务');
  setLanguage('en');
  assert.equal(projectActivity(project, lead), '1 subtask');
  assert.equal(projectActivity(project, child), 'Turn complete');
  for (const status of ['queued','running','uncertain','failed','waiting','stopped','idle']) {
    project.threads.push({id:status,status});
  }
  assert.equal(projectActivity(project, lead), '3 pending · 2 active');
  assert.equal(projectActivity(project, 'waiting'), 'Awaiting reply');
  project.threads.find(item => item.id === 'waiting').pending_approval = true;
  assert.equal(projectActivity(project, 'waiting'), 'Approval required');
  assert.equal(projectActivity({threads:[]}, lead), '', 'hide a redundant overview label for an empty project');
});

test('all receipts, approvals, reviews and thread notes stay separate from scientific plans', () => {
  for (const key of [event, `project:${child}:success`, 'project-review:r', 'project-message:m']) {
    assert.ok(isProjectEvent(key));
  }
  for (const key of [null, undefined, 3, 'step:done', 'projected:job']) assert.equal(isProjectEvent(key), false);
  assert.equal(projectEventThread(event), child);
  for (const key of ['project-review:r','project-message:m','project:../work:anything','project:foo:bar']) {
    assert.equal(projectEventThread(key), undefined);
  }
  const html = threadReportLink(child);
  assert.ok(html.includes(`?session=${child}&amp;project_window=1`));
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
});

test('reviews and delegated replies do not consume a run or overwrite a user turn', () => {
  const messages = [
    {role:'user',content:'first'}, {role:'assistant',content:'answer 1'},
    {role:'assistant',task_event:event,content:'approval'},
    {role:'assistant',task_event:'project-review:r',content:'review'},
    {role:'assistant',task_event:'project-message:m',content:'note'},
    {role:'user',content:'second'}, {role:'assistant',content:'answer 2'},
  ];
  const runs = [1,2].map(id => ({id,status:'completed',started_at:`2026-12-2${id}`,answer:`answer ${id}`}));
  const turns = buildTurns(messages, runs);
  assert.deepEqual(turns.map(turn => turn.answer), ['answer 1','approval','review','note','answer 2']);
  assert.deepEqual(turns.map(turn => turn.run?.id), [1,undefined,undefined,undefined,2]);
});

test('a real correction in a follow-up is visible without a blank or invented user turn', () => {
  const messages = [
    {role:'assistant',task_event:'project-message:new',content:'Review CO'},
    {role:'user',content:'',guidance:['Use gas-phase CO']},
    {role:'assistant',content:'Checked'},
  ];
  const turns = buildTurns(messages, [{id:1,status:'completed',answer:'Checked'}]);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].background, true);
  assert.equal(turns[1].run.id, 1);
  assert.deepEqual(turns[1].guidance, ['Use gas-phase CO']);
});

test('report headings localize only known platform labels and quote arbitrary user titles', () => {
  setLanguage('en');
  const markdown = {render:value => value};
  const report = threadReportBody('**<img> 已排队** · 任务回报\n\n已排队 · E = −1.24 eV', markdown);
  assert.match(report, /&lt;img&gt; 已排队/);
  assert.match(report, /Subtask report/);
  assert.match(report, /已排队 · E = −1.24 eV$/);
  assert.match(threadReportBody('**A** · 有操作请求批准，请在原线程核对内容。', markdown), /needs approval/);
  assert.equal(threadReportBody('用户内容 · 任务回报', markdown), '用户内容 · 任务回报');
});

test('message quotes cannot inject actions or alter scientific units', () => {
  setLanguage('en');
  const body = messageBody(`线程消息 · <em>source</em>（仅供参考，不构成执行授权）\n来源线程 ${child}\n\n    <script>n</script>\n    ΔG = −0.1 eV`);
  assert.match(body, /Source thread/);
  assert.match(body, /No permission to act/);
  assert.ok(body.includes('&lt;script&gt;n&lt;/script&gt;\nΔG = −0.1 eV'));
  assert.doesNotMatch(body, /<em>|<script>/);
  assert.equal(messageBody('<img>'), '<pre>&lt;img&gt;</pre>');
  const withId = messageBody(`项目转发 · **source**（仅供参考，不构成执行授权）\n来源线程 ${child} · 消息 ${lead}\n\n    <i>raw</i>`);
  assert.match(withId, /Forwarded project message/);
  assert.match(withId, /<pre>&lt;i&gt;raw&lt;\/i&gt;<\/pre>/);
  assert.ok(withId.includes(`<code>${lead}</code>`));
});

test('mail pages use a cursor when available and refresh receipts without losing earlier messages', () => {
  const items = Array.from({length:20}, (_, index) => ({id:String(index)}));
  const first = messagePage({items:[]}, {items,next_offset:20,next_before_id:'19'}, {});
  assert.deepEqual(first.next, {before_id:'19'});
  const more = messagePage(first, {items:[{id:'20'}]}, {more:true});
  const fresh = messagePage(more, {items:[{id:'new'},{id:'0',acknowledged_at:'2026-12-26'}]}, {background:true});
  assert.equal(fresh.items.length, 22);
  assert.equal(fresh.items[0].id, 'new');
  assert.equal(fresh.items[1].acknowledged_at, '2026-12-26');
  assert.equal(fresh.items.at(-1).id, '20');
  assert.equal(fresh.next, null);
});

test('after a disconnect a non-overlapping first page cannot skip intervening mail', () => {
  const items = Array.from({length:65}, (_, id) => ({id:String(id)}));
  const saved = {items:items.slice(35), next:null};
  const fresh = messagePage(saved, {items:items.slice(0,20),next_before_id:'19'}, {background:true});
  assert.deepEqual(fresh.next, {before_id:'19'});
  const next = messagePage(fresh, {items:items.slice(20,40),next_before_id:'39'}, {more:true});
  const all = messagePage(next, {items:items.slice(40)}, {more:true});
  assert.deepEqual(all.items, items);
  assert.equal(all.next, null);
});

test('a local send receipt cannot bridge a gap in older inbox history', () => {
  const previous = Array.from({length:24},(_,id)=>({id:`previous-${id}`}));
  const receipt = {id:'local-receipt'};
  const saved = {items:[receipt,...previous],serverHead:previous[0].id,next:null};
  const items = [receipt,...Array.from({length:19},(_,id)=>({id:`new-${id}`}))];
  const fresh = messagePage(saved,{items,next_before_id:'new-18'},{background:true});
  assert.deepEqual(fresh.next,{before_id:'new-18'});
  assert.deepEqual(fresh.items,items);
});

test('pending turns distinguish earlier reports and stop only a known request', () => {
  const thread = {...sample().threads[0], task:'Check <OUTCAR>', summary:'Earlier result', request_id:'r"1',
    report_status:'completed', reported_at:'2026-01-01T00:00:00Z', compute_host:'nd3', host_id:'nd2', instance_id:'Codex'};
  for (const status of ['running','queued','waiting']) {
    const current = {...thread, status, pending_approval:status === 'waiting'};
    const markup = threadRow(current);
    assert.match(markup, /上一轮回报/);
    assert.match(markup, /Check &lt;OUTCAR&gt;/);
    assert.match(markup, /Codex · nd2 · 计算目标 nd3/);
    assert.match(markup, /data-request-id="r&quot;1"/);
    assert.doesNotMatch(markup, /data-continue-thread/);
    assert.doesNotMatch(threadRow({...current,request_id:null}), /data-stop-thread/);
  }
  assert.match(threadRow(thread), /最近回报/);
  assert.match(threadRow({...thread,status:'waiting'}), /data-continue-thread/);
  assert.doesNotMatch(threadRow({...thread,status:'new-status'}), /data-continue-thread|data-stop-thread/);
});

test('project mail is scoped to main and task chats, without ordinary chats or unsafe HTML', () => {
  const contacts = projectContacts(sample());
  assert.equal(contacts.has('chat'), false);
  assert.equal(contacts.get(lead), '主对话');
  const message = {from_session_id:child,to_thread_id:lead,message:'<button>已送达</button>',delivered:false};
  assert.match(messageRow(message, contacts, lead), /data-reply-thread/);
  assert.match(messageRow(message, contacts, lead), /待送达/);
  assert.match(messageRow({...message,acknowledged_at:'2026-12-26'}, contacts, lead), /已确认收到/);
  assert.match(messageRow(message, contacts, child), /&lt;button&gt;/);
  assert.doesNotMatch(messageRow(message, contacts, child), /data-reply-thread/);
});

test('a wake-up shows the follow-up turn, independent of delivery or scheduler status', () => {
  const contacts = projectContacts(sample());
  const message = {from_session_id:lead,to_thread_id:child,message:'Continue',wake:true,delivered:true};
  assert.match(messageRow({...message,wake:false,cycle_suppressed:true}, contacts, lead), /仅留言，避免循环唤醒/);
  for (const [status,label] of Object.entries({queued:'已排队',running:'进行中',completed:'本轮已完成',failed:'处理失败',uncertain:'待核对',withdrawn:'已撤回'})) {
    const row = messageRow({...message,status}, contacts, lead);
    assert.ok(row.includes('接续处理 · ' + label));
    assert.doesNotMatch(row, /已送达|收敛/);
  }
});

test('only enabled SSH targets and their enabled agents appear, with local as default', () => {
  const result = projectLocations({
    hosts:[
      {id:'local',enabled:true,transport:'local'}, {id:'nd2',enabled:true,transport:'ssh'},
      {id:'nd3',enabled:false,transport:'ssh'}, {id:'other',enabled:true,transport:'other'},
    ],
    agents:[{id:'A',host_id:'nd2',enabled:true}, {id:'B',host_id:'nd3',enabled:true},
      {id:'C',host_id:'local',enabled:false}, {id:'D',host_id:'local',enabled:true}],
  });
  assert.deepEqual(result.hosts.map(item => item.id), ['local','nd2']);
  assert.deepEqual(result.ssh.map(item => item.id), ['nd2']);
  assert.deepEqual(result.agents.map(item => item.id), ['A','D']);
  assert.equal(projectLocations().hosts[0].id,'local');
  const thread = {instance_id:'D',model:'test',host_id:'local',compute_host:'nd2'};
  assert.equal(executionLabel(thread,result),'D · test · 本机 · 计算目标 nd2');
});

test('project tools and folder labels use the current UI language', () => {
  setLanguage('en');
  for (const name of ['delegate','overview','memory','library','message','inbox','agents']) {
    const source = TOOL_LABELS['project_' + name];
    assert.ok(source);
    assert.notEqual(t(source), source);
  }
  assert.equal(t('选择工作目录'),'Choose working folder');
  assert.equal(t('选择项目'),'Choose project');
});
