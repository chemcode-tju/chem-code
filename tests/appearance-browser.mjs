// Optional Chrome regression. All requests resolve to local assets or isolated fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const { chromium } = createRequire(import.meta.url)("playwright");
const origin = "https://chem-appearance.test";
const web = new URL("../frontend/", import.meta.url);
const types = { html:"text/html", css:"text/css", js:"text/javascript", mjs:"text/javascript",
  svg:"image/svg+xml", woff2:"font/woff2", json:"application/json" };
const agent = { id:"local-builtin", instance_id:"local-builtin", name:"Chem Agent", backend:"builtin",
  host_id:"local", enabled:true, model:"test" };
const hosts = [{id:"local", name:"Local", transport:"local", enabled:true}];
const live = {id:"nd2",checked:1749801190,running:7,pending:3,other:0,accounting:true,stale:false};
const stale = {...live,id:"nd3",stale:true,running:1425,error:"查询超时"};
const assistant = {installed:true,running:true,paused:false,wake_enabled:true,interval:60,hosts:[live,stale]};
const failed = [];
async function serve(route) {
  const request = route.request();
  const url = new URL(request.url()), path = url.pathname;
  if (url.origin !== origin || request.method() !== "GET") return route.abort();
  if (path.startsWith("/assets/") || path === "/" || path === "/settings") {
    const file = path.startsWith("/assets/") ? path.slice(8) : path === "/settings" ? "settings.html" : "index.html";
    if (!/^[\w/.-]+$/.test(file) || file.includes("..") || file.toLowerCase().split("/").includes("archive")) return route.abort();
    const asset = new URL(file, web);
    if (!asset.href.startsWith(web.href)) return route.abort();
    return route.fulfill({body:readFileSync(asset), contentType:types[file.split(".").at(-1)]});
  }
  const respond = json => route.fulfill({json});
  if (path === "/auth/status") return respond({enabled:false});
  if (path === "/health") return respond({model_configured:true, model:agent.model, agent_backend:"builtin",chat_tools:true});
  if (path === "/api/hosting") return respond({hosts, agents:[agent]});
  if (path === "/api/projects" || path === "/sessions") return respond([]);
  if (path === "/api/chat/activity") return respond({version:1, running:[]});
  if (path.endsWith("/models")) return respond({models:[{id:agent.model}], configured:true});
  if (path === "/api/agents/presets") return respond({items:[]});
  if (path === "/api/agents/settings") return respond({settings:{},backends:[]});
  if (path === "/api/hosting/monitors") return respond({monitors:[],assistant});
  if (path === "/api/environments") return respond({environments:[],monitor_running:true,platform_host:"workspace.test",ssh_choices:[]});
  if (path === "/api/knowledge/plugins") return respond({packages:[]});
  if (path.startsWith("/api/agents/")) return respond(agent);
  return respond({items:[], hosts, workflows:[], projects:[], jobs:[], batches:[], entries:[]});
}

const browser = await chromium.launch({channel:"chrome", headless:true});
const key = "chemistry.appearance";
const draft = "检验草稿 · E = −1.0204 eV\nline 2";
async function workspace(width, native, touch, language) {
  const context = await browser.newContext({viewport:{width,height:844}, hasTouch:touch, colorScheme:"light"});
  await context.route("**/*", serve);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => failed.push(String(error)));
  await page.addInitScript(({native,key,language}) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({mode:"system",fontSize:18}));
    localStorage.setItem("chemistry.language", language);
    if (native && window === window.top) {
      window.bridgeCalls = [];
      window.webkit = {messageHandlers:{chemDesktop:{postMessage:msg=>window.bridgeCalls.push(msg)}}};
      new MutationObserver(() => {
        if (document.documentElement) Object.assign(document.documentElement.dataset,
          {appkit:"1",desktop:"macos",nativeToolbar:"1",navigationItems:"1",summaryTitle:"1"});
      }).observe(document,{childList:true});
    }
  }, {native,key,language});
  await page.goto(origin);
  await page.locator("#message-input:enabled").fill(draft);
  return page;
}
function center(box) {
  assert.ok(box);
  return [box.x+box.width/2,box.y+box.height/2];
}

