// Desktop routing with deliberately stalled page modules and no scheduler or model.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {origin, serve} from "./workspace-browser-fixture.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({channel:"chrome", headless:true});
const requests = [], errors = [];
const held = Promise.withResolvers();
const hostReading = Promise.withResolvers(), releaseHosts = Promise.withResolvers();
let delayHostResponse = false;
const count = suffix => requests.filter(path => path.endsWith(suffix)).length;

try {
  const context = await browser.newContext({viewport:{width:1280,height:785}, colorScheme:"dark"});
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (url.origin !== origin || request.method() !== "GET") {
      errors.push(path);
      return route.abort();
    }
    requests.push(path);
    if (path.endsWith("/job-monitor.mjs")) await held.promise;
    if (path === "/health") return route.fulfill({json:{
      queue_monitor_enabled:true, model_configured:true, model:"test", agent_backend:"builtin",
    }});
    if (path === "/api/job-monitor/hosts") {
      if (!delayHostResponse) return route.fulfill({json:{hosts:[]}});
      hostReading.resolve();
      await releaseHosts.promise;
      return route.fulfill({json:{hosts:[{id:"sample",name:"sample"}]}});
    }
    if (path === "/api/research") return route.fulfill({json:{
      category:"sessions", items:[], steps_available:true, counts:{}, more:false, unreadable:0,
    }});
    return serve(route);
  });
  const page = await context.newPage();
  const el = selector => page.locator(selector);
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => errors.push(String(error)));
  async function shot(name) {
    if (process.env.PAGES_SCREENSHOTS) {
      await page.screenshot({path:`${process.env.PAGES_SCREENSHOTS}/${name}.png`});
    }
  }
  async function extra(id) {
    if (!await el(id).isVisible()) await el("#extra-workspaces summary").click();
    await el(id).click();
  }
  await page.goto(origin);
  await el("#message-input:enabled").fill("ΔG = +0.31 eV");
  await el("#job-monitor-entry").waitFor();
  const modules = ["job-monitor","job-board","memory","research"].map(name => "/" + name + ".mjs");
  for (const module of modules) assert.equal(count(module), 0, module);
  assert.equal(count("/api/job-monitor/hosts"), 0);
  await el("#job-monitor-entry").click();
  await el("#queue-page[aria-busy=true]").waitFor();
  await el("#research-entry").click();
  held.resolve();
  await el("#research-notice").waitFor();
  assert.equal(await el("#research-search").evaluate(input => getComputedStyle(input).outlineStyle), "none");
  assert.notEqual(await el(".research-search").evaluate(label => getComputedStyle(label).outlineStyle), "none");
  await shot("research");
  assert.equal(count("/api/job-monitor/hosts"), 0);
  assert.equal(count("/api/research"), 1);
  await extra("#memory-entry");
  await page.waitForURL(url => url.pathname === "/memory" && url.searchParams.has("scope"));
  assert.equal(await el(".result-pane").evaluate(panel => getComputedStyle(panel).borderInlineEndWidth), "0px");
  await shot("memory");
  await extra("#job-board-entry");
  await el("#board-setup").waitFor();
  assert.equal(count("/api/job-monitor/hosts"), 1);
  assert.ok(await el("#job-board-host").isHidden());
  await shot("board");
  await el("#job-monitor-entry").click();
  await el("#queue-setup").waitFor();
  assert.equal(count("/api/job-monitor/hosts"), 2);
  assert.ok(await el("#queue-host").isHidden());
  await shot("queue");
  delayHostResponse = true;
  await el("#queue-refresh").click();
  await hostReading.promise;
  await el("#chat-workspace-entry").click();
  releaseHosts.resolve();
  await el("#message-input:enabled").waitFor();
  assert.equal(await el("#message-input").inputValue(), "ΔG = +0.31 eV");
  await page.keyboard.press("Control+Shift+K");
  await el("#research-search:focus").waitFor();
  await el("#research-notice").waitFor();
  for (const module of modules) assert.equal(count(module), 1, module);
  assert.equal(count("/api/job-monitor/sample/jobs"), 0, "a hidden monitor must not start a new host read");
  assert.deepEqual(errors, []);
  console.log("Deferred workspaces verified including pending navigation, keyboard and draft.");
} finally {
  releaseHosts.resolve();
  held.resolve();
  await browser.close();
}
