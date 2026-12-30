// Standalone Chrome smoke test. No server, queue, viewer or model is contacted.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync} from 'node:fs';
import {inspectorPage} from './inspector-fixture.mjs';
import {join} from 'node:path';

const {chromium}=createRequire(import.meta.url)('playwright');
const output=process.env.INSPECTOR_SCREENSHOTS;
const browser=await chromium.launch({channel:'chrome',headless:true});
if(output) mkdirSync(output,{recursive:true});
const errors=[];
let testPdf;
async function fixture(width,height,panel,theme,touch,split) {
  const page=await inspectorPage(browser,{width,height,panel,theme,touch,split,testPdf,errors});
  await page.evaluate(async ()=>{
    const $=selector=>document.querySelector(selector);
    const {drawPlanAttention}=await import('/assets/workspace/compute/plan-attention.mjs');
    const {renderGeneralPlan}=await import('/assets/workspace/compute/general-plan.mjs');
    const {mountMaps,captureMaps}=await import('/assets/workspace/compute/plan-map.mjs');
    const {createStepDetail}=await import('/assets/workspace/compute/step-detail.mjs');
    const {createFileBrowser}=await import('/assets/workspace/files/file-browser.mjs');
    const tasks=[
      ['clean','Cu(111) 洁净表面优化','completed'],
      ['slab','水分子与铜表面吸附构型优化','running','clean'],
      ['bridge','桥位吸附 · 结构弛豫','running','clean'],
      ['top','顶位吸附 · 结构弛豫','failed','clean'],
      ['fcc','三重空位吸附 · 检查中间几何与收敛','pending','slab'],
      ['neb','水分子解离路径 NEB','running','clean'],
      ['vibration','振动频率与自由能修正','pending','fcc'],
      ['report','对比不同吸附位置的能量差','pending','vibration'],
    ];
    const plan={id:'synthetic',revision:1,status:'running',title:'Cu(111) 表面吸附与水解离',runtime:{},nodes:[]};
    for(const [id,title,status,parent] of tasks) {
      plan.nodes.push({id,title,kind:id==='neb'?'job':'vasp',depends_on:parent?[parent]:[],
        effective:{incar:{NSW:100}},group_path:['Cu(111)',id==='neb'?'路径搜索':'吸附构型'],
        purpose:'比较表面吸附构型并记录结构优化过程。'});
      plan.runtime[id]={status,job:{backend:'slurm',scheduler_state:id==='bridge'?'pending':'running'},
        ...(id==='neb'?{generic_job_id:'job-03'}:{})};
    }
    const files=['relax','adsorption','neb','INCAR','KPOINTS','POSCAR','CONTCAR','energies.csv','Cu(111)-adsorption-bridge-optimisation-2026.xyz','energy_profile.png','analysis.py','report.pdf','README.md'];
    const rows=files.map((name,i)=>({name,kind:i<3?'directory':'file'}));
    const series=Array.from({length:43},(_,i)=>[i+1,-257.124354+Math.exp(-i/9)*(.93+Math.sin(i)*.015)]);
    const api=async path=>{
      const url=new URL(path,location.origin);
      const query=key=>url.searchParams.get(key);
      if(url.pathname.endsWith('/sources')) return {sources:[{id:'workspace',label:'对话工作区'},{id:'local',label:'本机'}]};
      if(url.pathname.endsWith('/directory')) {
        if(window.empty) return {entries:[]};
        if(window.delayRead) await new Promise(resolve=>{window.finishRead=resolve;});
        if(window.failRead) throw Error('目录不存在');
        return {root:'/Users/research/Projects/Cu111/water-adsorption',entries:query('path')?rows.slice(3,8):rows};
      }
      if(url.pathname.endsWith('/search')) return {files:rows.filter(row=>row.name.includes(query('q')))};
      if(url.pathname.endsWith('/preview') && query('path')==='POSCAR') {
        return {kind:'text',downloadable:true,text:'Synthetic slab\n1.0\n2.55 0 0\n0 2.55 0\n0 0 12.0\nCu\n2\nDirect\n0.000 0.000 0.350\n0.500 0.500 0.500'};
      }
      if(url.pathname.endsWith('/preview')) return {kind:'text',downloadable:true,text:query('path')==='INCAR'?'SYSTEM = Cu(111) surface + H2O adsorption\nENCUT = 500\nISMEAR = 0\nSIGMA = 0.05\nNSW = 100':'step,E0 (eV),Fmax (eV/Å)\n'+series.map(([i,e])=>[i,e.toFixed(6),(.5/i).toFixed(5)].join(',')).join('\n')};
      if(url.pathname.endsWith('/info')) return {files:{POSCAR:true},parameters:{INCAR:'ENCUT = 500\nNSW = 100',KPOINTS:'Mesh\n0\nGamma\n4 4 1'},points:series,ionic_step:43,
        monitor:{force_points:series.map(([i])=>[i,.5/i])},...(path.includes('/neb/')?{selected_job_id:'job-03',jobs:[{id:'job-03'}]}:{})};
      if(url.pathname.endsWith('/results')) {
        if(!query('key')) return {datasets:[{key:'neb',label:'NEB'}]};
        return {kind:'neb',energy_label:'TOTEN',force_target:.02,observed_at:'2026-12-28T18:27:00Z',
          snapshots:[0,1,2,3].map(step=>({step,force:.65/(step+1),peak_energy:.53,
            images:[0,.14,.39,.53,.41,.21,.16].map((energy,index)=>({index,energy:energy-209.34,relative_energy:energy,force:.55/(step+1),path:index+'/CONTCAR'}))}))};
      }
      throw Error('Unexpected request '+path);
    };
    const filesUI=createFileBrowser({api,session:()=>null,viewer:{},appendDraft:()=>{}});
    const details=createStepDetail({api,rememberCount:()=>{}});
    for(const el of document.querySelectorAll('[data-dock-tab]')) el.hidden=!['calculation','file'].includes(el.dataset.dockTab);
    const show=key=>{
      for(const id of ['calculation','file']) {
        $('#inspector-panel-'+id).hidden=key!==id;
        $('#inspector-tab-'+id).setAttribute('aria-selected',String(key===id));
      }
      $('#inspector-launcher').hidden=true;
      if(key==='file') filesUI.activate();
    };
    $('#inspector-tab-file').onclick=()=>show('file');
    $('#inspector-tab-calculation').onclick=()=>show('calculation');
    $('#workspace-target').hidden=false;
    show('calculation');
    const cards=$('#calculation-cards');
    cards.hidden=false;cards.classList.add('has-plan-surface');
    cards.innerHTML=renderGeneralPlan(plan);
    cards.onclick=event=>{
      const id=event.target.closest('[data-general-step]')?.dataset.generalStep;
      if(id) details.openGeneral(plan,plan.nodes.find(node=>node.id===id),'/api/sessions/test');
    };
    $('#plan-status').hidden=true;
    const attention={items:[{kind:'science',title:'水分子解离路径 NEB',science:{status:'needs_review'},job_id:'job-03',host:'synthetic'}]};
    drawPlanAttention(cards,attention);
    mountMaps(cards);
    window.redraw=(status='running')=>{
      const snapshot=captureMaps(cards,{dispose:true});
      cards.innerHTML=renderGeneralPlan({...plan,status});
      drawPlanAttention(cards,attention);
      mountMaps(cards,snapshot);
    };
    await document.fonts.ready;
  });
  return page;
}

