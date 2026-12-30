import test from 'node:test';
import assert from 'node:assert/strict';
import {compareFiles,previewLines,changeWindow,maxCompareBytes,maxCompareLines} from '../src/chemistry_agent/web/file-difference.mjs';
import {quoteDifference} from '../src/chemistry_agent/web/file-compare.mjs';
import {fileCategory,relativeEntry,sizeLabel,sortEntries,fileMetadata} from '../src/chemistry_agent/web/file-browser-tools.mjs';

const preview=(text,truncated=false)=>({kind:'text',text,truncated});
const compare=(a,b,ignoreWhitespace=false)=>compareFiles(preview(a),preview(b),ignoreWhitespace);

test('normalizes line endings but preserves missing final newline and actual empty lines',()=>{
  assert.deepEqual(compare('','').rows,[]);
  assert.deepEqual(compare('α\r\nβ\r','α\nβ\n').changes,[]);
  assert.deepEqual(compare('\n','').counts,{deleted:1,changed:0,added:0});
  assert.deepEqual(compare('A\n','A').counts,{deleted:0,changed:1,added:0});
  assert.equal(previewLines(preview('A')).noNewline,true);
});

test('pairs substitutions and counts additions/removals only when they exceed adjacent edits',()=>{
  const model=compare('head\nx\nremove\nmid\ncommon\na\nq\n','head\ny\nmid\ncommon\nb\nadd\nq\n');
  assert.deepEqual(model.counts,{added:1,deleted:1,changed:2});
  assert.deepEqual(model.changes,[{start:1,end:3},{start:5,end:7}]);
  assert.deepEqual(model.rows[2],{kind:'deleted',a:2,b:null});
  assert.deepEqual(model.rows[6],{kind:'added',a:null,b:5});
  assert.deepEqual(model.rows[7],{kind:'same',a:6,b:6});
  const view=changeWindow(model,1);
  assert.equal(view.whole,true);
  assert.deepEqual([view.start,view.from,view.to,view.end],[0,5,7,8]);
});

test('ignoring spaces and tabs is explicit and never rounds or changes numerical values',()=>{
  assert.equal(compare('a\t=\t1.000\n','a= 1.000\n').counts.changed,1);
  const model=compare('a\t=\t1.000\nb=1.00\n','a= 1.000\nb=1.0\n',true);
  assert.equal(model.counts.changed,1);
  assert.equal(model.left.lines[0],'a\t=\t1.000');
  assert.equal(compare('a\n','a\n  \n',true).counts.added,1);
});

test('line and UTF-8 byte limits include every complete line without quoting a fragment',()=>{
  const lines=Array(maxCompareLines).fill('x').join('\n');
  for (const text of [lines,lines+'\n']) {
    const value=previewLines(preview(text));
    assert.equal(value.truncated,false);
    assert.equal(value.lines.length,maxCompareLines);
  }
  for(const text of [lines+'\nx',lines+'\nx\n',lines+'\nx\ny\n']) {
    const value=previewLines(preview(text));
    assert.equal(value.truncated,true);
    assert.equal(value.lines.length,maxCompareLines);
  }
  assert.deepEqual(previewLines(preview('text\npartial',true)).lines,['text']);
  assert.deepEqual(previewLines(preview('text\n',true)).lines,['text']);
  const large=previewLines(preview('物理\n'+'测'.repeat(maxCompareBytes/2)));
  assert.equal(large.truncated,true);
  assert.deepEqual(large.lines,['物理']);
  assert.ok(previewLines(preview('X'.repeat(maxCompareBytes+1))).error);
  assert.equal(compareFiles(preview('A\nB',true),preview('A\n')).truncated,true);
});

test('binary data or an incomplete first line gives an explicit error on the correct side',()=>{
  assert.equal(compareFiles({kind:'image'},preview('ok')).invalid,0);
  assert.equal(compareFiles(preview('ok'),preview('partial',true)).invalid,1);
  assert.ok(compareFiles({kind:'text',text:null},preview('ok')).error);
});

test('sparse changes across a long log preserve internal common lines',()=>{
  const lines=Array.from({length:maxCompareLines},(_,i)=>'step '+i);
  const next=lines.slice();
  for(const i of [0,4000,7999]) next[i]+=' changed';
  const model=compare(lines.join('\n'),next.join('\n'));
  assert.equal(model.coarse,false);
  assert.deepEqual(model.counts,{added:0,deleted:0,changed:3});
  assert.equal(model.rows.length,maxCompareLines);
  const view=changeWindow(model,1);
  assert.deepEqual([view.start,view.from,view.to,view.end],[3997,4000,4001,4004]);
  const compact=changeWindow(model,1,0,true);
  assert.deepEqual([compact.start,compact.end],[4000,4001]);
});