async function sidebar(page, {width,native,touch}) {
  const toggle = page.locator("#sidebar-toggle");
  const docked = width >= 1024;
  const expanded = () => toggle.getAttribute("aria-expanded");
  const midpoint = async selector => center(await page.locator(selector).boundingBox());
  const first = native ? null : await midpoint("#sidebar-toggle");
  const dispatch = async () => {
    if (native) await page.evaluate(()=>window.__chemDesktopCommand("sidebar-toggle"));
    else if (touch) await page.touchscreen.tap(...first);
    else await page.mouse.click(...first);
  };
  async function checkNavigation(open) {
    assert.equal(await expanded(), String(open));
    assert.equal(await page.locator("#sidebar-content").isVisible(), open);
    assert.equal(await page.locator("#research-entry").isVisible(), open);
    assert.equal(await toggle.getAttribute("title"), await toggle.getAttribute("aria-label"));
    assert.equal(await toggle.locator("use").getAttribute("href"),"/assets/design/ui-icons.svg#i-panel-left-"+(open?"close":"open"));
    if (native) {
      assert.equal(await toggle.isVisible(),false);
      const actions = await page.evaluate(() => window.bridgeCalls.filter(value=>value.action==="toolbar").at(-1).actions);
      assert.deepEqual(actions.map(({id})=>id), ["sidebar-toggle","navigate-back","navigate-forward",
        ...(open ? [] : ["quick-new-chat"]),"tools-toggle"]);
    } else {
      assert.deepEqual(await midpoint("#sidebar-toggle"),first);
      if (!touch) {
        const [x,y] = first;
        assert.deepEqual(await midpoint("#navigate-back"),[x+36,y]);
        assert.deepEqual(await midpoint("#navigate-forward"),[x+72,y]);
      }
    }
    if (!open) return;
    const options = await midpoint("#session-options");
    const search = await midpoint("#chat-search");
    assert.deepEqual(search,[options[0]+(touch?46:36),options[1]]);
    if (!native && !touch) assert.equal(search[1],first[1]);
    const start = await midpoint("#new-chat .icon");
    assert.ok(start[1] > search[1]);
    assert.equal(start[0],(await midpoint("#research-entry .icon"))[0]);
  }

  await checkNavigation(docked);
  if (docked) {
    const grip = page.locator("#sidebar-grip");
    await grip.press("Shift+ArrowRight");
    assert.equal(await grip.getAttribute("aria-valuenow"),"288");
  }
  for (let i=0; i<6; i++) {
    await dispatch();
    await checkNavigation((i%2===0) !== docked);
  }
  if (native) await page.evaluate(()=>window.__chemDesktopCommand("toggle-sidebar"));
  else await toggle.press("Enter");
  assert.equal(await expanded(),String(!docked));
  if (!docked) {
    assert.equal(await page.evaluate(()=>document.activeElement.id),"new-chat");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(()=>document.activeElement.id),native?"message-input":"sidebar-toggle");
    assert.equal(await expanded(),"false");
    await dispatch();
  } else {
    if (native) await page.evaluate(()=>window.__chemDesktopCommand("toggle-sidebar"));
    else await page.keyboard.press("Control+b");
    assert.equal(await expanded(),"true");
    await dispatch();
    await page.reload();
    await page.locator("#message-input:enabled").waitFor();
    await checkNavigation(false);
    await dispatch();
    assert.equal(await page.locator("#sidebar-grip").getAttribute("aria-valuenow"),"288");
    await page.locator("#message-input").fill(draft);
  }
  assert.equal(await page.locator("#message-input").inputValue(),draft);
}

async function settingsTabs(sheet) {
  const panel = sheet.locator("[data-panel]:visible");
  async function checkWidth(name) {
    const widths = await panel.evaluate(node => {
      const main = node.closest("main");
      return [main.scrollWidth-main.clientWidth,node.scrollWidth-node.clientWidth];
    });
    assert.ok(widths.every(value=>value<=1), name + " overflow " + widths.join(","));
  }
  const background = selector => sheet.locator(selector).evaluate(el=>getComputedStyle(el).backgroundColor);
  await sheet.locator("#tab-appearance").press("ArrowRight");
  await sheet.locator("#tab-agent[aria-selected=true]").waitFor();
  await sheet.locator(".task-preset-empty").waitFor();
  assert.equal(await background(".task-preset-card"),"rgba(0, 0, 0, 0)");
  await checkWidth("agent");
  await sheet.locator("[data-add-preset]").click();
  await sheet.locator("#preset-name").waitFor();
  assert.equal(await sheet.locator(".task-preset-empty").isVisible(),false);
  await checkWidth("preset form");
  await sheet.locator("[data-cancel-preset]").click();
  await sheet.locator(".task-preset-empty").waitFor();
  await sheet.locator("#tab-knowledge").click();
  await sheet.locator("#skills-empty").waitFor();
  await checkWidth("knowledge");
  await sheet.locator("#tab-automation").click();
  await sheet.locator("#compute-steps .overview-item").first().waitFor();
  assert.equal(await sheet.locator("#runtime-host").textContent(),"workspace.test");
  const wake=sheet.locator("#runtime-wake");
  assert.equal(await wake.textContent(),"nd2");
  await sheet.locator(".runtime-summary summary").click();
  const queues=await sheet.locator("#runtime-hosts").innerText();
  assert.match(queues,/nd2/);
  assert.match(queues,/nd3/);
  assert.doesNotMatch(queues,/1425/);
  await checkWidth("overview");
  try {
    assistant.hosts[1]={...live,id:"nd3"};
    await sheet.locator("#runtime-refresh").click();
    await wake.filter({hasText:"nd2 · nd3"}).waitFor();
    assistant.running=false;
    await sheet.locator("#runtime-refresh").click();
    await sheet.locator("#runtime-polling").filter({hasText:/助手离线|Helper offline/}).waitFor();
    assert.doesNotMatch(await wake.textContent(),/nd[23]/);
    assert.match(await sheet.locator("#runtime-monitor").textContent(),/运行中|Running/);
    await checkWidth("tray offline");
  } finally {
    assistant.running=true;
    assistant.hosts[1]=stale;
  }
  await sheet.locator("#tab-automation").press("End");
  await sheet.locator("#node-list .server-empty").waitFor();
  assert.equal(await background("#node-list"),"rgba(0, 0, 0, 0)");
  await sheet.locator("#node-new").click();
  await sheet.locator("#node-name").waitFor();
  await checkWidth("server form");
  await sheet.locator("#node-cancel").click();
  await sheet.locator("#tab-servers").press("Home");
  await sheet.locator("#tab-appearance[aria-selected=true]").waitFor();
}

