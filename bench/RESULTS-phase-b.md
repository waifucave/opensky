# Phase B results (a test Mac, Apple M1, 2026-12-11, real apps)

**Not measured:** Finder with 3,000 files. The guard skipped it because Finder's key window was an existing window, not the run's `many` folder window, so nothing was clicked there. The Playwright side of the browser comparison was also not run (the package is not installed).

**Setup:** the granted helper (`com.waifucave.opensky.helper.dev`, built from an earlier commit with the timing instrumentation; its Swift differs from today's only in comments). Node 25.4.0 under Node, and Bun 1.4.4 for TextEdit and Calculator. The machine's load average was 20 at the start. Medians in ms; N=10 for calls and N=5 for the task. The layers:
- (a) the JS side;
- transport;
- (b) the helper's own work (Swift, the reply's JSON, the JPEG encode);
- (c) waiting on macOS and the app: accessibility calls, fixed waits and polls, capture.

## Per call (Node)

| App · call | total | (a) JS | transport | (b) helper | (c) AX calls | (c) waits | (c) capture |
|---|---|---|---|---|---|---|---|
| Calculator · tree walk | 210 | 4.4 | 2.8 | 128 | 79 | 0 | 0 |
| Calculator · screenshot | 104 | 2.4 | 1.0 | 28 | 2.0 | 0 | 68 |
| Calculator · click | 96 | 1.6 | 1.1 | 25 | 70 | 0 | 0 |
| Calculator · type "12+30=" | 281 | 1.5 | 1.4 | 30 | 122 | **125** | 0 |
| Calculator · scroll | 180 | 1.9 | 1.7 | 53 | 41 | **81** | 0 |
| TextEdit · tree walk | 87 | 3.6 | 1.8 | 45 | 35 | 0 | 0 |
| TextEdit · screenshot | 61 | 1.9 | 0.7 | 11 | 0.9 | 0 | 46 |
| TextEdit · click | 52 | 1.3 | 0.8 | 19 | 32 | 0 | 0 |
| TextEdit · type a line | 49 | 1.4 | 0.9 | 19 | 28 | 0 | 0 |
| TextEdit · scroll | 40 | 1.6 | 1.0 | 18 | 19 | 0 | 0 |
| Safari (10,000-element page) · tree walk | 254 | 32 | 6.8 | 75 | 140 | 0 | 0 |
| Safari · screenshot | 97 | 1.3 | 0.6 | 21 | 1.0 | 0 | 73 |
| Safari · click a link | 163 | 1.5 | 1.0 | 34 | 127 | 0 | 0 |
| Safari · scroll | 211 | 1.4 | 0.9 | 35 | 142 | 31 | 0 |

Under Bun (TextEdit and Calculator) the JS layer is within noise of Node, 1.4–5 ms either way. The helper and accessibility times moved with the machine's load, so whole calls and tasks differ between the two runs more than the JS layer does.

## The 10-step task (10 cells)

| | total | (a) JS | (b) helper | (c) AX | (c) waits | (c) capture |
|---|---|---|---|---|---|---|
| Calculator, Node | 1,377 | 28 | 527 | 517 | 207 | 93 |
| TextEdit, Node | 878 | 30 | 392 | 369 | 0 | 92 |
| Safari, Node | 2,253 | 213 | 629 | 1,183 | 31 | 152 |
| TextEdit, Bun | 999 | 28 | 443 | 396 | 0 | 102 |
| Calculator, Bun | 1,894 | 34 | 761 | 731 | 207 | 138 |

**Before and after the renderer cut** (same helper; the old `src/tree.mjs` in a copy of the tree; Node; N=3 before, N=5 after):

| | before | after |
|---|---|---|
| Safari task, total | 2,676 | 2,253 |
| Safari task, (a) JS | 556 | 213 |
| Safari tree walk, (a) JS | 106 | 32 |
| TextEdit task, total | 932 | 878 |

The other two no-screen cuts are not in this comparison: the Spotlight cache is in the helper, and both sides used the same helper. The connect poll is paid only when the helper starts.

## list_apps cache

- With the cache warm, the Spotlight wait was 0.001 ms.
- After Calculator was launched with `open -g`, the next `list_apps` queried Spotlight again (wait 145.7 ms). Calculator was then quit by pid.
- After 10.5 s with no announcement, it queried Spotlight again (145.6 ms).
- Replies were the same as an independent helper's.
- (Both sides of this run were the granted build, so its "before" row is cached too. The uncached cost is phase A's 150 ms.)

## What the numbers say

- **(a), the JS side, is 1–5 ms per call and 2–3% of a task**, except Safari's 213 ms on a ~2,000-node page: that is the renderer at the helper's cap, and was 556 ms before the linear cut. No language change matters at these sizes.
- **(b), the helper's own work, is about as large as (c).** It is 25–30 ms of a click and 128 ms of a small Calculator walk. That is far more than a ~40-node tree should cost in Swift, and is the next thing to look into (WAITS.md notes `ProcessInfo.environment` read twice per `trace` call, and `axDumpEnabled()` once per node).
- **(c): the accessibility calls dominate the native time.** The capture is 46–73 ms per window, and the fixed waits show up exactly where WAITS.md predicted.

## Next cuts, ranked with this evidence

1. **Cut 4, no full walk before each action.** A click's accessibility time nearly equals a read's: Calculator 70 vs 79 ms, TextEdit 32 vs 35, Safari 127 vs 140. A click is a re-walk plus one press. Removing it should cut a click to roughly one press plus a liveness check, about 60–90% of each click, type and scroll.
2. **The helper's own work (new).** 128 ms on a ~40-node Calculator walk and ~25 ms per action. The likely causes are per-node environment reads and other Swift overhead; it needs a profile of the helper.
3. **Cut 5, fixed waits:**
   - Calculator typing waits 125 ms for 6 keys (`pressButtons`, 20 ms each), 45% of the call.
   - A wheel scroll waits 81 ms (`scrollWheel`), 45% of Calculator's scroll.
   - Safari's accessibility scroll poll waits 31 ms.
   - Together, 15% of the Calculator task.
4. **Read-after-launch:** a state read right after an app was opened by `open` fails with `no_window` instead of waiting briefly. The helper waits only when it launches the app itself (`resolve`). The live rows hit this; phase B waited 3 s first.