test('very dense edits warn and page through the full bounded range',()=>{
  const model=compare('x\n'.repeat(maxCompareLines),'y\n'.repeat(maxCompareLines));
  assert.equal(model.coarse,true);
  assert.equal(model.counts.changed,maxCompareLines);
  assert.equal(model.changes.length,1);
  const first=changeWindow(model,0),last=changeWindow(model,0,Number.MAX_SAFE_INTEGER);
  assert.equal(first.to-first.from,80);
  assert.equal(last.from,maxCompareLines-first.step);
  assert.equal(last.to,maxCompareLines);
  assert.equal(changeWindow(model,1),null);
});

test('repeated lines consume both input sequences exactly once in stable order',()=>{
  let seed=7654321;
  const draw=()=>((seed=(1664525*seed+1013904223)>>>0)>>>16);
  const make=()=>Array.from({length:draw()%30},()=>['','a','b','零','−3.20'][draw()%5]+'\n').join('');
  for(let trial=0;trial<160;trial++) {
    const model=compare(make(),make());
    const expected={added:0,deleted:0,changed:0};
    let a=0,b=0;
    for(const [i,row] of model.rows.entries()) {
      if (row.a!==null) assert.equal(row.a,a++);
      if (row.b!==null) assert.equal(row.b,b++);
      if (row.kind==='same') assert.equal(model.left.lines[row.a],model.right.lines[row.b]);
      else expected[row.kind]++;
      assert.equal(model.changes.some(({start,end})=>start<=i && i<end),row.kind!=='same');
    }
    assert.equal(a,model.left.lines.length);
    assert.equal(b,model.right.lines.length);
    assert.deepEqual(model.counts,expected);
  }
});

test('draft uses a safe Markdown fence and only the selected changed lines, rejecting overlong quotes',()=>{
  const ticks=String.fromCharCode(96).repeat(5);
  const model=compare('A\nold\nkeep\nhidden','A\n'+ticks+'\nkeep\nother');
  const draft=quoteDifference(model,['<name>','new'],1,2);
  assert.ok(draft.includes(ticks+ticks[0]+'diff\n'));
  assert.ok(draft.includes('- 2 | old\n+ 2 | '+ticks));
  assert.ok(!draft.includes('hidden') && !draft.includes('keep'));
  assert.equal(quoteDifference(model,['a','b'],0,1),'');
  const large=compare('a','b'.repeat(12000));
  assert.equal(quoteDifference(large,['a','b'],0,1),'');
});

test('file metadata handles missing details, escapes file names and recognizes common research data',()=>{
  for(const [name,kind] of [['CONTCAR','structure'],['run.inp','input'],['energies.csv','table'],['REPORT.pdf','document'],['OUTCAR','log'],['vasprun.xml','log'],['view.png','image']]) {
    assert.equal(fileCategory(name),kind,name);
  }
  assert.equal(fileCategory('OUTCAR','directory'),'directory');
  assert.equal(sizeLabel(1536),'1.5 KiB');
  assert.equal(sizeLabel(0),'0 B');
  assert.equal(sizeLabel(null),'');
  const meta=fileMetadata({kind:'file',name:'<b>"x"</b>.txt'});
  assert.ok(!meta.attrs.includes('<b>') && !meta.attrs.includes('"x"'));
  assert.ok(!meta.meta.includes('Invalid Date') && !meta.meta.includes('undefined'));
});

test('folders always come first, followed by natural names or measured metadata',()=>{
  const files=[{kind:'input',name:'run10.in',size:'100',mtime:'1'},{kind:'input',name:'run2.in',size:'40',mtime:'2'},{kind:'directory',name:'x'}];
  const sorted=method=>[...files].sort((a,b)=>sortEntries(a,b,method)).map(item=>item.name);
  for(const method of ['name','mtime']) assert.deepEqual(sorted(method),['x','run2.in','run10.in']);
  for(const method of ['reverse','size']) assert.deepEqual(sorted(method),['x','run10.in','run2.in']);
  assert.ok(sortEntries({name:'A',size:''},{name:'B',size:'0'},'size')>0);
});

test('relative file names never accept root escape, reserved subtrees or control characters',()=>{
  for(const path of ['','/etc','a/../b','a/b/.x','a//b','a\\b','a/node_modules/b','A/Archive/b','a/\tx','a/__pycache__/x','x'.repeat(4097),null]) {
    assert.equal(relativeEntry(path),false,String(path));
  }
  for(const path of ['work/INCAR','中文 目录/model.bak','file <x> & "y".txt']) assert.equal(relativeEntry(path),true,path);
});
