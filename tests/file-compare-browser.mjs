// Isolated file browser exercises. No local files or remote filesystem are opened.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {inspectorPage} from './inspector-fixture.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
const output=process.env.INSPECTOR_SCREENSHOTS;
if(output) mkdirSync(output,{recursive:true});
const errors=[];
async function fixture(width,height,panel,theme,split=false,english=false) {
  const page=await inspectorPage(browser,{width,height,panel,theme,split,touch:width===390,errors});
  await page.evaluate(async english=>{
    const {createFileBrowser}=await import('/assets/workspace/files/file-browser.mjs');
    if (english) (await import('/assets/components/i18n.mjs')).setLanguage('en');
    const $=selector=>document.querySelector(selector);
    $('[data-dock-tab="file"]').hidden=false;
    $('#inspector-tab-file').setAttribute('aria-selected','true');
    $('#inspector-launcher').hidden=true;
    $('#inspector-panel-file').hidden=false;
    const dir=name=>({kind:'directory',name});
    const file=(name,size,age=0)=>({kind:'file',name,size,mtime:1798370120-age});
    const files=[
      dir('CO 稳定性'),dir('relax-02'),dir('relax-10'),file('INCAR',162),file('CONTCAR',3752),
      file('OUTCAR',1690210,7000),file('energy.csv',1541),file('optimized.png',73218),file('analysis.py',567),
      file('notes.md',16,500),file('checkpoint.bak',200),file('model.bin',12670),
      file('x <label> & "s".txt',198),file('../forbidden',18),file('.hidden',23),
    ];
    const relax=[dir('step_1'),file('INCAR',231),file('CONTCAR',3791),file('run.log',3780),file('sample.in',49)];
    const before='SYSTEM = Cu(111) + CO\nENCUT = 500\nISMEAR = 0\nSIGMA = 0.10\nEDIFF = 1E-6\nIBRION = 2\nNSW = 100\nLREAL = Auto\n';
    const after='SYSTEM = Cu(111) + CO\nENCUT = 550\nISMEAR = 0\nSIGMA = 0.05\nEDIFF = 1E-7\nEDIFFG = -0.02\nIBRION = 2\nNSW  =  100\n';
    window.filesSession='sample-session';
    window.fileRequests=[];window.drafts=[];window.copied=[];
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied.push(text)}});
    const api=async path=>{
      const url=new URL(path,location.href);
      const query=Object.fromEntries(url.searchParams);
      const op=url.pathname.split('/').at(-1);
      window.fileRequests.push({op,...query});
      if (op==='sources') return {sources:[{id:'workspace',label:'对话工作区'},{id:'local',label:'本机'},{id:'ssh:fixture',label:'Fixture SSH'}]};
      if (op==='directory') return {root:query.source==='workspace'?null:'/synthetic',entries:query.path?relax:files};
      if (op==='search') return {files:query.q.toLowerCase()==='incar'?[{...files[3],path:'INCAR'},{...relax[1],path:'relax-02/INCAR'}]:
        query.q==='car'?[{...files[3],path:'INCAR'},{...files[5],path:'OUTCAR'}]:[]};
      if (op==='preview') {
        if (window.delayed) await new Promise(resolve=>{(window.unblock??=[]).push(resolve);});
        if (window.unavailable) throw Error('Fixture offline');
        if (query.path==='model.bin') return {kind:'binary',downloadable:true,size:12670};
        if (window.dense) return {kind:'text',text:(query.path==='INCAR'?'line\n':'<i>new</i>\n').repeat(8100)};
        const text=query.path==='INCAR'?before:after;
        return {kind:'text',text:window.truncated?text+'part':text,downloadable:true,truncated:!!window.truncated};
      }
      throw Error('Unexpected service access: '+path);
    };
    const controller=createFileBrowser({api,session:()=>window.filesSession,viewer:{},appendDraft:text=>window.drafts.push(text)});
    window.filesUI=controller;
    controller.activate();
    await document.fonts.ready;
  },english);
  return page;
}

