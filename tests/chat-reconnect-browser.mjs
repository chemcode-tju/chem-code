// Exercise scroll, drafts and partial failures without a provider or a listening server.
import assert from "node:assert/strict";
import {chromium, closeFixture, errors, rpc, serve, server, site, unexpected, writes} from "./chat-browser-fixture.mjs";

let browser;
try {
  const {source} = await server;
  const other = (await rpc("_second")).json;
  const path = "/sessions/" + source;
  let disconnected = false, resumeDetails, delayDetails = true;
  const heldDetails = new Promise(resolve => { resumeDetails = resolve; });
  browser = await chromium.launch({channel:"chrome", headless:true});
  const context = await browser.newContext({viewport:{width:1280, height:680}, serviceWorkers:"block"});
  context.setDefaultTimeout(7000);
  await context.route("**/*", async route => {
    const {pathname} = new URL(route.request().url());
    if (delayDetails && pathname === path + "/runs") await heldDetails;
    if (disconnected && [path, path+"/chat-requests"].includes(pathname)) {
      return route.fulfill({status:503, json:{error:{message:"Service restarting"}}});
    }
    return serve(route);
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  const chat = page.locator("#chat-scroll");
  const draft = page.locator("#message-input");
  const entry = id => page.locator(`.session-button[data-session="${id}"]`).first();
  const end = page.locator('[data-turn-index="2"] .answer-output');
  await page.goto(site + "/?session=" + source);
  try {
    // A slow optional trace must not hide saved answers or prevent switching chats.
    await end.waitFor({timeout:3000});
    await draft.fill("等待运行详情时保留");
    await entry(other).click();
    await entry(other).and(page.locator("[aria-current=page]")).waitFor();
  } finally {
    delayDetails = false;
    resumeDetails();
  }
  await draft.waitFor();
  assert.equal(await draft.inputValue(), "");
  await entry(source).click();
  await end.waitFor();
  assert.equal(await draft.inputValue(), "等待运行详情时保留");
  console.log("Saved messages and session navigation work before run details arrive.");
  // Guarantee that this short, real fixture needs scrolling on any local font setup.
  await page.addStyleTag({content:"#conversation .turn {min-height:480px}"});
  await draft.fill("对话恢复后保留的草稿");
  await chat.evaluate(node => { node.scrollTop = 217; });
  async function verifyPosition() {
    const top = await chat.evaluate(node => node.scrollTop);
    assert.ok(Math.abs(top - 217) < 2, "Reading position moved to " + top);
    assert.equal(await draft.inputValue(), "对话恢复后保留的草稿");
  }
  await verifyPosition();
  await entry(other).click();
  await entry(other).and(page.locator("[aria-current=page]")).waitFor();
  disconnected = true;
  await entry(source).click();
  await page.locator("#conversation .thinking-indicator").filter({hasText:"重新连接"}).waitFor();
  assert.equal(await page.locator("#send-button").isDisabled(), true);
  assert.equal(await draft.inputValue(), "对话恢复后保留的草稿");
  disconnected = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await end.waitFor();
  await verifyPosition();

  await page.locator("#research-entry").click();
  await page.locator("#chat-workspace-entry").click();
  await verifyPosition();
  await page.locator("#new-chat").click();
  await page.locator("#welcome").waitFor();
  assert.equal(await draft.inputValue(), "");
  await entry(source).click();
  await end.waitFor();
  await verifyPosition();
  // Settings and memory rewrite the current URL. Reloading either in a separate
  // project window must never take over the main window's saved conversation.
  const child = await context.newPage();
  child.on("pageerror", error => errors.push(String(error)));
  const primarySession = () => page.evaluate(() => localStorage.getItem("chemistry.session"));
  await child.goto(site + "/?session=" + other + "&project_window=1");
  await child.locator('[data-turn-index="2"]').waitFor();
  await child.locator("#workspace-preferences").click();
  const settings = child.frameLocator("#workspace-settings iframe");
  await settings.locator("#language").waitFor();
  assert.equal(new URL(child.url()).searchParams.get("project_window"),"1");
  await child.reload();
  await settings.locator(".close-settings").click();
  await child.locator("#workspace-settings").waitFor({state:"hidden"});
  assert.equal(await primarySession(),source);
  if (!await child.locator("#memory-entry").isVisible()) await child.locator("#extra-workspaces summary").click();
  await child.locator("#memory-entry").click();
  await child.waitForURL(url => url.pathname === "/memory" && url.searchParams.has("scope"));
  assert.equal(new URL(child.url()).searchParams.get("project_window"),"1");
  await child.reload();
  await child.locator("#chat-workspace-entry").click();
  await child.locator('[data-turn-index="2"]').waitFor();
  await child.locator("#new-chat").click();
  await child.locator("#welcome").waitFor();
  await child.reload();
  await child.locator("#message-input:enabled").waitFor();
  assert.equal(await child.locator("#welcome").isVisible(),true);
  assert.equal(await primarySession(), source);
  await child.close();
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  assert.equal(writes.filter(item => item.path === "/chat/requests").length, 0);
  console.log("Chat restored after 503 with the same reading position and draft, no automatic send.");
} finally {
  await closeFixture(browser);
}
