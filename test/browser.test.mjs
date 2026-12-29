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
    await tab.playwright.setContent(`<button onclick="this.textContent='Done'">Check</button>
      <select aria-label="Size"><option>Small</option><option>Large</option></select>`);
    const choice = (await tab.snapshot()).match(/\[(\d+)\] select "Size"/);
    assert.ok(choice);
    await tab.select({ element_index: Number(choice[1]) }, "Large");
    assert.equal(await tab.playwright.locator("select").inputValue(), "Large");
    const button = (await tab.snapshot()).match(/\[(\d+)\] button "Check"/);
    assert.ok(button);
    await tab.click({ element_index: Number(button[1]) });
    assert.match(await tab.snapshot(), /button "Done"/);
    await assert.rejects(tab.click({ element_index: Number(button[1]) }), /was button "Check" and is button "Done" now/);
    const done = Number((await tab.snapshot()).match(/\[(\d+)\] button "Done"/)[1]);
    await tab.playwright.evaluate(() => { document.body.insertAdjacentHTML("beforeend", "<div style='position:fixed;inset:0;background:#fff'>Over it</div>"); });
    await assert.rejects(tab.click({ element_index: done }), /covered by something else on the page now: div "Over it"/);
    await assert.rejects(tab.click({ element_index: done, typing: true }), /is no field that takes text/);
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
