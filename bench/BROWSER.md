# Browser measurement plan (not run: it needs a download)

The question: how long do a page read and a click take through OpenSky's Playwright backend,
and through MOSS's own Browser path, which drives Chrome for Testing's headless shell over the
DevTools protocol directly? There is no Chromium on Beta, and downloads need the owner's yes,
so nothing here has run.

## What would be downloaded

| What | From | Size | Source of the size |
|---|---|---|---|
| `chrome-headless-shell` **156.0.8078.80**, mac-arm64 | `https://storage.googleapis.com/chrome-for-testing-public/156.0.8078.80/mac-arm64/chrome-headless-shell-mac-arm64.zip` | **103,982,159 bytes** (zip), SHA-256 `ea615baa…b986ac` | MOSS's pin: `plugins/moss/plugins/browser/headless-shell.pins.json` and `packages/core/src/browser/headless/integrity.json` on `origin/lane-int/moss`. That file says the bytes were computed from the download. No request was made here. |
| npm `playwright` 1.64.1 and `playwright-core` 1.64.1 | `registry.npmjs.org` (OpenSky's `package-lock.json`) | not looked up | — |
| Playwright's own `chromium-headless-shell` build for 1.64.1 | Playwright's CDN, named in `playwright-core/browsers.json` | not known | That file is not on any disk this lane may read; reading it means installing the package. |

**Recommended: one browser download only.** Install the npm package, but not Playwright's browser. Point Playwright at MOSS's pinned shell with `chromium.launch({ executablePath: <shell> })`. Both paths then drive the same Chromium 156 binary, so the comparison measures the drivers and not two browser builds. If the owner prefers Playwright's own build, that is a second download, about the same size, which `npx playwright install --dry-run chromium-headless-shell` names once the package is installed.

Everything goes under `~/moss-dev/lanes/spd/browser/`. Nothing machine-wide changes, and both runs are headless: no window, no network (the page is a local `file://`).

## The page

The phase B fixture `big.html` (`bench/phase-b.mjs makeFixtures`): about 10,000 elements, 2,000 table rows each with a link, a button and an input.

## Measurements (each N=20 after one warm-up, median / p90 / max)

Both columns are timed from Node with `performance.now()`. The same steps run on both:

| Step | OpenSky Playwright (`src/browser/runtime.mjs`) | MOSS CDP (`HeadlessBrowser`, `cdp.ts`) |
|---|---|---|
| start | `setupBrowserRuntime()` → `browsers.get("chromium")` (launch + context) | spawn the shell with `--remote-debugging-pipe`, `Target.setAutoAttach`, `Target.createTarget` |
| open | `tab.goto(file://…/big.html)` to the `load` event | `Page.navigate` to `Page.loadEventFired` |
| page read A: the agent's text | `tab.snapshot()` (its ≤2,000-node walk in the page) | `Accessibility.getFullAXTree`, and separately `Runtime.evaluate` of the same collector function, so the transport is compared with the same work |
| page read B: raw DOM | `tab.content()` | `DOMSnapshot.captureSnapshot` |
| click | `tab.click("button:text('go 1500')")` (scroll into view + mouse) | `DOM.getBoxModel` of the node, then `Input.dispatchMouseEvent` press and release at its center |
| type | `tab.type()` into `input[value=v1500]` | `Input.insertText` |
| screenshot | `tab.screenshot()` (PNG) | `Page.captureScreenshot` (`jpeg` q80, as MOSS sends it) |

Each row also records the reply size in bytes and the Node-side `JSON.parse` time. The CDP pipe is NUL-framed JSON, so this splits into (a) JS, transport and browser time in the same way as the native rows.

## What it needs

The owner's yes to the 104 MB download above (and the npm package). Then about 30 minutes on Beta.
