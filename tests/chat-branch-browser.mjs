import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {site,chromium,server,rpc,serve,errors,unexpected,writes,
  holdResponse,loseBranchResponse,closeFixture} from './chat-browser-fixture.mjs';

const output=process.env.BRANCH_SCREENSHOTS;
let browser;
try {
  const {source}=await server;
  assert.ok(source);
  browser=await chromium.launch({channel:'chrome',headless:true});
  if (output) mkdirSync(output,{recursive:true});
  const context=await browser.newContext({hasTouch:true,locale:'zh-CN',serviceWorkers:'block',
    viewport:{width:1440,height:900}});
  context.setDefaultTimeout(8000);
  await context.route('**/*',serve);
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(String(error)));
  const el=q=>page.locator(q);
  const visible=q=>el(q).first().waitFor({state:'visible'});
  const click=q=>el(q).first().click();
  const shot=async name=>{
    if (output) await page.screenshot({path:join(output,name+'.png'),animations:'disabled'});
    const bad=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
      '#chat-branch,#chat-branch form,.branch-form-body,.branch-links,.branch-family,.branch-turns,#chat-branch footer')]
      .filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1).map(node=>node.id||node.className));
    assert.deepEqual(bad,[],name);
  };
  const dialog='#chat-branch', title='#branch-name', submit='#chat-branch [type=submit]';
  const at=i=>'[data-answer-index="'+i+'"] [data-answer-more]';
  async function branchAt(i, icon=false) {
    await click(at(i));
    const action=el('.answer-menu').getByRole('menuitem',{name:/从这里分支|Branch from here/});
    await (icon?action.locator('.icon').first():action).click();
  }
  const lang=language=>page.evaluate(async value=>(await import('/assets/components/i18n.mjs')).setLanguage(value),language);
  const first=()=>page.evaluate(()=>localStorage.getItem('chemistry.session'));
  const draft='原对话草稿，保留该行';
  try {
    await page.goto(site+'/?session='+source);
    await visible(at(1));
    assert.equal(await el('[data-answer-more]:visible').count(),3);
    await el('#message-input').fill(draft);
    const previewResponse=holdResponse('/sessions/'+source+'/branches/preview');
    await branchAt(0);
    await previewResponse.ready;
    await page.keyboard.press('Escape');
    previewResponse.release();
    await branchAt(1,true);
    await visible(title);
    const preview=writes.at(-1);
    assert.equal(preview.path,'/sessions/'+source+'/branches/preview');
    assert.equal(preview.body.through,6);
    assert.equal(await el('.branch-turns details').count(),2);
    assert.doesNotMatch(await el(dialog).textContent(),/HIDDEN_|后续提问/);
    assert.equal(await el('.branch-turns strong').innerText(),'0.046 eV/Å');
    await click('.branch-answer-heading button');
    assert.match(await el('.branch-raw:visible').innerText(),/\*\*0\.046 eV\/Å\*\*/);
    await click('.branch-answer-heading button');
    assert.equal(await el('#branch-name').inputValue(),'分支 · Cu(100) · 势函数验证');
    await shot('preview');
    await page.keyboard.press('Escape');
    assert.equal(await el('#message-input').inputValue(),draft);
    assert.equal((await rpc('/sessions')).json.length,1);
    for (const language of ['zh-CN','en']) {
      await lang(language);
      await page.emulateMedia({colorScheme:language==='en'?'dark':'light'});
      await branchAt(1);
      await visible(title);
      for (const width of [1440,768,390]) {
        await page.setViewportSize({width,height:width===390?844:900});
        await shot(`preview-${language}-${width}`);
      }
      await click('#chat-branch header [data-branch-close]');
    }
    await lang('zh-CN');
    await branchAt(1);
    await visible(title);
    const branchTitle='改用独立验证集';
    await el(title).fill(branchTitle);
    await rpc('_changed');
    await click(submit);
    await visible('[data-branch-review]');
    assert.equal(await el(title).inputValue(),branchTitle);
    assert.ok(await el(submit).isDisabled());
    await shot('stale');
    await click('[data-branch-review]');
    await visible(title);
    assert.equal(await el(title).inputValue(),branchTitle);
    loseBranchResponse();
    await click(submit);
    await visible('#chat-branch form [role=alert]:not([hidden])');
    assert.equal(await el(title).inputValue(),branchTitle);
    assert.match(await el('#chat-branch form [role=alert]').textContent(),/Lost response/);
    await click(submit);
    await visible('.branch-links [data-branch-go]');
    const saves=writes.filter(({path})=>path.endsWith('/branches'));
    assert.deepEqual(saves.at(-1).body,saves.at(-2).body);
    assert.equal((await rpc('/sessions')).json.length,2);
    assert.deepEqual((await rpc('_calls')).json,[]);
    assert.equal(await el('#conversation-title').textContent(),branchTitle);
    assert.equal(await el('#message-input').inputValue(),'');
    assert.equal(await el('[data-answer-more]:visible').count(),2);
    assert.doesNotMatch(await el('#conversation').textContent(),/HIDDEN_|后续提问/);
    const branch=await first();
    assert.notEqual(branch,source);
    await shot('new-branch-390');
    await page.setViewportSize({width:1440,height:900});
    await shot('new-branch');
    await click('.branch-links [data-branch-go]');
    await visible('[data-turn-index="1"] .located-message');
    assert.equal(await first(),source);
    assert.equal(await el('#message-input').inputValue(),draft);
    await visible('.branch-links [data-branch-family]');
    await branchAt(0);
    await visible(title);
    await el(title).fill('另一种划分');
    await click(submit);
    await visible('.branch-links [data-branch-family]');
    assert.equal((await rpc('/sessions')).json.length,3);
    await click('.branch-links [data-branch-family]');
    await visible('.branch-family');
    await shot('family');
    await click(`.branch-family [data-branch-go="${branch}"]`);
    await visible(at(1));
    assert.equal(await first(),branch);
    assert.deepEqual((await rpc('_calls')).json,[]);
    await el('#message-input').fill('继续分析覆盖度');
    await click('#send-button');
    await page.waitForFunction(()=>document.getElementById('conversation').textContent.includes('对不同覆盖度的影响'));
    await visible(at(2));
    const calls=(await rpc('_calls')).json;
    assert.equal(calls.length,1);
    assert.equal(calls[0].length,5);
    assert.equal(calls[0].at(-1),'继续分析覆盖度');
    assert.match(calls[0].at(-2),/0\.046 eV\/Å/);
    assert.doesNotMatch(calls[0].join(''),/HIDDEN_|后续提问/);
    await shot('continued');
    const confirmed=holdResponse('/sessions/'+branch+'/branches');
    await branchAt(2);
    await visible(title);
    await el(title).fill('创建后留在这里');
    await click(submit);
    await confirmed.ready;
    await page.keyboard.press('Escape');
    confirmed.release();
    await visible('[data-turn-index="2"] .branch-links [data-branch-family]');
    assert.equal(await first(),branch);
    assert.equal((await rpc('/sessions')).json.length,4);
    assert.equal((await rpc('_calls')).json.length,1);
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
    console.log('Chat branch Chrome integration passed with real API and a synthetic provider.');
  } catch (error) {
    console.error({errors,unexpected,requests:writes.map(item=>item.path),url:page.url()});
    if (output) await page.screenshot({path:join(output,'diagnostic.png')});
    throw error;
  }
} finally {
  await closeFixture(browser);
}
