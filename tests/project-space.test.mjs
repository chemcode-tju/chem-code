import assert from 'node:assert/strict';
import test from 'node:test';
import {setLanguage} from '../frontend/components/i18n.mjs';
import {editable, excerpt, fileSize, itemSummary, itemTitle, resource, spaceIndex, statusLabel, thumbnail,
  versionKey} from '../frontend/projects/project-space-data.mjs';
import {noteView, spaceContent} from '../frontend/projects/project-space-view.mjs';

const recent={id:'output:new',title:'scan.csv',path:'fit/scan.csv',kind:'data',source:'output',
  session_id:'first',version:2,versions:2,group:'a',at:'2026-12-01T10:00:00Z',size:100};
const older={...recent,id:'output:old',version:1,at:'2026-11-30T10:00:00Z',summary:'Old sample'};
const note={id:'note:1',title:'Cu(100) · Fmax',source:'note',kind:'report',body:'# Cu(100) · Fmax\n\n**0.028 eV/Å** 仍需复核。',
  version:1,versions:1,revision:1,at:'2026-12-01T14:00:00Z'};
const folder={id:'folder:1',title:'scan.csv',path:'fit/scan.csv',source:'directory',kind:'data'};
const base={project:{id:'p',name:'Cu'},sessions:[{id:'first',title:'第一轮优化',role:'worker'}],items:[older,note,recent],pins:[older.id]};
const directory={items:[folder]};
const ids=rows=>rows.map(row=>row.id);

test('empty categories never inherit replies from another category',()=>{
  const progress={id:'m1',kind:'progress',title:'Result',source:'message'};
  const index=spaceIndex({...base,items:[progress]},null);
  for (const tab of ['data','report','image','document','structure','pins']) {
    const html=spaceContent(index,{tab,limit:12});
    assert.match(html,/ps-empty/);
    assert.doesNotMatch(html,/data-ps-item="m1"/);
  }
  for (const tab of ['progress','overview','all']) {
    assert.match(spaceContent(index,{tab,limit:12}),/data-ps-item="m1"/);
  }
});

test('latest versions keep their exact sources and explicitly pinned historical versions',()=>{
  const index=spaceIndex(base,directory);
  assert.deepEqual(ids(index.rows),[note.id,recent.id,folder.id]);
  assert.deepEqual(ids(index.kinds.get('data')),[recent.id,folder.id]);
  assert.deepEqual(ids(index.kinds.get('pins')),[older.id]);
  const manual=spaceIndex(base,directory,{},new Map([[versionKey(recent),older.id]]));
  assert.deepEqual(ids(manual.kinds.get('data')),[older.id,folder.id]);
  assert.deepEqual(ids(base.items),[older.id,note.id,recent.id]);
});

test('search and scope filters match individual versions across chat names, paths and body',()=>{
  assert.deepEqual(ids(spaceIndex(base,directory,{query:'第一轮  OLD   fit/scan'}).rows),[older.id]);
  assert.deepEqual(ids(spaceIndex(base,directory,{query:'eV/Å 0.028'}).rows),[note.id]);
  assert.deepEqual(ids(spaceIndex(base,directory,{session:'first',source:'directory'}).rows),[]);
  assert.deepEqual(ids(spaceIndex(base,directory,{session:'none'}).rows),[note.id,folder.id]);
  assert.deepEqual(ids(spaceIndex(base,directory,{order:'oldest'}).rows),[recent.id,note.id,folder.id]);
});

test('reading the newest editable note does not allow modifying history or external reports',()=>{
  assert.equal(editable(note),true);
  assert.equal(editable({...note,versions:2}),false);
  assert.equal(editable({...note,source:'report'}),false);
  assert.equal(editable({...note,revision:null}),false);
  assert.equal(excerpt(note),'0.028 eV/Å 仍需复核。');
  assert.equal(itemSummary(note),note.body);
  assert.equal(excerpt({...note,title:'0.028',body:'0.028 eV/Å'}),'0.028 eV/Å');
  assert.equal(excerpt({...note,body:'#82190 · Slurm COMPLETED'}),'#82190 · Slurm COMPLETED');
  assert.notEqual(statusLabel({source:'plan',status:'completed'}),statusLabel({source:'report',status:'completed'}));
});

