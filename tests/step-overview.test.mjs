import test from 'node:test';
import assert from 'node:assert/strict';
import { overviewContent, resultPresentation, stepOverview } from '../frontend/workspace/compute/step-overview.mjs';

test('a presentation can only reference the same result and cannot inject markup or status', () => {
  const result = {
    fit: {barrier: 0, samples: 14},
    presentation: {
      version: 1, summary: '<img onerror=alert()>', status:'passed',
      metrics:[
        {label:'Barrier', path:['fit','barrier'], unit:'eV', value:20},
        {label:'Bogus', path:['other']},
        {label:'Repeat', path:['fit','barrier']},
        {label:'Unsafe', path:['constructor']},
        {label:'Bad', path:['fit','samples'], unit:'x'.repeat(50)},
      ],
    },
  };
  const view = resultPresentation(result);
  assert.deepEqual(view.metrics,[{label:'Barrier',value:'0',unit:'eV',path:['fit','barrier']}]);
  const markup = stepOverview(null, result);
  assert.doesNotMatch(markup, /<img|passed|20 eV/);
  assert.match(markup, /&lt;img/);
});

test('unknown formats show only a bounded scalar summary without interpreting arbitrary fields', () => {
  const raw = {id:2, api_key:1, access_token:1, note:'done', x:0, y:2, z:3, k:4, n:5};
  assert.deepEqual(resultPresentation(raw).metrics.map(row=>row.label), ['x','y','z','k']);
  assert.equal(stepOverview(null, {presentation:{version:2,summary:'wrong'}, data:[1]}),'');
  assert.equal(stepOverview(null, {presentation:{version:1,metrics:[null,{path:5}]}}),'');
});

test('scheduler exit and scientific acceptance stay separate even for missing evidence', () => {
  const job = {host:'cluster',scheduler_id:'580',scheduler:'completed',evidence:{
    neb_force:0.062,neb_target:0.03,neb_status:'unconverged',neb_step:54,
  }};
  const html = stepOverview(job);
  for (const value of ['#580','completed','0.062','0.03','54','未收敛']) assert.ok(html.includes(value));
  assert.doesNotMatch(stepOverview({scheduler:'completed'}), /收敛|通过/);
  assert.doesNotMatch(stepOverview({evidence:{neb_force:0}}), /通过|NaN|Infinity/);
  assert.doesNotMatch(stepOverview({evidence:{neb_force:0, neb_target:0}}), /step-scale/);
});

test('a task report follows only its adopted executions and cannot overwrite scheduler facts', () => {
  const report = {reason:'Check the reference.', accepted_jobs:['adopted'], result:{barrier:0.7}};
  const runtime = {reports:[report],outputs:{result:report.result}};
  assert.deepEqual(overviewContent(runtime,'old'),{});
  const view = overviewContent(runtime,'adopted');
  const html = stepOverview({scheduler:'failed'},view.result,true,view.report);
  assert.match(html,/failed/);
  assert.match(html,/Check the reference/);
  assert.match(html,/0.7/);
  assert.match(html,/Agent 解读/);
  assert.deepEqual(overviewContent(runtime,null),view);
});
