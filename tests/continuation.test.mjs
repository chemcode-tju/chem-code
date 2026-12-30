import test from 'node:test';
import assert from 'node:assert/strict';
import {pollingState,wakeTargets} from '../frontend/workspace/compute/monitor-status.mjs';
import {setLanguage,t} from '../frontend/components/i18n.mjs';
import {toolbarScope} from '../frontend/workspace/desktop-chrome.mjs';
import {batchEligible,batchRequest} from '../frontend/projects/continuation-batch.mjs';
import {parseBatchIds,reportIssue,reportRequest,reportRow} from '../frontend/projects/continuation-reports.mjs';
import {batchEvents,batchSlot} from '../frontend/projects/continuation-notices.mjs';
import {collectionDraft,collectionError,collectionIssue,collectionPolicy,localAnalysts} from '../frontend/projects/continuation-collection.mjs';
import {assistantState,assistantView,collectionGuide,projectRows,projectSummary,renderItem,statusMark,timeText} from '../frontend/projects/continuation-view.mjs';

const project = {id:'a',name:'Ni · 1.25 eV',status:'waiting',instruction:'private',reason:'等待作业或方案条件'};
const job = {key:'one',project_id:'a',host:'nd2',job_id:'121',source:'plan',session_id:'chat1',
  title:'Cu surface',state:'RUNNING',status:'watching',session_title:'Au <b>CO</b>',plan_id:'plan',node_id:'step'};
const other = {...job,project_id:'b',title:'other project',host:'nd3'};
const data = {
  desktop:true,updated:1749801200,
  assistant:{installed:true,running:true,paused:false,wake_enabled:true,hosts:[
    {id:'nd2',running:1,pending:0,other:0,checked:1749801190,unconfirmed:0,accounting:true},
    {id:'nd3',running:null,pending:null,other:null,checked:0,unconfirmed:null,error:'查询超时'},
  ]},
  jobs:[job,other,{...job,key:'two',job_id:'122',host:'nd3',status:'unavailable'}],
  events:[{...job,at:1749801100,status:'observed'},{...job,at:1749801110,status:'queued'},{...other,at:1749801090}],
  available:[{host:'nd2',title:'unrelated queue title',job_id:'123',state:'PENDING'}],
};