test('progress summarizes prose once, retaining adsorption labels, job IDs and original tables',()=>{
  const first='建议先检查 **Cu(100)** 的高误差构型。';
  const table='| 表面 | 力 MAE (eV/Å) |\n|:---|---:|\n| Cu(100) | 0.053 |';
  const body=first+'\n\n'+table+'\n\n复核 `*CO` 和 [*OH](result(1).csv)。';
  const entry={id:'m1',source:'message',kind:'progress',title:first,body};
  assert.equal(itemTitle(entry),'建议先检查 Cu(100) 的高误差构型。');
  assert.equal(excerpt(entry),'复核 *CO 和 *OH。');
  assert.equal(itemSummary(entry),body);
  assert.equal(itemTitle({...entry,title:'82190',body:'#82190'}),'#82190');
  assert.equal(itemTitle({...entry,title:'CO on Cu(100)',body:'*CO on Cu(100)'}),'*CO on Cu(100)');
  assert.equal(itemTitle({...entry,title:'Cu**',body:'**Cu**'}),'Cu');
  assert.equal(itemTitle({...entry,title:'0.028',body:'0.028 eV/Å'}),'0.028');
  assert.equal(excerpt({...entry,body:first}),'');
  assert.equal(excerpt({...entry,body:'F ≈ |E| / Å'}),'F ≈ |E| / Å');
  assert.equal(excerpt({...entry,body:first+'\n\n```python\nprint(5)\n```'}),'');
  const index=spaceIndex({...base,items:[entry,note],pins:[entry.id,note.id]});
  const overview=spaceContent(index,{tab:'overview',limit:12});
  assert.equal(overview.match(/data-ps-item="m1"/g).length,1);
  assert.equal(overview.replace(/<[^>]+>/g,'').match(/建议先检查/g).length,1);
  assert.doesNotMatch(overview,/\*\*|\|:---/);
  assert.equal(index.kinds.get('pins').length,2);
  assert.match(spaceContent(index,{tab:'pins',limit:12}),/data-ps-item="m1"/);
  const article=noteView(index,entry,text=>text);
  assert.equal(article.replace(/<[^>]+>/g,'').match(/建议先检查/g).length,1);
  assert.ok(article.includes(table));
});

