// Real Chrome + temporary SQLite + actual FastAPI application, no external network.
import assert from "node:assert/strict";
import {mkdirSync,readFileSync} from "node:fs";
import {join} from "node:path";
import {site,chromium,server,rpc,serve,errors,unexpected,writes,closeFixture,holdResponse} from "./chat-browser-fixture.mjs";

const output=process.env.TOOLS_SCREENSHOTS;
if (output) mkdirSync(output,{recursive:true});
let browser,page;
const el=selector=>page.locator(selector);
const click=selector=>el(selector).first().click();
const visible=selector=>el(selector).first().waitFor({state:"visible"});
async function markAnswer(index) {
  await click(`[data-answer-index="${index}"] [data-answer-more]`);
  await el(".answer-menu").getByRole("menuitem",{name:"保存摘录"}).click();
}
async function highlights() {
  if (!await el("#sidebar-content").isVisible()) await click("#sidebar-toggle");
  if (!await el("#marks-entry").isVisible()) await click("#extra-workspaces summary");
  await click("#marks-entry");
}
const draft="#message-input", dialog="#chat-tools-dialog", save=dialog+" button[type=submit]";
const tab=name=>'[data-tool-tab="'+name+'"]';
const close=async()=>{await page.keyboard.press("Escape");await el(dialog).waitFor({state:"hidden"});};
const search=async query=>{
  await el("#library-find").fill(query);
  await visible(".tool-result[data-session-hit]");
};
const screenshot=async name=>{
  const bad=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
    "#chat-tools-dialog,#chat-tools-dialog header,#chat-tools-dialog footer,.tool-panel,.tool-results,.tool-scroll,.tool-filters,.tool-editor,.composer-toolbar,.sidebar-header,.sidebar-footer")]
    .filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1).map(node=>[node.id||node.className,node.scrollWidth,node.clientWidth]));
  assert.deepEqual(bad,[],name);
  if (output) await page.screenshot({path:join(output,name+".png"),animations:"disabled"});
};
const download=async format=>{
  const file=page.waitForEvent("download");
  await click("[data-format="+format+"]");
  const item=await file;
  assert.ok(item.suggestedFilename().endsWith("."+format));
  const content=readFileSync(await item.path(),"utf8");
  assert.doesNotMatch(content,/HIDDEN_|user_provided_reference/);
  return content;
};

async function workspace(width,locale,source,colorScheme) {
  const context=await browser.newContext({locale,colorScheme,hasTouch:width<800,serviceWorkers:"block",
    viewport:{width,height:width===320?610:width<600?844:900}});
  context.setDefaultTimeout(6000);
  await context.route("**/*",serve);
  await context.addInitScript(value=>{
    localStorage.setItem("chemistry.language",value);
    localStorage.setItem("chemistry.appearance",JSON.stringify({palette:"jade",mode:"auto"}));
  },locale);
  page=await context.newPage();
  page.on("pageerror",error=>errors.push(String(error)));
  await page.goto(site+"/?session="+source);
  await visible("[data-answer-index='1'] [data-answer-more]");
  return context;
}

