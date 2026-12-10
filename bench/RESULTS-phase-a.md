# Phase A results (a test Mac, 2026-12-10, no screen)

**Not measured yet:** real apps (tree walks, accessibility round trips, capture, encode, the
per-action tree walk), the 10-step task on real apps, and the browser. Those are phase B
(`PLAN-B.md`) and the browser plan (`BROWSER.md`).

**Setup:** the test Mac is an Apple M1 (8 cores, 8 GB) on macOS 26.5.1 with a 1920×1080 display. Node 25.4.0 and Bun 1.4.4. Helpers are ad-hoc signed `--dev` builds in `$OPENSKY_BENCH_DIR/build/`: `base` is 95618b3 unchanged, `inst` carries the timing instrumentation. The load average was 7–17 throughout (other work on the machine), so the medians carry that noise. Times are medians in ms, with p90 in brackets where it matters. The raw samples were kept in `bench/results/` on that machine.

## Helper start

| | ms |
|---|---|
| Launch Services, cold (first start of a fresh build) | 688 (base), 530 and 585 (inst), N=1 each |
| … of which exec → first Swift statement (dyld, frameworks) | 386 and 435 (the two inst boot traces) |
| Launch Services, warm, product connect poll 100 ms | **218** [222] |
| Launch Services, warm, connect poll 2 ms | **157** [164] |
| … helper exec → ready (boot trace), warm | 92 (main → ready 56: `connectWindowServer` and NSApplication) |
| stdio spawn → first reply | 58 [81] |
| stdio spawn → start-up line on stderr | 40 |
| stdio exec → first statement | 4.7 |

## Helper round trip (N=300 ping, N=50 list_apps)

| | socket | stdio |
|---|---|---|
| `ping` (prompt:false), base | 0.124 | 3.29 |
| `ping`, inst | 0.086–0.141 | 3.68 |
| … helper receive→send / transport / Node parse (inst) | 0.025 / 0.084 / 0.008 | 3.60 / 0.063 / 0.006 |
| `list_apps` runningOnly:false (what sky sends), base | 127 | 150 |
| `list_apps` runningOnly:false, inst | 148 [355] | 148 |
| … of which the Spotlight wait (inst `waitMs`) | 145 | 133 |
| `list_apps` runningOnly:true, inst | 127 | 146 |

Over stdio the `ping` handler itself takes 3.6 ms (AXIsProcessTrusted and the screen check), against 0.005 ms over the socket. The likely cause is that macOS attributes the child to its parent for these checks. MOSS uses the socket; the Codex plugin uses stdio.

The instrumentation's own cost, measured only on `ping` and `list_apps`: socket `ping` 0.086–0.141 ms (inst) against 0.124 ms (base), and `list_apps` 127–150 against 127. These are within the load noise. Its split on the capture paths (nested accessibility calls, encode and capture) is not exercised until phase B.

## Script round trip on the memory backend, MOSS mode

| | Node | Bun |
|---|---|---|
| spawn → `initialize` reply | **140** | **32** |
| first `js` after start (cold kernel, guide) | 1.85 | 1.81 |
| warm trivial cell (spawned, over stdio) | 0.137 | 0.120 |
| `js_reset` / first `js` after it | 0.081 / 0.153 | 0.053 / 0.093 |
| in process: click, typeText, pressKey, scroll (total ≈ (a)) | 0.12–0.14 | 0.10 |
| in process: getAXState diff | 0.20 | 0.20 |
| in process: getScreenshot with a 960 KB 1080p JPEG | **3.8** | **2.7** |
| 10 getAXState in one cell vs 10 cells | 0.82 vs 1.62 | 0.59 vs 1.23 |
| 10-step task, 10 cells (48 backend calls) / one cell | 8.0 / 7.7 | 5.8 / 5.6 |