async function scenario(width,height,panel,theme,touch=false,split=false) {
  const page=await fixture(width,height,panel,theme,touch,split);
  if(split) assert.ok((await page.locator('#inspector').boundingBox()).width>=300);
  const testCase=[width,panel,theme].join('-')+(split?'-split':'');
  const click=selector=>page.locator(selector).first().click();
  const press=(selector,key)=>page.locator(selector).first().press(key);
  const visible=selector=>page.locator(selector).first().waitFor();
  async function capture(name) {
    await page.mouse.move(1,1);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    if(output) await page.locator('#inspector').screenshot({path:join(output,testCase+'-'+name+'.png'),animations:'disabled'});
    const overflows=await page.evaluate(()=>{
      const selectors=['.map-tools','.map-foot','.plan-view-switch','.conv-metrics','.conv-metrics dd','.conv-toolbar','.step-kicker','.result-controls',
        '.file-browser-toolbar','.file-preview-header','.file-browser-layout','.file-preview-controls','#step-screen','.file-tree-pane'];
      const items=[...document.querySelectorAll(selectors.join(','))].filter(el=>el.getClientRects().length);
      const issues=items.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>[el.className||el.id,el.scrollWidth,el.clientWidth]);
      for (const el of document.querySelectorAll('.conv-metrics dd')) {
        if (!el.getClientRects().length) continue;
        const text=document.createRange();
        text.selectNodeContents(el);
        if (text.getBoundingClientRect().right>el.parentElement.getBoundingClientRect().right+1) issues.push(el.textContent);
      }
      return issues;
    });
    assert.deepEqual(overflows,[],testCase+' '+name+' '+JSON.stringify(overflows));
    if(errors.length) throw Error(errors.join('\n'));
  }
  const board='.plan-kanban', first='.kanban-card[data-general-step="slab"]';
  await capture('board');
  assert.equal(await page.locator(board).evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await press('[data-plan-view="kanban"]','ArrowRight');
  await capture('canvas');
  await click('.map-window [data-branch="clean"]');
  assert.equal(await page.locator('[data-branch="clean"]').getAttribute('aria-expanded'),'false');
  await click('.map-window [data-branch="clean"]');
  await click('[data-zoom="-1"]');
  await click('[data-command="fit"]');
  await click('[data-plan-view="attention"]');
  await visible('[data-attention-item]');
  await click('[data-plan-view="kanban"]');
  await click('[data-command="options"]');
  await click('[data-board-rows]');
  assert.equal(await page.locator(board).getAttribute('data-rows'),'one');
  await click('[data-board-rows]');
  await page.keyboard.press('Escape');
  await press(first,'End');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.generalStep),'neb');
  const scrolls=await page.evaluate(()=>{
    const list=()=>document.querySelector('[data-column="active"] ul');
    list().scrollTop=list().scrollHeight;
    const prior=list().scrollTop;
    window.redraw();
    return [prior,list().scrollTop];
  });
  assert.equal(scrolls[0],scrolls[1],'independent lane scroll was retained');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.generalStep),'neb');
  await click(first);
  await visible('.conv-modes [data-mode="energy"]');
  await capture('step');
  if(panel===300) {
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('en');});
    await capture('step-en');
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('zh-CN');});
  }
  const checkPlot=async selector=>{
    const colors=await page.evaluate(async ({selector,theme})=>{
      const read=()=>[getComputedStyle(document.querySelector(selector)).stroke,
        getComputedStyle(document.documentElement).getPropertyValue('--accent')];
      const before=read();
      window.chemistryTheme.apply({mode:theme,palette:'rose'});
      await new Promise(resolve=>requestAnimationFrame(resolve));
      const after=read();
      window.chemistryTheme.apply({mode:theme,palette:theme==='dark'?'jade':'iris'});
      return [before,after];
    },{selector,theme});
    assert.notEqual(colors[0][1],colors[1][1],'palette changed');
    assert.notEqual(colors[0][0],'none');
    assert.equal(colors[0][0],colors[1][0],'plot stroke did not change');
  };
  await checkPlot('.conv-plot svg path[stroke-width="1.65"]');
  await press('[data-mode="energy"]','End');
  await visible('[data-mode="force"][aria-pressed=true]');
  await click('[data-action="recent"]');
  await click('[data-action="reset"]');
  await press('#step-tab-overview','ArrowRight');
  await visible('#step-pane-execution');
  await capture('execution');
  await click('#step-back');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.generalStep),'slab');
  await click('.kanban-card[data-general-step="neb"]');
  await visible('[data-neb-mode="profile"]');
  await capture('neb');
  await checkPlot('.result-chart .result-line');
  await press('[data-neb-mode="profile"]','End');
  await visible('[data-neb-mode="energy-history"][aria-pressed=true]');
  await page.locator('[data-path-step]').selectOption('1');
  assert.equal(await page.locator('[data-follow]').isChecked(),false);
  await press('.result-images button','End');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.image),'6');
  await click('#step-back');
  await page.evaluate(()=>window.redraw('draft'));
  await capture('draft');
  if(panel===300) {
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('en');});
    await capture('english');
    await page.evaluate(async()=>{(await import('/assets/components/i18n.mjs')).setLanguage('zh-CN');});
  }
  await click('#inspector-tab-file');
  await visible('[data-entry="INCAR"]');
  await capture('files');
  if(panel===300) {
    await click('[data-entry="POSCAR"]');
    await visible('#file-preview-actions [data-file-structure]');
    await capture('structure-preview');
    await click('#file-preview-back');
  }
  await press('[data-entry="relax"]','ArrowRight');
  await visible('[data-entry="relax/INCAR"]');
  await press('[data-entry="relax"]','ArrowLeft');
  await page.locator('#file-browser-filter').fill('INCAR');
  await visible('#file-browser-results [data-entry="INCAR"]');
  await press('#file-browser-filter','ArrowDown');
  await press('#file-browser-filter','Enter');
  await visible('[data-wrap-lines]');
  await click('[data-wrap-lines]');
  await visible('.file-lines-wrapped code');
  assert.equal(await page.locator('.file-lines-wrapped').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await capture('wrapped');
  if(panel<=524) await page.keyboard.press('Escape');
  await press('#file-browser-filter','Escape');
  await click('[data-entry="energies.csv"]');
  await click('.file-preview-controls button:nth-child(2)');
  await visible('.file-preview-table');
  assert.equal(await page.locator('.file-preview-table tr').count(),44);
  assert.equal(await page.locator('[data-wrap-lines]').isVisible(),false);
  await capture('csv');
  await click('.file-preview-controls button:nth-child(3)');
  await visible('.material-curve svg');
  await page.locator('.material-curve select').last().selectOption('2');
  await capture('curve');
  if(split) {
    await page.locator('.material-curve svg').scrollIntoViewIfNeeded();
    await capture('chart-scroll');
  }
  await checkPlot('.material-curve .result-line');
  if(panel<=524) await click('#file-preview-back');
  if(panel===300 || split) {
    await click('[data-entry="report.pdf"]');
    await visible('.file-pdf-page canvas');
    await page.waitForFunction(()=>parseFloat(document.querySelector('.file-pdf-page canvas')?.style.width)>0);
    await click('.file-pdf button[aria-label="下一页"]');
    assert.equal(await page.locator('.file-pdf input').inputValue(),'2');
    await click('.file-pdf button[aria-label="放大"]');
    assert.equal(await page.locator('.file-pdf button[aria-label="还原缩放"]').textContent(),'125%');
    await click('.file-pdf button[aria-label="还原缩放"]');
    assert.equal(await page.locator('.file-pdf button[aria-label="还原缩放"]').textContent(),'100%');
    await capture('pdf');
    await click('#file-preview-back');
  }
  if(panel===300) {
    await page.evaluate(()=>{window.delayRead=true;});
    await click('#file-browser-refresh');
    await visible('#file-browser-tree[aria-busy=true] .file-browser-message');
    await page.evaluate(()=>{window.delayRead=false;window.failRead=true;window.finishRead();});
    await visible('#file-browser-tree [role=alert]');
    await capture('retry');
    await page.evaluate(()=>{window.failRead=false;window.empty=true;});
    await click('#file-browser-tree .file-tree-more');
    await visible('#file-browser-tree [role=status]');
  }
  await page.close();
  console.log(testCase,'ok');
}
try {
  const pdfSource=await browser.newPage();
  await pdfSource.setContent('<style>body{font:32px system-ui}h1{font-size:44px}</style><h1>Simulation notes</h1><p>Test data</p><h1 style="break-before:page">Surface comparison</h1><p>Synthetic test report</p>');
  testPdf=await pdfSource.pdf({format:'A4'});
  await pdfSource.close();
  for(const [width,height,panel,split] of [[390,844,390,true],[768,838,300],[1440,972,580],[390,844,390],[768,840,320]]) {
    for(const theme of ['light','dark']) await scenario(width,height,panel,theme,width===390,split);
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
