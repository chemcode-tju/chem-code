// Memory list, reader and navigation with the page toolbar either present or mirrored by AppKit.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {origin, serve} from "./workspace-browser-fixture.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({channel:"chrome", headless:true});
const items = ["晶面分组与验证集", "核对吸附能的参考态"].map((title,index) => ({
  title, id:"sample-" + index, version:index+1, updated_at:"2026-12-25T09:00:00Z",
  kind:"document", evidence:{level:"observed"}, systems:["Cu(111)"],
  content:"按构型来源复核 ΔE = −0.51 eV。\n\n参考包括表面、气相分子和吸附体系。",
}));
const problems = [];

async function reader({width, native, language, sidebar}) {
  const context = await browser.newContext({
    viewport:{width,height:716},colorScheme:native ? "dark" : "light",
  });
  const page = await context.newPage(), el = selector => page.locator(selector);
  page.on("pageerror", error => problems.push(String(error)));
  page.setDefaultTimeout(5000);
  await page.addInitScript(({language, sidebar}) => {
    localStorage.setItem("chemistry.language", language);
    if (sidebar) localStorage.setItem("chemistry.sidebarWidth", String(sidebar));
  }, {language, sidebar});
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin || req.method() !== "GET") {
      problems.push(path);
      return route.abort();
    }
    if (path === "/api/research/memories") {
      return route.fulfill({json:{items:url.searchParams.get("query") ? [] : items, truncated:false}});
    }
    if (path.startsWith("/api/research/memories/")) {
      return route.fulfill({json:items.find(item => path.endsWith(item.id))});
    }
    return serve(route);
  });
  const snapshot = async name => {
    if (process.env.MEMORY_SCREENSHOTS) {
      await page.screenshot({path:`${process.env.MEMORY_SCREENSHOTS}/${name}-${width}.png`});
    }
  };
  try {
    await page.goto(origin + "/memory");
    if (native) await page.evaluate(() => Object.assign(document.documentElement.dataset,
      {nativeToolbar:"1",navigationItems:"1",desktop:"macos",appkit:"1"}));
    await el("#results .result-card").first().waitFor();
    await el("#results[aria-busy=false]").waitFor({state:"attached"});
    const pane = await el("#memory-page").evaluate(element => element.clientWidth);
    await snapshot("results");
    assert.ok(await el(".memory-controls").evaluate(box => box.scrollWidth <= box.clientWidth + 1));
    await el("#results .result-card").last().click();
    await el("#detail .document-header h2").filter({hasText:items[1].title}).waitFor();
    assert.match(await el("#detail").innerText(), /−0.51 eV/);
    await snapshot("reader");
    if (pane <= 687) {
      await el(".memory-back").waitFor();
      await el(".memory-back").click();
      await el("#results .result-card:focus").waitFor();
      assert.ok(await el("#detail").isHidden());
      await el("#results .result-card").last().click();
      await page.setViewportSize({width:1320,height:716});
      await el("#memory-page:not(.reading-document)").waitFor();
      assert.ok(await el("#detail").isVisible());
    } else assert.ok(await el(".memory-back").isHidden());
    await el("#query").fill("empty");
    await el("#query").press("Enter");
    await el("#results .result-card").first().waitFor({state:"detached"});
    await el("#results[aria-busy=false]").waitFor({state:"attached"});
    assert.ok(await el("#detail").isHidden());
    assert.deepEqual(problems, []);
    console.log("Memory reader verified", width, pane, language, {native});
  } finally {await context.close();}
}

try {
  await reader({width:1320,native:false,language:"zh-CN"});
  await reader({width:1040,native:true,language:"en",sidebar:420});
  await reader({width:390,native:true,language:"zh-CN"});
  await reader({width:320,native:false,language:"en"});
} finally {await browser.close();}