async function appearance(page, {native,language}) {
  await page.locator("#workspace-preferences").click();
  const sheet = page.frameLocator("#workspace-settings iframe");
  await sheet.locator("#language").waitFor();
  assert.equal(await sheet.locator("#settings-account").isVisible(), false);
  assert.equal(await sheet.locator("#settings-logout").isVisible(), false);
  await sheet.locator("#tab-appearance").click();
  const palette = name => sheet.locator("#palette-options button[data-palette=" + name + "]");
  const select = sheet.locator("#chat-font-size");
  const current = () => page.evaluate(() => ({...document.documentElement.dataset, ...chemistryTheme.read()}));
  const plot = await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue("--plot-accent"));
  assert.equal(await sheet.locator("#palette-options button").count(),8);
  const groups = await sheet.locator("#appearance .settings-card-body").evaluateAll(items =>
    items.map(item => [getComputedStyle(item).backgroundColor,getComputedStyle(item).boxShadow]));
  assert.deepEqual(groups, Array(3).fill(["rgba(0, 0, 0, 0)","none"]));
  assert.equal(await select.inputValue(), "18");
  assert.equal(await palette("ocean").textContent(),language === "en" ? "Ocean" : "海蓝");
  assert.equal(await palette("graphite").getAttribute("aria-pressed"), "true");
  await palette("graphite").press("ArrowRight");
  assert.equal((await current()).palette, "ocean");
  assert.equal(await sheet.locator("#active-palette").textContent(),await palette("ocean").textContent());
  const swatches = await sheet.locator("#palette-options button").evaluateAll(items=>items.map(button=>{
    const {x,y,width,height} = button.getBoundingClientRect();
    return [x + width/2,y + height/2];
  }));
  const columns = new Set(swatches.map(([x])=>x)).size;
  assert.ok(columns===8 || columns===4);
  for (let i=0;i<swatches.length;i++) {
    const [x,y]=swatches[i];
    assert.equal(x,swatches[i%columns][0]);
    assert.equal(y,swatches[i-i%columns][1]);
    assert.ok(x-swatches[0][0] <= (columns-1)*50);
  }
  await page.emulateMedia({colorScheme:"dark", reducedMotion:"reduce"});
  await page.locator("html[data-theme=dark]").waitFor();
  await sheet.locator("button[data-mode=light]").click();
  assert.equal((await current()).theme,"light");
  await palette("custom").click();
  const hex = sheet.locator("#color-hex");
  await hex.fill("#BADVAL");
  await hex.press("Enter");
  await sheet.locator("#color-error:not(:empty)").waitFor();
  assert.equal((await current()).customColor, "#5476cd");
  await hex.press("Escape");
  assert.equal(await hex.inputValue(),"#5476CD");
  await hex.fill("fe8301");
  await hex.press("Enter");
  assert.equal((await current()).customColor,"#fe8301");
  assert.equal(await sheet.locator("#custom-color").inputValue(),"#fe8301");
  await sheet.locator("#custom-color").evaluate(input=>{
    input.value="#20f090";
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  assert.equal(await hex.inputValue(),"#20F090");
  assert.equal((await current()).customColor, "#20f090");
  await select.selectOption("20",{force:true});
  assert.equal(await sheet.locator(".reading-preview").evaluate(el=>getComputedStyle(el).fontSize), "20px");
  assert.equal((await current()).fontSize,20);
  if (native) {
    const message = await page.evaluate(()=>bridgeCalls.filter(m=>m.action==="theme").at(-1));
    assert.ok(Number.isInteger(message.canvasLight) && Number.isInteger(message.canvasDark));
  }
  await sheet.locator("#chat-font").click();
  await sheet.locator("#font-query").fill("Georgia");
  await sheet.locator('#font-choices [data-family="Georgia"]').click();
  assert.ok((await sheet.locator("#font-sample").evaluate(el=>getComputedStyle(el).fontFamily)).startsWith("Georgia"));
  assert.equal((await current()).chatFont,"");
  await sheet.locator("#font-apply").click();
  assert.ok((await page.locator("#message-input").evaluate(el=>getComputedStyle(el).fontFamily)).startsWith("Georgia"));
  await sheet.locator("#code-font").click();
  await sheet.locator("#font-query").fill("Menlo");
  await sheet.locator('#font-choices [data-family="Menlo"]').waitFor();
  await sheet.locator("#font-query").press("Enter");
  assert.equal((await current()).codeFont,"Menlo");
  await sheet.locator("#terminal-font-size").selectOption("17");
  assert.equal((await current()).terminalSize,17);
  await sheet.locator("#ui-font").click();
  await sheet.locator("#font-query").fill("does not exist \"url(");
  assert.ok(await sheet.locator("#font-apply").isDisabled());
  await sheet.locator("#font-query").press("Escape");
  await sheet.locator("#font-catalog").waitFor({state:"hidden"});
  await sheet.locator("#palette-reset").click();
  assert.equal((await current()).mode,"light");
  assert.equal((await current()).palette,"graphite");
  assert.equal((await current()).fontSize,20);
  await palette("custom").click();
  assert.equal(await hex.inputValue(),"#20F090");
  await palette("jade").click();
  assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue("--plot-accent")),plot);
  const overflow = await sheet.locator("#appearance").evaluate(el =>
    [...el.querySelectorAll("section,button")].filter(node=>node.clientWidth && node.scrollWidth>node.clientWidth+1)
      .map(node=>[node.tagName,node.className,node.innerText,node.scrollWidth,node.clientWidth]));
  assert.deepEqual(overflow,[]);
  await settingsTabs(sheet);
  await sheet.locator(".close-settings").click();
  await page.locator("#workspace-settings").waitFor({state:"hidden"});
  assert.equal(await page.locator("#message-input").inputValue(), draft);
  await page.reload();
  await page.locator("#message-input:enabled").waitFor();
  assert.equal((await current()).theme, "light");
  assert.equal((await current()).palette, "jade");
  assert.equal((await current()).chatFont,"Georgia");
  assert.equal((await current()).codeFont,"Menlo");
  assert.equal((await current()).terminalSize,17);
  assert.equal((await current()).fontSize,20);
  const other = await page.context().newPage();
  await other.goto(origin);
  await other.evaluate(()=>chemistryTheme.save({mode:"dark",palette:"iris"}));
  await page.locator("html[data-theme=dark][data-palette=iris]").waitFor();
  assert.equal((await current()).fontSize,20);
  await other.close();
}
async function checkLanguageRoundTrip(page) {
  const result = await page.evaluate(async () => {
    const {setLanguage} = await import('/assets/components/i18n.mjs');
    const ui = document.createElement('div');
    ui.hidden = true;
    ui.innerHTML = '<button title="深色">更多</button><button>确认清除密码</button>' +
        '<span data-no-i18n>Submitted</span><button>Check</button>';
    document.body.append(ui);
    const wait = () => new Promise(resolve => requestAnimationFrame(resolve));
    setLanguage("en");
    await wait();
    const before = ui.children[1].textContent;
    // The second node was originally Chinese. New English-only nodes need an unambiguous fallback.
    ui.children[3].textContent = "Confirm removal";
    await wait();
    setLanguage("zh-CN");
    await wait();
    const after = [...ui.children].map(node => node.textContent);
    const title = ui.firstElementChild.title;
    ui.remove();
    return {before, after, title};
  });
  assert.deepEqual(result, {
    before:"Confirm removal", after:["更多", "确认清除密码", "Submitted", "确认清除"], title:"深色",
  });
}

try {
  for (const [width,native,touch,language] of [
    [1440,true,false,"zh-CN"],[1200,false,false,"en"],[768,true,false,"en"],
    [768,false,false,"zh-CN"],[390,false,true,"zh-CN"],[320,false,true,"en"],
  ]) {
    const page = await workspace(width,native,touch,language);
    try {
      await sidebar(page,{width,native,touch});
      await appearance(page,{native,language});
      if (width === 1440) await checkLanguageRoundTrip(page);
      assert.deepEqual(failed, []);
      console.log("Sidebar, draft and appearance verified",width,{native,touch,language});
    } finally { await page.context().close(); }
  }
} finally { await browser.close(); }
