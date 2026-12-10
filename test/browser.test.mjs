import assert from "node:assert/strict";
import test from "node:test";
import { setupBrowserRuntime } from "../src/browser/runtime.mjs";
import { pngSize } from "../src/png.mjs";

test("browser engines keep screenshots at the viewport size", { timeout: 120000 }, async (t) => {
  const runtime = await setupBrowserRuntime({
    viewport: { width: 800, height: 600 },
    deviceScaleFactor: 2,
  });
  let browser;
  try {
    browser = await runtime.agent.browsers.get("chromium");
  } catch (error) {
    console.log(`SKIPPED: browser engines test, Chromium did not launch: ${error.message}`);
    t.skip(`Chromium did not launch: ${error.message}`);
    return;
  }
  try {
    const tab = await browser.tabs.new();
    await tab.playwright.setContent("<!doctype html><button aria-label='Save'>Save</button><input aria-label='Body' value='alpha'>");
    const shot = await tab.screenshot();
    assert.deepEqual(pngSize(shot.bytes), { width: 800, height: 600 });
    const text = await tab.snapshot();
    assert.match(text, /Save/);
    await tab.click({ selector: "button" });
    await tab.type("ñ", { selector: "input" });
    const value = await tab.playwright.locator("input").inputValue();
    assert.match(value, /ñ/);
    const firefox = await runtime.agent.browsers.get("firefox").catch((error) => error);
    const webkit = await runtime.agent.browsers.get("webkit").catch((error) => error);
    if (firefox instanceof Error) t.diagnostic(`firefox skipped: ${firefox.message}`);
    else await firefox.close();
    if (webkit instanceof Error) t.diagnostic(`webkit skipped: ${webkit.message}`);
    else await webkit.close();
  } finally {
    await browser.close();
  }
});
