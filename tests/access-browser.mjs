// Offline startup, explicit multi-user login and recovery without losing drafts.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {origin, serve} from "./workspace-browser-fixture.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch({channel:"chrome", headless:true});
const errors = [];
const localDraft = "待校对 ΔG = −0.52 eV";

async function scenario(mode, width, language) {
  const context = await browser.newContext({
    viewport:{width,height:540}, colorScheme:width < 600 ? "light" : "dark",
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(String(error)));
  page.setDefaultTimeout(5000);
  await page.addInitScript(({language, localDraft}) => {
    localStorage.setItem("chemistry.language", language);
    localStorage.setItem("chemistry.draft.local.new", JSON.stringify({text:localDraft}));
  }, {language,localDraft});
  const writes = [], calls = [];
  const resume = Promise.withResolvers();
  let checks = 0;
  await page.route("**/*", async route => {
    const req = route.request(), {pathname, origin:host} = new URL(req.url());
    if (host !== origin) { errors.push(host); return route.abort(); }
    if (req.method() !== "GET") writes.push(pathname);
    if (pathname === "/auth/status") {
      checks++;
      if (mode === "shared") return route.fulfill({json:{enabled:true,user:null}});
      if (checks === 1) {
        if (mode === "offline") return route.abort();
        return route.fulfill({json:{}});
      }
      await resume.promise;
      return route.fulfill({json:{enabled:false,user:null}});
    }
    if (pathname === "/auth/login") {
      assert.equal(mode, "shared");
      assert.deepEqual(req.postDataJSON(), {username:"test",password:"demo"});
      return route.fulfill({json:{user:{id:"sample"}}});
    }
    if (!pathname.startsWith("/assets/") && pathname !== "/") calls.push(pathname);
    return serve(route);
  });
  try {
    await page.goto(origin);
    await page.locator("#login-screen").waitFor();
    const input = page.locator("#message-input"), retry = page.locator("#access-retry");
    assert.equal(await input.evaluate(field => !!field.closest("[inert]")), true);
    if (process.env.ACCESS_SCREENSHOTS) {
      await page.screenshot({path:`${process.env.ACCESS_SCREENSHOTS}/${mode}-${width}.png`});
    }
    if (mode === "shared") {
      assert.ok(await retry.isHidden());
      await page.locator("#login-username").fill("test");
      await page.locator("#login-password").fill("demo");
      await page.locator("#login-submit").click();
      await page.locator("#login-screen").waitFor({state:"hidden"});
      assert.deepEqual(writes, ["/auth/login"]);
      assert.equal(await page.locator("#login-password").inputValue(), "");
      assert.equal(await input.inputValue(), "");
    } else {
      assert.ok(await page.locator("#login-password").isHidden());
      assert.equal(await retry.evaluate(b => document.activeElement === b), true);
      assert.equal((await retry.innerText()).trim(), language === "en" ? "Reconnect" : "重新连接");
      if (mode === "offline") {
        await page.waitForTimeout(3200); // More than one activity poll.
        assert.deepEqual(calls, []);
        await page.keyboard.press("Enter");
      } else await page.evaluate(() => dispatchEvent(new Event("online")));
      await page.locator("#access-retry:disabled").waitFor();
      await page.evaluate(() => dispatchEvent(new Event("online")));
      resume.resolve();
      await page.locator("#login-screen").waitFor({state:"hidden"});
      assert.equal(checks, 2);
      assert.deepEqual(writes, []);
      assert.equal(await input.inputValue(), localDraft);
    }
    assert.equal(await input.evaluate(field => !!field.closest("[inert]")), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
    console.log("Workspace access verified", mode, width, language);
  } finally {
    resume.resolve();
    await context.close();
  }
}

try {
  await scenario("offline", 920, "zh-CN");
  await scenario("incomplete", 320, "en");
  await scenario("shared", 390, "zh-CN");
} finally { await browser.close(); }
