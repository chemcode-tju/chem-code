import assert from 'node:assert/strict';
import test from 'node:test';
import {comparisonRows, recordKey, researchCSV, scientificFacts, stepLabel} from '../src/chemistry_agent/web/research-data.mjs';
import {createProgressFeed} from '../src/chemistry_agent/web/progress-feed.mjs';
import {setLanguage} from '../src/chemistry_agent/web/i18n.mjs';

const attempt = {
  project:'Cu', session:'session', plan:'plan', node:'path', job_id:'job', revision:1,
  scheduler:'COMPLETED', status:'completed',
  evidence:{ionic:false, electronic:true, energy_ev:-123.456789123, free_force:0, neb_force:0.056,
    neb_target:0.03, neb_status:'unconverged'},
};

test('comparison preserves zero, missing values, unit basis and scientific failure', () => {
  const rows=comparisonRows([attempt, {...attempt, evidence:{all_force:0.2,temperature_k:298}}]);
  const row=label=>rows.find(([key])=>key===label)?.slice(1);
  assert.deepEqual(row('自由原子最大力 (eV/Å)'), ['0','']);
  assert.deepEqual(row('全原子最大力 (eV/Å)'), ['', '0.2']);
  assert.deepEqual(row('瞬时温度 (K)'), ['', '298']);
  assert.deepEqual(row('NEB 验收'), ['未收敛', '']);
  assert.deepEqual(row('离子'), ['未收敛', '']);
  assert.deepEqual(row('步骤状态'), ['已完成','已完成']);
  assert.deepEqual(row('调度状态'), ['COMPLETED','COMPLETED']);
  assert.equal(row('模拟时间 (ps)'), undefined);
  assert.equal(stepLabel({...attempt,plan_status:'draft'}),'待确认');
  assert.deepEqual(comparisonRows([]),[]);
});

test('CSV exports precise negative energies as numbers and neutralizes formula-like titles', () => {
  const text=researchCSV([{...attempt, title:' =1+2', plan_title:'Pt, "A"', host:'@nd2'}]);
  assert.ok(text.startsWith('\uFEFF'));
  assert.ok(text.includes('"\' =1+2"') && text.includes('"\'@nd2"'));
  assert.ok(text.includes('"Pt, ""A"""'));
  assert.ok(text.includes('"-123.456789123","0","","true","false"'));
  assert.ok(text.includes('"NEB target (eV/Å)"'));
  assert.ok(text.includes('"session","session_title","plan"'));
  assert.ok(!text.includes('undefined') && !text.includes('null'));
});

test('selected steps remain distinct across sessions, attempts and revisions', () => {
  for (const key of ['session','plan','node','job_id','revision']) {
    assert.notEqual(recordKey(attempt), recordKey({...attempt,[key]:'other'}));
  }
  assert.equal(recordKey(attempt),recordKey({...attempt, status:'running'}));
});

test('changing language updates scientific labels while leaving raw identifiers intact', () => {
  try {
    setLanguage('en');
    const facts=comparisonRows([attempt]);
    assert.ok(facts.some(([name,value])=>name==='Electronic' && value==='Converged'));
    assert.ok(facts.some(([,value])=>value==='COMPLETED'));
    assert.match(researchCSV([attempt]),/"unconverged"/);
  } finally {setLanguage('zh-CN');}
  assert.equal(stepLabel(attempt),'已完成');
  assert.ok(scientificFacts(attempt).some(([label,value])=>label==='离子' && value==='未收敛'));
});

test('progress only links live steps and retries pending final reports once per refresh',async()=>{
  const previous=globalThis.document, elements=new Map(), callbacks={};
  globalThis.document={documentElement:{lang:'zh-CN'},getElementById(id){
    if (!elements.has(id))elements.set(id,{innerHTML:'',dataset:{},addEventListener(key,fn){callbacks[id+key]=fn;}});
    return elements.get(id);
  }};
  try {
    let calls=0, opened=null;
    const events=[
      {seq:1,kind:'step',plan_id:'p',node_id:'old',status:'failed',message:'past'},
      {seq:2,kind:'plan',plan_id:'p',detail:{chat_event:'plan:p:2'}},
    ];
    const feed=createProgressFeed({
      api:async()=>({events,next_cursor:2}),getSession:()=>'s',onFinal:async()=>++calls===2,
      markdown:{render:text=>text},onStep:item=>{opened=item;},
    });
    feed.setPlans('s',[{id:'p',revision:2,nodes:[{id:'n',title:'<Step>',kind:'analysis',depends_on:[]}],runtime:{n:{status:'running'}}}]);
    for (let i=0;i<3;i++)await feed.refresh('s');
    assert.equal(calls,2);
    const html=elements.get('progress-events').innerHTML;
    assert.match(html,/data-progress-step="n"/);
    assert.doesNotMatch(html,/data-progress-step="old"/);
    assert.match(html,/&lt;Step&gt;/);
    callbacks['progress-eventsclick']({target:{closest:selector=>selector==='[data-progress-step]'?{dataset:{progressPlan:'p',progressStep:'n'}}:null}});
    assert.deepEqual(opened,{session:'s',plan:'p',node:'n',revision:2});
  } finally {globalThis.document=previous;}
});