test('job groups retain exact run identity across reused Slurm IDs, filenames, kinds and revisions',()=>{
  const scope={source:'collection',host:'nd2',job_id:'420',state:'COMPLETED',collection_key:'one'};
  const report={...note,...scope,id:'report:job',group:'note'};
  const log={...recent,...scope,id:'data:job',url:'/files/log',truncated:true};
  const others=[{...log,id:'data:prior',collection_key:'two'},{...log,id:'data:other',host:'nd3',collection_key:'three'}];
  const snapshot={...base,items:[report,log,...others,...base.items]};
  assert.equal(spaceIndex(snapshot,directory).kinds.get('collections').length,3);
  assert.deepEqual(ids(spaceIndex(snapshot,directory,{source:'collection',query:'nd3 #420'}).rows),['data:other']);
  const selected=spaceIndex(snapshot,directory,{collectionKey:'one'});
  assert.deepEqual(ids(selected.rows),[report.id,log.id]);
  assert.equal(selected.kinds.get('pins').length,0);
  assert.equal(editable(report),true);
  assert.equal(editable({...report,versions:2}),false);
  assert.equal(editable({...log,revision:1}),false);
  assert.notEqual(versionKey(recent),versionKey(log));
  assert.notEqual(versionKey(log),versionKey(others[0]));
  const html=spaceContent(selected,{tab:'collections',job:{key:'one'},limit:10});
  assert.match(html,/仅日志尾段/);
  assert.match(html,/nd2 · #420/);
  assert.doesNotMatch(html,/nd3|data:prior|已收敛/);
});

test('collection snippets omit audit separators but preserve failures, negative values and the full original',()=>{
  const entry={...note,source:'collection',body:'能量差 −0.032 eV\n\n---\n\n作业核对\n\n-0.013 eV'};
  assert.equal(excerpt(entry),'能量差 −0.032 eV');
  assert.equal(itemSummary(entry),entry.body);
  assert.equal(excerpt({...entry,source:'note'}),'能量差 −0.032 eV 作业核对 -0.013 eV');
  assert.equal(excerpt({...entry,body:'_ _ _\n-0.010 eV'}),'-0.010 eV');
  const progress={...entry,kind:'progress',body:'COMPLETED 2 · FAILED 1\n\n'};
  assert.equal(excerpt({...progress,body:progress.body+'主对话已汇报，报告已存入资料空间'}),'COMPLETED 2 · FAILED 1');
  assert.match(excerpt({...progress,body:progress.body+'未找到主对话的完整回复'}),/FAILED 1 未找到/);
});

test('same-name files retain their source folders across a search, with stable links and no inferred job IDs',()=>{
  const file={...recent,source:'collection',host:'nd2',job_id:'训练',collection_key:'batch',
    path:'501_2/scan.csv',url:'/files/scan',version:1,versions:1};
  const other={...file,id:'file:other',group:'b',path:'502_1/scan.csv'};
  const anotherBatch={...file,id:'file:prior',collection_key:'previous',path:'unrelated/scan.csv'};
  const picture={...file,id:'img',kind:'image',group:'plot',title:'fit.png',path:'p<1>/fit.png',url:'/files/fit'};
  const pictures=[picture,{...picture,id:'img:other',group:'plot2',path:'second/fit.png'}];
  const snapshot={...base,items:[file,other,anotherBatch,...pictures],pins:[]};
  const index=spaceIndex(snapshot);
  assert.equal(index.folders.get(other.id),'502_1/');
  assert.equal(index.folders.has(anotherBatch.id),false);
  const visible=spaceContent(spaceIndex(snapshot,null,{query:'501_2'}),{tab:'overview',limit:6});
  assert.match(visible,/ps-folder">501_2\//);
  assert.match(visible,/title="501_2\/scan.csv"/);
  assert.match(visible,/data-ps-action="source"[\s\S]*aria-label="打开来源对话 · 第一轮优化"/);
  assert.match(visible,/nd2 · 训练/);
  assert.doesNotMatch(visible,/502_1|unrelated/);
  const gallery=spaceContent(index,{tab:'image',limit:6});
  const combined=spaceContent(index,{tab:'data',limit:6});
  assert.doesNotMatch(combined,/data-ps-context/);
  const dataList=items=>spaceContent(spaceIndex({...base,items}),{tab:'data',limit:6});
  assert.match(dataList([file,other]),/data-ps-context/);
  assert.doesNotMatch(dataList([file,{...other,run_id:'different'}]),/data-ps-context/);
  assert.doesNotMatch(dataList([file,{...other,session_id:'different'}]),/data-ps-context/);
  assert.match(gallery,/p&lt;1&gt;\/fit.png/);
  assert.doesNotMatch(gallery,/<1>/);
});

test('thumbnails reject external, active and SVG resources and allow same-origin raster images',()=>{
  const origin='https://project.test', image={kind:'image',name:'plot.png',url:'/files/one'};
  assert.equal(thumbnail(image,origin),origin+'/files/one');
  for (const value of ['//other.test/p','https://other.test/p','javascript:1','data:image/png,abc','https://u@project.test/name']) {
    assert.equal(resource(value,origin),'');
  }
  for (const override of [{url:'/files/p%2esvg'},{mime:'image/svg+xml'},{title:'x.SVG'},{mime:'text/html'},{kind:'document'}]) {
    assert.equal(thumbnail({...image,...override},origin),'');
  }
  assert.equal(fileSize(null),'');
  assert.equal(fileSize(0),'0 B');
  assert.equal(fileSize(1024),'1 KiB');
});

test('only UI labels change language and research titles are escaped',()=>{
  const unsafe={...note,title:'报告 <img src=x onerror=alert(1)> 0.028 eV/Å'};
  try {
    setLanguage('en');
    const index=spaceIndex({...base,items:[unsafe]},null);
    const html=spaceContent(index,{tab:'report',limit:10});
    assert.match(html,/Reports/);
    assert.match(html,/报告 &lt;img src=x onerror=alert\(1\)&gt; 0.028 eV\/Å/);
    assert.doesNotMatch(html,/<img |已收敛/);
  } finally { setLanguage('zh-CN'); }
});
