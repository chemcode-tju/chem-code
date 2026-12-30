import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {createMarkdownRenderer} from '../frontend/components/core.mjs';
import {documentBody, resultCard, memoryScope} from '../frontend/workspace/memory-view.mjs';

const require=createRequire(import.meta.url);
const markdown=createMarkdownRenderer(require('../frontend/vendor/markdown-it.min.js'));
const item={title:'BRMIX', kind:'lesson', version:1, session_id:'source', updated_at:'2026-11-11T00:00:00Z',
  evidence:{level:'converged', electronic_converged:true, ionic_converged:null, scientifically_validated:false},
  parameters:{incar:{AMIX:0.02}}, content:JSON.stringify({original_error:'XML overflow', proposed_reason:'Mixing hypothesis',
    retry_outcome:'completed', parameter_changes:[{parameter:'incar.AMIX',reference:0.1,current:0.02,reference_present:true,current_present:true},
      {parameter:'incar.IMIX',reference:null,current:1,reference_present:false,current_present:true}]})};

test('repair details retain direction, unknown values, and evidence limits',()=>{
  const html=documentBody(item,'Cu111 source',markdown);
  assert.match(html,/修复前 → 修复后/);
  assert.match(html,/<td data-no-i18n>incar.AMIX<\/td><td data-no-i18n>0.1<\/td><td data-no-i18n>0.02<\/td>/);
  assert.match(html,/<td data-no-i18n>incar.IMIX<\/td><td>未显式记录<\/td><td data-no-i18n>1<\/td>/);
  assert.match(html,/<td>电子收敛<\/td><td>通过<\/td>/);
  assert.match(html,/<td>离子收敛<\/td><td>未记录<\/td>/);
  assert.match(html,/<td>科学精度<\/td><td>未验证<\/td>/);
  assert.match(html,/完整原始记录与代码/);
});

test('untrusted memory fields, source names and Markdown never become active HTML',()=>{
  const hostile='<img src=x onerror=alert(1)><script>bad()</script>';
  const record={...item, title:hostile, session_title:hostile, applicability:hostile, systems:[hostile],
    content:JSON.stringify({original_error:hostile,proposed_reason:hostile,parameter_changes:[{parameter:hostile, current:hostile}]})};
  for (const html of [documentBody(record,hostile,markdown), resultCard(record),
    documentBody({...record,kind:'document',content:hostile+'\n[link](javascript:alert(1))'},hostile,markdown)]) {
    assert.doesNotMatch(html,/<img|<script|href="javascript:/);
    assert.match(html,/&lt;img/);
  }
});

test('legacy lesson prose renders as Markdown rather than failing JSON parsing',()=>{
  assert.match(documentBody({...item,content:'**检查 SCF**'},'source',markdown),/<strong>检查 SCF<\/strong>/);

});


test('memory scope drops inactive filters so hidden selectors cannot override searches',()=>{
  assert.deepEqual(memoryScope('personal','old-chat','old-project'),{scope:'personal',session:'',project_id:''});
  assert.deepEqual(memoryScope('project','old-chat','selected-project'),{scope:'project',session:'',project_id:'selected-project'});
  assert.deepEqual(memoryScope('session','selected-chat','old-project'),{scope:'session',session:'selected-chat',project_id:''});
});

test('memory keeps source provenance while shortening only a matching title prefix',()=>{
  const source = 'Cu(111) / H₂O';
  const record = {...item, session_title:source, title:source+' / 第一步 / SCF'};
  const card = resultCard(record);
  const body = documentBody(record,source,markdown);
  assert.match(card,/class="card-title" data-no-i18n>第一步 \/ SCF<\/span>/);
  assert.equal(card.split(source).length,2);
  assert.ok(body.includes(`title="${record.title}">第一步 / SCF</h2>`));
  assert.ok(body.includes('data-memory-source href="/?session=source"'));
  assert.doesNotMatch(documentBody({...record,session_id:null},source,markdown),/data-memory-source/);
  assert.ok(resultCard({...record,session_title:'Other'}).includes(record.title));
});

test('scientific caveats appear with their evidence rather than on every document',()=>{
  const lesson=documentBody(item,'source',markdown);
  assert.match(lesson,/参数变化不等于已证实的报错根因/);
  const ordinary=documentBody({...item,kind:'document',content:'Research note'},'source',markdown);
  assert.doesNotMatch(ordinary,/参数变化不等于|复用前核对|收敛记录不代表/);
  assert.match(ordinary,/<td>科学精度<\/td><td>未验证<\/td>/);
  assert.match(documentBody({...item,applicability:'Only Cu(111)'},'source',markdown),/data-no-i18n>Only Cu\(111\)/);
});

test('plain notes retain their source and limitations without empty simulation checks', () => {
  const note = {...item, kind:'document', content:'Sample note', evidence:{level:'unverified'},
    source_key:'sample-note', applicability:'Only Cu(100)'};
  const html = documentBody(note, null, markdown);
  assert.doesNotMatch(html, /电子收敛|离子收敛|科学精度/);
  assert.match(html, /sample-note/);
  assert.match(html, /Only Cu\(100\)/);
  assert.match(html, /未核验/);
  const actual = documentBody({...note, evidence:{exit_status:0}}, null, markdown);
  assert.match(actual, /退出码/);
  assert.match(actual, /未验证/);
});

test('calculation fields retain zero, false, unknown results and exact raw evidence',()=>{
  const content=JSON.stringify({status:'failed',finished_ok:false,exit_message:'<img src=x>',
    outputs:{'E (eV)':0, nested:{minimum:-0.0012}}});
  const record={...item,kind:'calculation',content,evidence:{process_state:'completed',exit_status:0}};
  const html=documentBody(record,'source',markdown);
  assert.doesNotMatch(html,/<img|<div class="markdown">/);
  assert.match(html,/步骤状态<\/td><td data-no-i18n>failed/);
  assert.match(html,/进程状态<\/td><td data-no-i18n>completed/);
  assert.match(html,/电子收敛<\/td><td>未记录/);
  assert.match(html,/正常结束<\/td><td data-no-i18n>false/);
  assert.match(html,/E \(eV\)<\/td><td data-no-i18n>0/);
  assert.match(html,/完整原始记录与代码[\s\S]*-0\.0012/);
  assert.match(documentBody({...record,content:'**检查原文件**'},'source',markdown),/<strong>检查原文件<\/strong>/);
});

test('only a complete generated plan is condensed and its full source stays accessible',()=>{
  const plan={title:'Cu',nodes:[{id:'node-source'}],goal:'CO diffusion'};
  const content=plan.goal+'\n\n状态：running。方案及执行节点：\n\n```json\n'+JSON.stringify(plan)+'\n```';
  const html=documentBody({...item,kind:'plan',content,evidence:{status:'running'}},'source',markdown);
  assert.match(html,/步骤数<\/td><td data-no-i18n>1/);
  assert.match(html,/完整原始记录与代码[\s\S]*node-source/);
  const card=resultCard({...item, title:'Cu / NEB',session_title:'Cu'});
  assert.equal(card.match(/Cu/g).length,1);
  assert.match(card,/NEB/);
});
