import assert from 'node:assert/strict';
import test from 'node:test';
import {activity, activitySteps, answerBox, answerFooter, capacityFooter, capacityNotice, liveAnswerFooter, progressMarkdown, visibleReference} from '../frontend/chat/answer-ui.mjs';

test('only pure model capacity diagnostics fold, preserving every retry',()=>{
  const error='UNAVAILABLE (code 503): No capacity available for model gemini-test on the server';
  const retries=Array.from({length:8},(_,n)=>`\n⚠ API error (attempt ${n+1}): ${error}\n`).join('');
  const log=retries+`⚠ Our servers are experiencing high traffic right now, please try again in a minute. (${error})\n`;
  assert.match(capacityNotice(retries,true),/正在重试/);
  assert.match(capacityNotice(log),/8 次尝试/);
  assert.ok(capacityNotice(log).includes(log));
  assert.equal(activitySteps([{type:'provider_error',text:log}]),capacityNotice(log));
  for(const other of [retries,retries+'E = -0.42 eV','引用日志\n'+log,log+'\nAnswer',log.replace('gemini-test','<img>')])
    assert.equal(capacityNotice(other),'');
});

test('only generated revision envelopes are omitted from chat presentation', () => {
  const generated = '修改方案/步骤：Cu(100) 优化；先读取 calculation_plan_get，再用 calculation_plan_save 修改 plan_id=abc-123，expected_revision=3。';
  assert.equal(visibleReference(generated), '');
  assert.equal(visibleReference('修改步骤：表面；用 calculation_prepare.revises_preview_id 替换草案 abc-123'), '');
  for (const source of ['论文摘要：Cu(100)', '说明 calculation_plan_get 的作用', '修改方案/步骤：我的原始笔记', generated+'\n附：实验条件']) assert.equal(visibleReference(source), source);
});

test('completed plain answers have a duration, not an empty expandable log', () => {
  const html = activity({id:'plain',start:'2026-11-17T00:00:00Z',end:'2026-11-17T00:00:04Z'});
  assert.match(html,/4 秒/);
  assert.equal(activity({id:'short', start:'2026-11-17T00:00:00Z',end:'2026-11-17T00:00:00.7Z'}),'');
  const tools=activity({id:'fast',start:'2026-11-17T00:00:00Z',end:'2026-11-17T00:00:00.7Z',
    calls:[{name:'read',success:true}]});
  assert.match(tools,/处理过程/);
  assert.doesNotMatch(tools,/用时 0 秒/);
  assert.doesNotMatch(html,/<details|未调用工具/);
  assert.match(activity({id:'live',start:'2026-11-17T00:00:00Z',running:true}),/<details/);
  assert.match(activity({id:'comment',steps:[{type:'commentary',text:'Checking the result'}]}),/Checking the result/);
});

test('a historical activity without timestamps has a label and never counts up', () => {
  const recorded = activity({id:'old', start:'2026-01-01T00:00:00Z', calls:[{name:'read'}]});
  assert.match(recorded, /<span>处理过程<\/span>/);
  assert.doesNotMatch(recorded, /data-clock|用时/);
  const footer = capacityFooter(1,true);
  assert.match(footer, /data-restore-question title="将问题文字放回输入框" aria-label="将问题文字放回输入框"/);
  assert.doesNotMatch(footer, />将问题文字放回输入框</);
  assert.doesNotMatch(capacityFooter(1,false), /data-restore-question/);
});

test('tool failure does not assume incorrect user input', () => {
  const html=activitySteps([], [{name:'remote_shell',success:false,arguments:{command:'pwd'},result:{error:'timeout'}}]);
  assert.match(html,/未完成/); assert.match(html,/timeout/); assert.doesNotMatch(html,/需调整输入/);
});

test('message footer can follow attachments while preserving completed and streaming copy sources', () => {
  const completed=answerBox('<p>Energy = -12.35 eV</p>');
  assert.doesNotMatch(completed,/data-copy/);
  const withFiles=completed+'<div data-generated-run="run-1">result.xyz</div>'+answerFooter(3);
  assert.ok(withFiles.indexOf('result.xyz')<withFiles.indexOf('data-copy="3"'));
  const progress=progressMarkdown({render:source=>`<p>${source}</p>`},'Energy = -12.35 eV');
  assert.match(progress,/data-source="Energy = -12.35 eV"/);
  assert.ok(progress.indexOf('</p>')<progress.indexOf('data-copy-markdown'));
  const live=activity({id:'live',running:true,draftRequest:'request-1'});
  assert.doesNotMatch(live,/data-copy-live/);
  assert.match(liveAnswerFooter('request-1'),/data-copy-live="request-1"/);
  assert.match(liveAnswerFooter('request-1'),/data-live-footer="request-1" hidden/);
});