async function run(width,height,panel,theme,split=false,english=false) {
  const page=await fixture(width,height,panel,theme,split,english);
  const prefix=[width,panel,theme,english?'en':'zh'].join('-');
  const one=selector=>page.locator(selector).first();
  const click=selector=>one(selector).click();
  const visible=selector=>one(selector).waitFor();
  const entry=path=>'#file-browser-tree [data-entry="'+path+'"]';
  const box=selector=>one(selector).boundingBox();
  const treeCompare='[data-files="compare"]',runCompare='[data-files="run"]',back='[data-diff="back"]';
  async function shot(name) {
    await page.mouse.move(0,0);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())));
    if(output) await page.locator('#inspector').screenshot({path:join(output,prefix+'-'+name+'.png'),animations:'disabled'});
    const errors=await page.evaluate(()=>{
      const targets=['.file-tree-pane','.file-tools','.file-find-row','.file-browser-layout','.file-filters','.file-pick',
        '.file-preview-header','.file-compare','.diff-navigation','.diff-files','.diff-code','.diff-row','.diff-confirm'];
      return [...document.querySelectorAll(targets.join(','))].filter(node=>node.getClientRects().length && node.scrollWidth>node.clientWidth+1)
        .map(node=>[node.className,node.clientWidth,node.scrollWidth]);
    });
    assert.deepEqual(errors,[],prefix+' '+name+' clips '+JSON.stringify(errors));
  }
  await page.locator('#file-browser-source').selectOption('local');
  await visible(entry('INCAR'));
  assert.equal(await page.locator('#file-browser-tree [data-entry="../forbidden"],[data-entry=".hidden"]').count(),0);
  assert.equal(await page.locator('#file-browser-tree label').count(),0);
  assert.equal(await page.evaluate(()=>window.fileRequests.find(r=>r.op==='directory').details),'true');
  await shot('tree');
  await click('[data-files=details]');
  await visible('.file-entry-meta');
  await shot('details');
  await click('[data-files=filters]');
  await page.locator('[data-sort]').selectOption('size');
  assert.equal(await one('[data-file]').getAttribute('data-entry'),'OUTCAR');
  await page.locator('[data-type]').selectOption('input');
  assert.equal(await page.locator('[data-file]:visible').count(),2);
  await shot('filter');
  await click('[data-files=reset]');
  await page.locator('[data-clean]').check();
  assert.equal(await one(entry('checkpoint.bak')).isVisible(),false);
  await click('[data-files=reset]');
  await click('[data-files=filters]');
  await page.locator('li[data-name="INCAR"] .file-browser-row').hover();
  await click('li[data-name="INCAR"] [data-files=copy]');
  assert.deepEqual(await page.evaluate(()=>window.copied),['/synthetic/INCAR']);
  await click(entry('INCAR'));
  await visible('[data-compare-base]');
  await click('[data-compare-base]');
  await click('li[data-name="relax-02"] [data-files=enter]');
  await visible(entry('relax-02/INCAR'));
  await click('[data-files=recent]');
  await click('[data-files=pin]');
  await visible('[data-unpin="relax-02"]');
  await click('[data-files=recent]');
  await click(entry('relax-02/INCAR'));
  await shot('selected');
  await click(runCompare);
  await visible('.diff-code .diff-row');
  await shot('comparison');
  assert.equal(await page.locator('[data-stat=changed] b').innerText(),'~4');
  assert.equal(await page.locator('[data-stat=deleted] b').innerText(),'−1');
  assert.equal(await page.locator('[data-stat=added] b').innerText(),'+1');
  assert.equal(await page.locator('[data-change-index]').getAttribute('max'),'3');
  await click('[data-diff=next]');
  assert.equal(await page.locator('[data-change-index]').inputValue(),'2');
  if (panel>600) {
    assert.ok((await box('.diff-row[data-change=changed] [data-side=b]')).x>(await box('.diff-row [data-side=a]')).x+250);
    await click('[data-diff=columns]');
    await shot('unified');
  } else {
    assert.equal(await page.locator('[data-diff=columns]').isVisible(),false);
  }
  await click('[data-diff=only]');
  assert.equal(await page.locator('.diff-row[data-change=same]').count(),0);
  await click('[data-diff=quote]');
  await shot('quote');
  const draft=await page.locator('.diff-confirm textarea').inputValue();
  assert.ok(draft.includes('SIGMA = 0.10') && draft.includes('SIGMA = 0.05') && draft.includes('EDIFFG'));
  assert.deepEqual(await page.evaluate(()=>window.drafts),[]);
  await click('[data-diff=cancel]');
  assert.deepEqual(await page.evaluate(()=>window.drafts),[]);
  await click('[data-diff=quote]');
  await click('[data-diff=confirm]');
  assert.deepEqual(await page.evaluate(()=>window.drafts),[draft]);
  if (panel===300) {
    await page.evaluate(()=>{
      const range=document.createRange();
      range.selectNodeContents(document.querySelector('[data-current] [data-side="a"] code'));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await click('[data-diff=quote]');
    const lines=await page.locator('.diff-confirm textarea').inputValue();
    assert.ok(lines.includes('SIGMA = 0.10') && lines.includes('SIGMA = 0.05') && !lines.includes('EDIFF'));
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(()=>window.drafts),[draft]);
  }
  await click('[data-diff=swap]');
  await page.locator('[data-ignore-space]').check();
  assert.equal(await page.locator('[data-stat=changed] b').innerText(),'~3');
  assert.equal(await page.locator('[data-stat=added] b').innerText(),'+1');
  const reads=await page.evaluate(()=>window.fileRequests.filter(r=>r.op==='preview'));
  assert.equal(reads.length,3);
  for(const item of reads) assert.equal(item.root,'/synthetic');
  await click(back);
  await click('[data-files=cancel]');
  await click('[data-open-folder=""]');
  await visible(entry('INCAR'));
  await click('[data-files=recent]');
  await click('.file-places [data-open-folder="relax-02"]');
  await visible(entry('relax-02/INCAR'));
  if (panel===300) {
    await click(treeCompare);
    await page.locator('#file-browser-filter').fill('incar');
    await click('#file-browser-results [data-entry="INCAR"]');
    await click('#file-browser-results [data-entry="relax-02/INCAR"]');
    await page.evaluate(()=>{window.truncated=true;});
    await click(runCompare);
    await visible('.diff-notice');
    await shot('truncated');
    await click(back);
    await page.evaluate(()=>{window.unavailable=true;});
    await click(runCompare);
    await visible('#file-preview-body [role=alert]');
    await page.evaluate(()=>{window.unavailable=false;window.delayed=true;});
    await click('#file-preview-body .file-tree-more');
    await page.waitForFunction(()=>window.unblock?.length===2);
    await page.evaluate(()=>{
      window.filesSession='another-session';
      window.filesUI.syncSession();
      for(const finish of window.unblock) finish();
    });
    await page.waitForFunction(()=>!document.querySelector('[data-comparing]'));
    assert.equal(await page.locator('.diff-code').count(),0);
    assert.equal(await page.locator('.file-pick').isVisible(),false);
    await page.locator('#file-browser-filter').fill('');
    await click('[data-open-folder=""]');
    await visible(entry('model.bin'));
    await click(treeCompare);
    await click(entry('INCAR'));
    await click(entry('model.bin'));
    await page.evaluate(()=>{window.delayed=false;});
    await click(runCompare);
    await visible('.diff-notice');
    assert.equal(await page.locator('.diff-navigation').isVisible(),false);
    await click(back);
    await click('[data-files=cancel]');
    await page.locator('#file-browser-source').selectOption('workspace');
    await visible(entry('INCAR'));
    const search=page.locator('#file-browser-filter');
    await search.fill('car');
    await visible('#file-browser-results [data-entry="INCAR"]');
    await search.press('ArrowDown');
    assert.equal(await one('[data-highlighted]').getAttribute('data-entry'),'INCAR');
    await click('[data-files=filters]');
    await page.locator('[data-type]').selectOption('log');
    await search.press('Enter');
    await visible('[data-compare-base]');
    assert.equal(await page.evaluate(()=>window.fileRequests.at(-1).path),'OUTCAR');
    assert.equal(await page.evaluate(()=>window.fileRequests.filter(r=>r.op==='search').at(-1).details),'true');
    await click('#file-preview-back');
    await click('[data-files=reset]');
    await click('[data-files=filters]');
    await search.fill('');
    await click(treeCompare);
    await click(entry('INCAR'));
    await click(entry('notes.md'));
    await click(runCompare);
    await visible('.diff-code .diff-row');
    const scope=await page.evaluate(()=>window.fileRequests.filter(r=>r.op==='preview').slice(-2));
    for(const item of scope) {
      assert.equal(item.session,'another-session');
      assert.equal(item.source,'workspace');
      assert.equal(item.root,undefined);
    }
    await click(back);
    await page.evaluate(()=>{window.dense=true;});
    await click(runCompare);
    await visible('.diff-sections');
    assert.equal(await page.locator('.diff-code .diff-row').count(),80);
    assert.equal(await page.locator('.diff-code i').count(),0);
    assert.equal(await page.locator('[data-stat=changed] b').innerText(),'~8000');
    await click('[data-diff=down]');
    assert.equal(await one('.diff-code .diff-row').getAttribute('data-row'),'80');
    await click('[data-diff=up]');
    assert.equal(await one('.diff-code .diff-row').getAttribute('data-row'),'0');
    await shot('dense');
    await click(back);
    await page.locator('#file-browser-source').selectOption('ssh:fixture');
    await visible(entry('INCAR'));
    assert.equal(await page.locator('.file-pick').isVisible(),false);
    await page.evaluate(()=>{window.dense=false;window.truncated=false;});
    await click(treeCompare);
    await click(entry('INCAR'));
    await click(entry('OUTCAR'));
    await click(runCompare);
    await visible('.diff-code .diff-row');
    for(const item of await page.evaluate(()=>window.fileRequests.filter(r=>r.op==='preview').slice(-2))) {
      assert.equal(item.source,'ssh:fixture');
      assert.equal(item.root,'/synthetic');
      assert.equal(item.session,undefined);
    }
    await click('[data-diff=quote]');
    await page.evaluate(()=>{window.filesSession='switched';});
    await click('[data-diff=confirm]');
    assert.deepEqual(await page.evaluate(()=>window.drafts),[draft]);
  }
  assert.equal(await page.evaluate(()=>window.fileRequests.some(r=>!['preview','search','directory','sources'].includes(r.op))),false);
  await page.close();
  console.log(prefix,'ok');
}
try {
  for (const theme of ['light','dark']) {
    await run(768,838,300,theme);
    await run(1440,960,1080,theme);
    await run(390,844,390,theme,true);
    await run(768,838,320,theme,false,true);
  }
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