try {
  const {source}=await server;
  const other=(await rpc("_second")).json;
  browser=await chromium.launch({channel:"chrome",headless:true});
  const desktop=await workspace(1440,"zh-CN",source,"light");
  const original="保留我已有的草稿";
  await el(draft).fill(original);
  await page.keyboard.press("Control+/");
  await visible("#keyboard-help[open]");
  const commands = await el("#keyboard-list dt").allTextContents();
  for (const label of ["研究摘录","导出对话","常用提示词","键盘快捷键"]) {
    assert.equal(commands.filter(name => name === label).length, 1);
  }
  await page.keyboard.press("Escape");
  await el("#keyboard-help").waitFor({state:"hidden"});
  for (const [keys, target] of [["Control+Shift+B","marks"],["Control+Shift+E","export"]]) {
    await page.keyboard.press(keys);
    await visible(tab(target)+'[aria-pressed="true"]');
    await close();
  }
  assert.equal(await el(draft).inputValue(),original);
  await page.keyboard.press("Control+Shift+P");
  await visible("[data-command]");
  await screenshot("commands-1440");
  await search("0.046");
  assert.equal(await el(".tool-result[data-session-hit]").count(),4);
  await el("#library-scope").selectOption("assistant");
  await visible(".hit-snippet mark");
  await screenshot("search-1440");
  const receipt=holdResponse('/sessions/'+other+'/chat-requests','GET');
  await click('[data-session-hit="'+other+'"][data-through="6"]');
  await visible('[data-turn-index="1"] .located-message');
  await receipt.ready;
  const originalHit=await el('.located-message').elementHandle();
  receipt.release();
  await page.waitForFunction(previous=>!previous.isConnected,originalHit);
  await visible('[data-turn-index="1"] .located-message');
  assert.match(await el('.located-message').textContent(),/0\.046/);
  assert.equal(new URL(page.url()).searchParams.get("session"),other);
  assert.equal(await el(draft).inputValue(),"");
  await page.keyboard.press("Control+f");
  assert.equal(await el("#library-region").inputValue(),"current");
  await search("力误差");
  assert.equal(await el('[data-session-hit="'+source+'"]').count(),0);
  await el("#library-region").selectOption("");
  await click('[data-session-hit="'+source+'"][data-through="5"]');
  await visible('[data-turn-index="1"] .user-bubble.located-message');
  assert.equal(await el(draft).inputValue(),original);
  await click("[data-chat-quote='0']");
  assert.match(await el(draft).inputValue(),/^保留我已有的草稿\n\n> 按构型分组/);
  await el(draft).fill(original);
  await click("#composer-add");
  await click("#prompt-upload");
  await visible("[data-use-prompt]");
  await screenshot("prompts-1440");
  await click("[data-from-draft]");
  assert.equal(await el('textarea[name="body"]').inputValue(),original);
  await click("[data-cancel]");
  await click("[data-new]");
  const body="请核对 {{体系}} 的 {{数据}}，再复核 {{体系}} 的单位。";
  await el(dialog+" input[name=title]").fill("核对力误差");
  await el(dialog+" input[name=tag]").fill("验证集");
  await el("textarea[name=body]").fill(body);
  await el(dialog+" [name=pinned]").check();
  await screenshot("new-prompt-1440");
  await click(save);
  await visible("[data-edit]");
  assert.equal(await el("[data-use-prompt]").count(),5);
  await close();
  await el(draft).fill(original+"\n//力误");
  await el(draft).press("Tab");
  await click("[data-use-prompt]");
  assert.equal(await el(".tool-editor input").count(),2);
  await el("input[name=field0]").fill("Cu(100)");
  await el("input[name=field1]").fill("0.046 eV/Å");
  await screenshot("prompt-fill-1440");
  await click(save);
  assert.equal(await el(draft).inputValue(),original+"\n请核对 Cu(100) 的 0.046 eV/Å，再复核 Cu(100) 的单位。");
  await markAnswer(1);
  const note="与低覆盖度验证集分开比较。";
  await el("textarea[name=note]").fill(note);
  await el(dialog+" input[name=tag]").fill("力误差");
  await screenshot("note-1440");
  await click(save);
  await visible('[data-answer-index="1"][data-marked]');
  await markAnswer(0);
  await click(save);
  await visible('[data-answer-index="0"][data-marked]');
  await highlights();
  await visible("[data-open-mark]");
  assert.equal(await el("[data-open-mark]").count(),2);
  await el("#mark-search").fill("低覆盖度");
  assert.equal(await el("[data-open-mark]").count(),1);
  await click("[data-open-mark]");
  assert.equal(await el("textarea[name=note]").inputValue(),note);
  await el("textarea[name=note]").fill("未保存的批注");
  page.once("dialog",prompt=>prompt.dismiss());
  await click(tab("export"));
  assert.equal(await el("textarea[name=note]").inputValue(),"未保存的批注");
  page.once("dialog",prompt=>prompt.accept());
  await click("[data-back]");
  await el("#mark-search").fill("");
  await click("[data-all]");
  await screenshot("marks-1440");
  for (const format of ["md","html"]) {
    const content=await download(format);
    assert.ok(content.includes(note));
    assert.ok(content.includes("0.046 eV/Å"));
    assert.ok(content.includes("按构型分组"));
  }
  await click(tab("export"));
  await screenshot("export-1440");
  const everything=await download("md");
  assert.ok(everything.includes("验证集的力误差是多少？"));
  await click("#include-questions");
  await click("[data-none]");
  assert.equal(await el("[data-format=html]").isDisabled(),true);
  await el(".export-turn input").nth(1).check();
  const part=await download("html");
  assert.ok(!part.includes("验证集的力误差是多少？") && !part.includes("按构型分组"));
  assert.ok(part.includes("0.046 eV/Å"));
  await close();
  await page.reload();
  await visible('[data-answer-index="1"][data-marked]');
  await screenshot("conversation-1440");
  await desktop.close();

  for (const [width,locale,mode] of [[768,"en","dark"],[390,"zh-CN","dark"],[320,"en","light"]]) {
    const context=await workspace(width,locale,source,mode);
    await visible('[data-answer-index="1"][data-marked]');
    await screenshot("conversation-"+width);
    if (width<500) {
      assert.equal(await el("#prompt-upload").isVisible(),false);
      await click("#composer-add");
      await click("#prompt-upload");
    } else await page.keyboard.press("Control+Shift+/");
    await visible("[data-edit]");
    await screenshot("prompts-"+width);
    await click("[data-use-prompt]");
    await screenshot("fields-"+width);
    await click(tab("search"));
    await search("划分");
    await screenshot("search-"+width);
    if (locale==="en") assert.equal(await el(tab("search")).getAttribute("aria-label"),"Search chats");
    await el("#library-find").press("ArrowDown");
    await el("#library-find").press("Enter");
    await visible(".located-message");
    await highlights();
    await click("[data-all]");
    await screenshot("marks-"+width);
    await click("[data-open-mark]");
    await visible("textarea[name=note]");
    await screenshot("note-"+width);
    await click(tab("export"));
    await screenshot("export-"+width);
    await close();
    await context.close();
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  assert.deepEqual((await rpc("_calls")).json,[]);
  assert.ok(writes.every(row=>row.path.startsWith("/api/chat-tools/")));
  console.log("Chat tools verified in Chrome, 4 sizes, both languages, real SQLite, no model calls.");
} catch(error) {
  console.error({errors,unexpected,writes:writes.map(row=>row.path),url:page?.url()});
  if (output && page && !page.isClosed()) await page.screenshot({path:join(output,"diagnostic.png")});
  throw error;
} finally {
  await closeFixture(browser);
}