Backend requests per call (counted on the memory double posing as macOS, so these are what a Mac's helper gets):

| Call | Requests |
|---|---|
| click | 4: `lookup_running`, `ensure_app`, `click`, `release_keys` |
| typeText, pressKey, scroll | 4 |
| getAXState | 4, or 5 after an action (`is_loading`) |
| getApp of an app that is not running | 6, including a `list_apps` |
| the 10-step task | 48 in total |

At ~0.1 ms per socket request, the extra requests cost under 1 ms per task. Their helper-side work is measured in phase B.

## Picture payload in Node (960,066-byte JPEG)

| Step | Node | Bun |
|---|---|---|
| read the file | 0.15 | 0.08 |
| copy into a Uint8Array | 0.08 | 0.02 |
| base64 | 0.09 | 0.08 |
| JSON of the MCP response | 0.20 | 0.11 |
| `Buffer.from(line)` in encodeMessage | **0.91** | 0.09 |

End to end through the server, worker and dispatch: 3.8 ms (Node) and 2.7 ms (Bun). The test JPEG is noisier than a real window, so a real one is likely smaller.

## Tree renderer (src/tree.mjs) and tree JSON

| Nodes | JSON.parse of the reply | Socket + readline + parse | sky read after an action (assign + format + diff): Node | Bun |
|---|---|---|---|---|
| fixtures (≤38) | — | — | assign ≤0.34, format ≤0.21 | — |
| 500 | 0.49 | 0.83 | **53** | 43 |
| 1,600 (the helper's cap) | 1.5 | 2.4 | **502** | 493 |
| 5,000 | 4.9 | 7.5 | 5,126 (N=3) | 5,011 (N=3) |
| 20,000 | 19 | 30 | fresh assign 36,796 + format 27,497 (N=1) | 29,135 + 24,763 |

The 20,000-node row shows the first read only. Its read-after-an-action sample was taken while the synthetic "2% changed" tree was faulty, and was not re-taken (a single sample takes minutes). The 500, 1,600 and 5,000 rows were re-taken with the fixed tree.

The renderer is quadratic: 3.2× the nodes costs about 10× the time. The JSON and the socket are linear and small. Profile of a 1,600-node read (`profile-tree.mjs`): `ancestorOf` 23%, `childrenOf` 20%, and their callbacks 14% and 7.5%. Both functions scan every node for each lookup (tree.mjs:426, :568), and `insideToolbar` (:572) climbs ancestors through `ancestorOf`.

## Ranked candidate cuts

1. **Make the renderer linear** (tree.mjs `childrenOf`, `ancestorOf`, `insideToolbar`, `parentOf`: build parent→children and id→node maps once per snapshot). It is paid on every state read after the first, in Node. Evidence: 53 ms at 500 nodes and 502 ms at 1,600, with ~64% of self time in those scans. This is an algorithm fix, not a language one: Bun is only 2–20% faster here. How big real trees get is a phase B number (`walkNodes`).
2. **Cache Spotlight in `list_apps`** for a few seconds. Evidence: 127–148 ms per call, ~145 ms of it the Spotlight wait. It is paid on every `list_apps` and on every getApp of an app that is not running (sky falls back to `list_apps` when `lookup_running` misses).
3. **Connect poll after a Launch Services start: 100 ms → a few ms** (driver-client `retryMs`). Evidence: 218 vs 157 ms per helper start, saving 61 ms each time MOSS starts the helper.
4. **Per-action tree walk in the helper** (WAITS.md, "not a wait"): every click, scroll and type re-walks the whole window to resolve an index. Not measured yet (phase B `walkMs` on click rows). Expected to be the largest per-action cost on big windows.
5. **Unconditional fixed waits on hot paths** (WAITS.md #14, #15, #21, #34): 12 ms per character for posted typing, 80 ms per wheel scroll, 50 ms per keypad press, 20 ms per keypad button. Phase B gives their share of a task (`waitMs`).
6. **Node server start 140 ms vs Bun 32 ms**, paid once per MCP server start; **encodeMessage** 0.9 ms per picture on Node vs 0.09 on Bun. Both are small and runtime-specific.
7. **Cold helper start** 530–690 ms, mostly before main (dyld). Paid once after each install or update.

## Is JavaScript the problem?

From these numbers:

- **(a) is small for everything but the renderer.** A non-picture call costs 0.1–0.3 ms in JS, and one with a 1080p picture about 3–4 ms. Against those, `list_apps` costs 130 ms, a warm helper start 157–218 ms, and the native capture and accessibility time is still to be measured in phase B.
- **The one large JS cost is the renderer's algorithm.** At 1,600 nodes it is 0.5 s per read, and no language fixes an O(n²) loop.
- **No JS part is worth moving into the helper on these numbers.** The JSON parse of the largest tree the helper sends is 1.5 ms, and its socket transfer 2.4 ms.
- **A different language for the server or the scripts would not change anything a user feels.** Rust might save the remaining tenths of a millisecond per call, and Python would add to them. Bun over Node saves 108 ms at server start and 10–30% of the small JS costs.
- **Revisit after phase B** if the real (a) share of a task turns out larger than the native (c) share.