test('only an exact platform receipt in the current lead chat can open batch materials',()=>{
  const owner={id:'proj',lead_id:'lead'};
  const batch={id:'532c1784-3fb8-427e-9778-951fde573c98',project_id:owner.id,
    request_id:'239401ad-6973-4557-b82e-0d71002ba531',title:'**整批汇报**'};
  const event='continuation:'+batch.request_id;
  const live={projects:[owner],batches:[batch]};
  assert.equal(batchEvents(live,owner,'lead').get(event),batch);
  assert.equal(batchEvents(live,owner,'worker').size,0);
  assert.equal(batchEvents(live,{id:'other',lead_id:'lead'},'lead').size,0);
  assert.equal(batchEvents({...live,projects:[{id:'proj',lead_id:'other'}]},owner,'lead').size,0);
  assert.equal(batchEvents({...live,batches:[{...batch,project_id:'other'}]},owner,'lead').size,0);
  assert.equal(batchEvents({...live,batches:[{...batch,request_id:null}]},owner,'lead').size,0);
  assert.equal(batchEvents({...live,batches:[batch,{...batch,id:batch.request_id}]},owner,'lead').get(event),null);
  assert.equal(batchSlot('project:'+batch.request_id,1,'lead'),'');
  assert.equal(batchSlot(event+'extra',1,'lead'),'');
  assert.equal(batchSlot(batch.title,1,'lead'),'');
  assert.match(batchSlot(event,1,'lead'),/data-batch-event="continuation:2394/);
});

test('array ranges are explicit, bounded and never expand unrelated job numbers',()=>{
  const expected=[32001,32002].flatMap(parent=>Array.from({length:5},(_,i)=>parent+'_'+(i+1)));
  assert.deepEqual(parseBatchIds('32001_1 至 32001_5, 32002_1 至 32002_5 32002_5'),{ids:expected,issue:''});
  assert.deepEqual(parseBatchIds(' #32001_[1-5]，32002_1-5 '),{ids:expected,issue:''});
  assert.deepEqual(parseBatchIds('#122、#123\t124\n125 125'),{ids:['122','123','124','125'],issue:''});
  assert.equal(parseBatchIds('1_0-49').ids.length,50);
  assert.equal(parseBatchIds('9'.repeat(32)+' 12').ids[0],'9'.repeat(32));
  for (const value of ['', '123,123','123,123_2','11_1-12_3','12_7 至 12_2','12-17','1_1-51',
    '1_1-9007199254740992','1_0-49,2_2','12;13;trailing text','1_4.foo,1_3','9'.repeat(33)+' 12'])
    assert.ok(parseBatchIds(value).issue,value);
});

test('a batch pins explicitly selected submissions and requires a fresh snapshot from that server',()=>{
  const enabled={...project,enabled:true};
  assert.equal(reportIssue(enabled,data.assistant,'nd2'),'');
  assert.ok(reportIssue(enabled,data.assistant,'nd3'));
  assert.ok(reportIssue({...enabled,status:'paused'},data.assistant,'nd2'));
  assert.ok(reportIssue(enabled,{...data.assistant,paused:true},'nd2'));
  assert.ok(reportIssue(enabled,{...data.assistant,running:false},'nd2'));
  assert.ok(reportIssue(enabled,{...data.assistant,hosts:[{id:'nd2',checked:1,stale:true}]},'nd2'));
  const submitted='2026-10-13T22:01:19';
  const picked=[{host:'nd2',job_id:'12',submitted},{host:'nd3',job_id:'13',submitted},{host:'nd2',job_id:'14',submitted}];
  const after='2027-01-01T09:30';
  assert.deepEqual(reportRequest(project,'nd2',['12','13'],picked,{title:'  A ',instruction:'  ',after}),{
    project_id:'a',host:'nd2',job_ids:['12','13'],title:'A',submitted:{'12':submitted},report_after:Date.parse(after)/1000,
  });
});

test('batch rows keep raw Slurm states separate from delivery and expose only allowed actions',()=>{
  const entry={id:'grp',project_id:'a',job_ids:['12_1','12_2'],host:'nd2',title:'CO <test>',instruction:'secret <img>',
    done:2,total:2,status:'watching',detail:'已结束 2/2 个作业',report_after:Date.now()/1000+1000,
    members:[{job_id:'12_1',state:'FAILED',exit_code:'1:0'},{job_id:'12_2',state:'COMPLETED',exit_code:'0:0'}]};
  const current={...data,batches:[entry,{...entry,id:'grp2',project_id:'b',title:'another project'}]};
  assert.deepEqual(projectRows(current,'a','nd2','#12_1 failed').batches,[entry]);
  assert.equal(projectRows(current,'a','nd3').batches.length,0);
  assert.equal(collectionGuide(project,projectRows(current,'a'),'grp').view,'batches');
  const copy=projectSummary(current,project);
  assert.match(copy,/整批汇报/);
  assert.doesNotMatch(copy,/secret|another project/);
  const html=reportRow(entry);
  assert.match(html,/等待汇报时间/);
  assert.match(html,/batch-cancel/);
  assert.match(html,/FAILED.*1:0/);
  assert.doesNotMatch(html,/<img>|<test>|batch-retry|batch-report|已结束 2\/2 个作业/);
  const failure=reportRow({...entry,status:'failed',progress_id:'note:progress'});
  assert.match(failure,/batch-retry/);
  assert.match(failure,/batch-progress/);
  assert.doesNotMatch(failure,/batch-cancel/);
  const delivered=reportRow({...entry,status:'delivered',report_id:'note:report'});
  assert.match(delivered,/batch-report/);
  assert.doesNotMatch(delivered,/batch-cancel|batch-retry/);
  setLanguage('en');
  try {
    assert.equal(t('整批汇报 10 项'),'Report together (10)');
    assert.equal(t('逐个关注 10 项'),'Follow individually (10)');
    assert.match(reportRow({...entry,status:'delivered',report_id:'note:report'}),/Open batch report/);
  } finally {setLanguage('zh-CN');}
});

test('empty job results distinguish setup, standby, registered and processing states',()=>{
  const item={...project, enabled:true,collection:{enabled:true}};
  const empty={jobs:[],collections:[]};
  assert.equal(collectionGuide(item,empty).view,'available');
  assert.match(collectionGuide(item,empty).hint,/已开启/);
  assert.equal(collectionGuide(item,{...empty,jobs:[job]}).view,'jobs');
  assert.equal(collectionGuide(item,{...empty,collections:[job]}).view,'collections');
  assert.equal(collectionGuide(item,empty,'key').view,'collections');
  assert.match(collectionGuide({...item,status:'paused'},empty).hint,/恢复/);
  assert.equal(collectionGuide({...item,enabled:false},empty).view,undefined);
  assert.match(collectionGuide({...item,collection:{enabled:false}},empty).hint,/开启自动整理/);
});

test('project filtering and current-account candidates remain separate',()=>{
  const filtered = projectRows(data,project.id);
  assert.deepEqual(filtered.jobs.map(row=>row.job_id),['121','122']);
  assert.deepEqual(filtered.events.map(row=>row.status),['queued','observed']);
  assert.deepEqual(filtered.attention.map(row=>row.job_id),['122']);
  assert.equal(filtered.available.length,1);
  assert.equal(projectRows(data,'a','nd2','co #121').jobs.length,1);
  assert.equal(projectRows(data,'a','nd2','122').jobs.length,0);
  assert.equal(projectRows(data,'a','nd3','').events.length,0);
  assert.equal(projectRows(data,'a','','pending').available.length,1);
  assert.equal(data.events[0].status,'observed');
});

test('wake targets require a live helper, fresh samples and available accounting',()=>{
  const helper=data.assistant;
  assert.deepEqual(wakeTargets(helper).map(host=>host.id),['nd2']);
  const ok=helper.hosts[0];
  const both={...helper,hosts:[ok,{...ok,id:'nd3'}]};
  assert.deepEqual(wakeTargets(both).map(host=>host.id),['nd2','nd3']);
  for (const change of [{stale:true},{checked:0},{error:'timeout'},{accounting:false},{accounting:undefined}]) {
    assert.deepEqual(wakeTargets({...helper,hosts:[{...ok,...change}]}),[]);
  }
  for (const change of [{installed:false},{running:false},{paused:true},{hosts:[]},{wake_enabled:false}]) {
    assert.deepEqual(wakeTargets({...both,...change}),[]);
  }
  assert.equal(pollingState({...helper,wake_enabled:false}),'助手在线');
  assert.equal(pollingState({...helper,hosts:[{...ok,stale:true}]}),'等待采样');
});

test('unknown and stale snapshot values never masquerade as current zeros',()=>{
  const html=assistantView(data);
  assert.match(html,/助手在线/);
  assert.match(html,/查询超时/);
  assert.match(html,/ 0<\/span>/);
  assert.match(html,/ —<\/span>/);
  assert.equal(timeText(0),'—');
  assert.equal(timeText(Infinity),'—');
  assert.equal(assistantState({...data,desktop:false}),'仅在平台运行时接续');
  assert.equal(assistantState({...data,assistant:{...data.assistant,wake_enabled:false}}),'仅在平台运行时接续');
  assert.equal(assistantState({...data,assistant:{...data.assistant,paused:true}}),'采样已暂停');
  assert.equal(assistantState({...data,assistant:{...data.assistant,running:false}}),'助手离线');
  assert.equal(toolbarScope({hidden:true}),null);
});

test('follow buttons respect scope, original step access and immutable history',()=>{
  const direct = renderItem(job,'jobs',true);
  assert.match(direct,/data-cont-action="step"/);
  assert.doesNotMatch(direct,/data-cont-action="unfollow"/);
  assert.match(renderItem({...job,source:'follow'},'jobs',true),/data-cont-action="unfollow"/);
  assert.doesNotMatch(renderItem({...job,source:'follow'},'events',true),/data-cont-action="unfollow"/);
  assert.match(renderItem(data.available[0],'available',false),/data-cont-action="follow" disabled/);
  assert.equal(renderItem(data.available[0],'available',true).includes('disabled'),false);
  assert.match(statusMark('unknown-status'),/状态未知/);
});

test('renderers escape labels and distinguish delivery from scheduler results',()=>{
  const row={...job,status:'delivered',state:'FAILED',key:'"><img>',detail:'<script>',title:'<button>CO</button>'};
  const html=renderItem(row,'events',true);
  assert.doesNotMatch(html,/<img|<script|<button>CO/);
  assert.match(html,/接续完成/);
  assert.match(html,/失败/);
  assert.doesNotMatch(html,/已收敛/);
  assert.match(html,/data-no-i18n>&lt;button&gt;CO/);
});

test('copy summary excludes prompts, queue candidates and other project information',()=>{
  const summary=projectSummary(data,project);
  assert.match(summary,/Ni · 1.25 eV/);
  assert.match(summary,/#121/);
  assert.doesNotMatch(summary,/private|unrelated queue title|other project/);
});

test('batch operations are bounded, explicit and never remove other projects or plan jobs',()=>{
  const followed = {...job,source:'follow'};
  const candidate = {...data.available[0],submitted:'2026-12-27T10:01:20'};
  assert.equal(batchEligible(candidate,'available',false),false);
  assert.equal(batchEligible(followed,'events',true),false);
  assert.equal(batchEligible(followed,'jobs',false),true);
  assert.equal(batchRequest(project,'jobs',[job]),null);
  assert.equal(batchRequest(project,'jobs',[{...followed,project_id:'b'}]),null);
  assert.equal(batchRequest(project,'available',[]),null);
  assert.equal(batchRequest(project,'available',Array(51).fill(candidate)),null);
  assert.deepEqual(batchRequest(project,'jobs',[followed]),{path:'/follows/remove',body:{project_id:'a',keys:['one']}});
  assert.deepEqual(batchRequest(project,'available',[candidate]),{path:'/follows/batch',
    body:{project_id:'a',jobs:[{host:'nd2',job_id:'123',submitted:candidate.submitted}]}});
});

test('English and Chinese labels change without translating research titles or units',()=>{
  setLanguage('en');
  assert.equal(t('暂停 8 小时'),'Pause for 8 hours');
  assert.match(assistantView(data),/Helper online/);
  const html = renderItem({...job,title:'已完成 · 1.25 eV'},'jobs',true);
  assert.match(html,/已完成 · 1.25 eV/);
  assert.match(html,/Monitoring/);
  assert.match(html,/Running/);
  setLanguage('zh-CN');
  assert.match(assistantView(data),/助手在线/);
});

test('analysis choices are local, explicit and independent of chat settings',()=>{
  const agent={enabled:true,host_id:'local',backend:'antigravity',id:'local-antigravity'};
  const choice={backend:agent.backend,instance_id:agent.id,model:'gemini-4-neon'};
  assert.deepEqual(localAnalysts([agent,{...agent,enabled:false},{...agent,backend:'other'},{...agent,host_id:'nd2'}]),[agent]);
  const stored={enabled:true,mode:'custom',choice,patterns:['results/*.csv','logs/step?.out'],focus:'力误差'};
  const draft=collectionDraft(stored);
  assert.equal(draft.patterns,'results/*.csv\nlogs/step?.out');
  assert.equal(collectionIssue(draft),'');
  assert.deepEqual(collectionPolicy(true,{...draft,patterns:'\nresults/*.csv \r\n  logs/step?.out\n'}),stored);
  for (const mode of ['lead','local']) {
    assert.deepEqual(collectionPolicy(false,{...draft,mode,patterns:''}),{...stored,mode,enabled:false,choice:null,patterns:[]});
  }
  for (const change of [{choice:null},{choice:{...choice,backend:'unknown'}},{mode:'unknown'},{focus:'x'.repeat(501)}]) {
    assert.ok(collectionIssue({...draft,...change}));
  }
  for (const patterns of ['../file','/tmp/log','a/*.csv/xy','a/b/c/d/e','foo\\bar','~/file','folder/','x\n'.repeat(17),
      '.hidden/file','foo/**.csv','x'.repeat(241)]) {
    assert.ok(collectionIssue({...draft,patterns}));
  }
  assert.equal(collectionDraft(undefined),null);
  assert.equal(collectionIssue(null),'');
});

test('redacted collection validation is field-specific and never echoes rejected values',()=>{
  const problem=(field,type)=>collectionError({status:422,message:'invalid',data:{detail:[
    {loc:['body','collection',field],type,msg:'private',input:'secret'},
  ]}});
  assert.match(problem('patterns'),/取回路径/);
  assert.match(problem('focus'),/分析重点/);
  assert.match(problem('choice'),/模型/);
  assert.match(problem('','extra_forbidden'),/后台版本/);
  assert.doesNotMatch(problem('patterns'),/private|secret/);
  assert.equal(collectionError({status:409,message:'conflict'}),'conflict');
});

test('collection failure is distinct from Slurm completion and chat follow-up',()=>{
  const collection={status:'partial',files:2,derived:3,model:'Gemini Neon',can_retry:true,updated:5,detail:'<script>error</script>'};
  const terminal={...job,id:'one',collection,state:'COMPLETED',status:'delivered',at:4};
  const full={...data,jobs:[{...job,collection:{status:'fetching',updated:3}},{...other,collection}],
    events:[terminal,{...other,collection,id:'hidden'}]};
  const selected=projectRows(full,'a');
  assert.deepEqual(selected.collections,[terminal]);
  assert.deepEqual(selected.attention,[terminal]);
  assert.equal(projectRows(full,'a','nd3').collections.length,0);
  assert.equal(projectRows(full,'a','','#121 Gemini 失败').collections.length,1);
  const html=renderItem(terminal,'collections',false);
  for (const label of ['已取回，解读失败','接续完成','调度完成','取回文件 2','生成资料 3','retry-results','查看成果']) {
    assert.ok(html.includes(label));
  }
  assert.doesNotMatch(html,/<script>|已收敛/);
  for (const status of ['fetching','analyzing','queued','retry','ready']) {
    assert.doesNotMatch(renderItem({...terminal,collection:{...collection,status}},'events',false),/retry-results/);
  }
  assert.doesNotMatch(renderItem({...terminal,collection:{...collection,can_retry:false}},'events',false),/retry-results/);
  for (const owner of [{enabled:false},{enabled:true,status:'paused'},{enabled:true,collection:{enabled:false}}]) {
    assert.doesNotMatch(renderItem(terminal,'events',false,false,owner),/retry-results/);
  }
  const paused={enabled:true,on_failure:false,collection:{enabled:true}};
  assert.match(renderItem({...terminal,success:false},'events',false,false,paused),/已关闭失败作业的接续/);
  assert.match(renderItem({...terminal,success:true},'events',false,false,paused),/retry-results/);
  try {
    setLanguage('en');
    assert.equal(t('模型解读超时，本地报告和文件已保存'),'Model analysis timed out. Local report and files saved');
    assert.equal(t('已指定 2 条路径'),'2 paths selected');
  } finally { setLanguage('zh-CN'); }
  assert.doesNotMatch(projectSummary(full,project),/Gemini|script|private/);
});

test('a stopped collection with no stored progress does not link to an empty job',()=>{
  const failed={...job,status:'delivered',state:'COMPLETED'};
  const result={status:'failed',files:0,derived:0,report_id:'',detail:'已停止整理',can_retry:false};
  for (const view of ['jobs','events','collections']) {
    const render=collection=>renderItem({...failed,collection},view,false);
    assert.doesNotMatch(render({...result,has_materials:false}),/data-cont-action="results"/);
    assert.match(render({...result,has_materials:true}),/查看进展/);
    assert.match(render(result),/查看进展/);
    assert.match(render({...result,has_materials:false,can_retry:true}),/retry-results/);
    assert.match(render({...result,status:'ready',has_materials:true,report_id:'note:r'}),/查看成果/);
  }
});
