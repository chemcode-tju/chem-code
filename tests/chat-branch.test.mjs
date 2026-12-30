import assert from 'node:assert/strict';
import test from 'node:test';
import {buildTurns} from '../src/chemistry_agent/web/core.mjs';
import {canBranch} from '../src/chemistry_agent/web/chat-branch.mjs';

test('history addresses include tool traces, task events and duplicate answers',()=>{
  const messages=[
    {role:'user',content:'first'},
    {role:'assistant',content:'activity',tool_calls:[{id:'c',function:{name:'read'}}]},
    {role:'tool',tool_call_id:'c',content:'{}'},
    {role:'assistant',content:'repeated'},
    {role:'assistant',task_event:'task:1',content:'notification'},
    {role:'user',content:'second'},
    {role:'assistant',content:'repeated'},
  ];
  const [first,event,last]=buildTurns(messages,[{id:'latest',status:'completed',started_at:'2',answer:'repeated'}]);
  assert.deepEqual([first.userThrough,first.answerThrough,event.answerThrough,last.userThrough,last.answerThrough],[1,4,5,6,7]);
  assert.equal(first.run,null);
  assert.ok(canBranch(first) && canBranch(last));
  assert.equal(canBranch(event),false);
});

test('unpaired background, live, incomplete and tool-only turns cannot be used as branch points',()=>{
  const [background,activity]=buildTurns([
    {role:'assistant',content:'job finished'},
    {role:'user',content:'go'},
    {role:'assistant',content:'working',tool_calls:[{id:'c',function:{name:'read'}}]},
  ]);
  assert.equal(canBranch(background),false);
  assert.equal(canBranch(activity),false);
  const answer={answer:'ok',userThrough:1,answerThrough:2};
  for (const invalid of [{background:true},{live:true},{run:{status:'failed'}},{run:{status:'running'}},
    {answerThrough:1},{answerThrough:NaN},{answer:' '},{answer:null},{answer:{}}]) {
    assert.equal(canBranch({...answer,...invalid}),false);
  }
});
