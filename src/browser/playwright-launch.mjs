/** Starts one of Playwright's own browsers. The only file here that needs Playwright. */
export async function defaultLaunch({ engine, channel, viewport, deviceScaleFactor }) {
  const { chromium, firefox, webkit } = await import("playwright");
  const launcher = engine === "firefox" ? firefox : engine === "webkit" ? webkit : chromium;
  const browser = await launcher.launch({ headless: true, channel });
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
  });
  return { browser, context };
}
