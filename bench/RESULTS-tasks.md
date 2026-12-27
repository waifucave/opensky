# Time to finish an OpenSky task

Baseline e216933, 26 December 2026. A step below means one model-to-tool call. The scripts choose the steps. No model or personal data was used in the replay. Only the game observations came from a live model.

## Where the seconds go

The supplied game run took about 600 s for 49 steps. Applying the reported fractions gives about 390 s in script timers, 192 s in the model and 18 s in OpenSky. The separate count of 20 picture-only follow-ups in 68 steps has a different denominator. At the observed median of 3.8 s per step, avoiding ten such steps would be worth roughly 38 s of model time if everything else stayed equal. Waiting longer can spend all of that back. Neither stillness nor motion says a game is ready.

For other tasks, use `startup + sum(tool times) + sum(model and host gaps) + human time`. A timer inside a script is already in its tool time. A queue delay overlaps the other session's work. The model and host gaps were not measured for other tasks. At an illustrative 1–4 s per extra exchange, a three-call edit takes about 3–12 s of model time, a two-call edit 2–8 s, plus the time in the app. A 100-step loop can cost minutes even though the runtime processes 100 small checks in milliseconds. There is no basis here for assigning a model speedup to a byte saved.

## Measured locally

Apple M4 Pro, Node 26.7.0 and Bun 1.4.4 (the CI version), medians in ms. The older Bun 1.3.14 on PATH stopped the original MCP benchmark on reuse of a kept app name. No results below rely on that version.

* `bench/mcp.mjs`, five fresh memory servers over stdio. Launch through initialize was 97.3 / 31.4 (Node / Bun). First trivial js including the guide took 1.84 / 1.99 more. Warm trivial was 0.119 / 0.111, warm small read 0.253 / 0.199 (30 trials). The legacy ten-call task with two synthetic 300,000-byte payloads took 2.78 / 2.81 in process, 53 backend methods vs 48 in the old report. The initial getApp already printed the tree.
* `bench/flows.mjs` uses the real MOSS MCP handler, worker, dispatch, memory Mac double and an immediately answering memory access host. One warm-up, then 15 runs, five for timer rows. Each task begins after reset. Total is the sum of request-to-parsed-reply times, including the first guide, without reset, process start or gaps between scripts. Backend counts include end-of-call cleanup. Asks are host checks, even when no new card appears. The table excludes the repeated guide from text counts.
* Baseline MOSS with access and extension on and modules off gives a full 8,242-character tool description including a 7,304-character guide at ordinary levels. Automatic gives 7,418 / 6,480. With modules on the full description was 8,172. Codex guide was 5,289. Counts are JS string lengths, not tokenizer estimates.

| Scripted task | Steps | Backend / asks | Text characters | Node ms | Bun ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Open Notes, set field, read | 3 | 15 / 3 | 470 | 0.81 | 0.87 |
| Same edit and read together | 2 | 14 / 3 | 470 | 0.62 | 0.55 |
| Same, loading for three polls | 2 | 17 / 3 | 470 | 154.4 | 153.9 |
| 1,600-node list, changed read, unchanged read | 3 | 15 / 3 | 15,769 | 48.0 | 32.1 |
| Open then 100 small reads | 101 | 505 / 101 | 15,846 | 12.3 | 9.6 |
| First screen picture, two click-and-picture calls | 3 | 16 / 5 | 0 | 3.66 | 2.75 |
| Open large tab, click a number, verify a line and close | 3 | 3 / 0 | 88,022 | 49.2 | 29.1 |
| Small tab, click, sleep 500 ms, verify and close | 4 | 4 / 0 | 896 | 503.4 | 503.9 |
| Same with selector and check in the click call | 2 | 2 / 0 | 896 | 155.3 | 155.1 |

The screen row has three 300,000-byte synthetic buffers, 1,200,000 base64 characters in all. It measures file and message handling only. The tab uses BuiltinBrowser with a synthetic DOM and JSON round trip in place of the broker. The large tab has 1,200 rows and hits the 2,000-node cap. Its ten broker requests include four complete walks sending 1,295,914 bytes of page results, two walks in the click alone. The smaller tab's result appears 120 ms after release. Selector polling took four extra broker requests. It tests presence only. Check the actual result before going on. A trivial second session submitted behind a 200 ms timer took 202.1 / 201.4 ms.

For scale, [the December 11 native run](RESULTS-cuts-2.md) ended at 615 ms for TextEdit, 872 for Calculator and 1,097 for Safari per ten calls. Those are historical M1 results. No app, real browser or display was used on this Mac. The native runner suites exercise different machines and do not give current live Mac app timings.

## What's left from the wait inventory

The renderer indexes, Spotlight cache, 5 ms initial connect poll, action resolution, keypad notification and scroll quiet period landed. The helper now waits for a key window before retrying readiness walks. The first empty web tree may still cost a 200 ms pause. Posted Mac text still has 12 ms per character in an app and 8 ms in foreground mode, including per-character Stop and person checks. A foreground click moves for 30 ms then holds at least 20 ms. The loading probe in Sky can run on **every** later read after an action, at 50 ms intervals for up to 400 ms per read plus probe time. It is not a game detector. The browser plan predates MOSS's two attaches. Extension pictures wait 50 ms for their overlay, selector waits poll every 50 ms, the built-in connection polls every 50 ms when absent. The shared evaluation queue also serializes timers.

## Ranked by potential time to finish and confidence

1. **Ask for the right evidence in the action call.** Pair one action with a fresh check, wait for a known result selector when applicable and print only relevant lines of long tab results. Opening already prints the first snapshot. A bare later `await tab.snapshot()` returns text silently. The examples above save one or two exchanges and about 348 ms of guessed sleep on this fixture. Low implementation cost. Never plan a second target from an outdated list or continue across a required question. High confidence in the scripts, unknown model uptake.
2. **For games, offer an explicit area and keep a way back to the full display.** The example window occupied 44% of the display. That leaves 56% of the pixels outside at equal density. Sharper crops can spend some of that saving. High confidence in the geometry, unknown change in model latency or accuracy. A dialog outside the area can be missed. Never infer readiness or send extra pictures. For games with an identifiable cue, a future experiment could compare explicit, bounded waits for that cue against the model's timers, scoring missed transitions and extra turns as well as time. No generic timer substitution.
3. **Avoid queueing unrelated sessions behind sleeps.** Potentially the entire remaining sleep for another bot, zero for one bot. A separate runtime was reported to cost about 10 MB and 15 ms per bot. This needs host design for speech with the person, Stop, held keys, shared input, app state and clipboard ownership. High confidence in the queue measurement, unknown concurrency in use. Proposal only.
4. **For big pages, reduce repeated work inside one read or act.** The numbered click alone took 23.8 / 14.0 ms here. Use one fresh lookup for both checks and position, keep page ordering and send back just the target. Rank each element's section once per walk. Low cost, test that the same number still names the same row and the picker rules hold. Medium confidence for real pages.
5. **For long lists, avoid comparing a snapshot with itself or formatting the same fresh tree twice.** Changed and unchanged reads took 22.3 and 13.8 ms on Node. Expect milliseconds each. Keep fresh reads, identifiers, full text, focus, bounds, truncation and diff selection identical. Low cost, high confidence with parity tests.
6. **Measure on a granted test Mac before changing typing or settling.** 100 posted characters have a nominal 0.8–1.2 s of pauses. Batching may lose characters, break shortcuts or delay interruption. Prefer direct field edits where supported. Do not remove busy checks, the scroll quiet period or evidence of readiness. No new native timing assumption.

A language rewrite, worker startup tuning, base64 tweaks and transport changes have little leverage on these tasks. Reusing an old page, tree or picture could put a click in the wrong place. Reducing the first tab's 88k text by default needs a separate design for finding omitted elements. Reducing a six-second sleep blindly is a poor trade if it costs another model turn.

## Changes measured separately

**Guide.** Full MOSS description with access and extension on and modules off, 8,242 → 7,854 characters. Its guide alone fell from 7,304 to 6,916. Codex stayed at 5,289. The advice describes the two replays above (3 → 2 and 4 → 2 calls with the same checks). Those are script comparisons, not evidence that a particular model will adopt the pattern.

**Screen area.** `node bench/area.mjs --jpeg` and `node bench/area.mjs --1x` project a generated tile pattern through the actual coordinate map. JPEG uses sips at quality 80 on synthetic pixels. PNG uses the repository encoder. These compare payloads, excluding base64. Neither the live game nor a native screen was sampled.

| Requested area | 2× display output | JPEG bytes | Addressable backing pixels out of 10,000 | 1× display output | PNG bytes |
| --- | --- | ---: | ---: | --- | ---: |
| Whole | 1512×982 | 592,543 | 2,500 | 1512×982 | 212,589 |
| 1000×650 (44%) | 1240×806 | 402,795 | 3,844 | 1000×650 | 133,446 |
| 300×180 | 600×360 | 43,243 | 10,000 | 300×180 | 31,898 |

The middle crop was 32% smaller as JPEG and 37% smaller as 1× PNG. Results depend on content and codec. In fact, encoding the sharper middle crop as PNG took 290,045 bytes, more than the original. The crop spends up to a million pixels on extra detail, within the full image dimensions, no more than the display supplies. Larger crops keep at least the original density. Mac capture selects a display-local source rectangle before encoding. Windows and X11 use device pixels. The coverage column counts which points in a central 100×100 backing-pixel patch an integer picture coordinate can reach after rounding. It measures precision only. No human or model hit rate was measured. The new guide line brings the maximum description to 8,076 characters.

A pinned rectangle is cheap and predictable. Following a moving window would need a stable window identity on every system, plus checks for disappearance, coverage, a move after the picture, display changes and approval delays. Use an attached app's window picture when possible. Keep window tracking as a separate proposal for games that move often.

**A numbered browser click.** One fresh walk now supplies both the checked row and its position, returning that row alone. Whole large-tab replay, 15 trials just before and after, Node 50.14 → 35.23 ms and Bun 29.19 → 23.00 ms. Click alone 24.62 → 9.08 and 14.05 → 5.67 ms. The two snapshots still report the same 88,022 characters in total to the script's reader. The task used 4 → 3 walks, 10 → 9 broker requests and 1,295,914 → 648,125 bytes of page results. Numbered select also requests one row. No selector, picker, file or mouse-event checks were removed.

**Page ordering.** Computing each row's section once per fresh page walk instead of climbing ancestors in every sort comparison cut the same task from 35.23 to 22.27 ms on Node and 23.00 to 16.92 ms on Bun (15 trials). Calls, text and page bytes stayed the same. A changed section is picked up on the next read.

**A fresh tree used twice.** The line map from rendering this read now serves its diff too. When the normalized lists agree we can report the current focus directly. Still three fresh memory tree reads in the 1,600-node task, 15,769 characters. Node 48.79 → 45.58 ms in total (changed read 23.79 → 20.22, unchanged 14.34 → 12.47). Bun 34.67 → 28.99 (16.05 → 12.96, 10.09 → 8.14). Each median is over 15 trials. A separate comparison against e216933 matched full text, diff and equality decision in 800 cases (50 mixed seeds × four formatting options × four pairs). No map survives the read.

## Chrome on a GitHub runner

[Run 51877888171, browser job](https://github.com/waifucave/opensky/actions/runs/51877888171/job/160390079882) compared e216933 with 43c8661 in successive launches of Chrome 159 on the same Linux runner, Node 22. BuiltinBrowser used its normal page functions through a direct DevTools pipe. A local table had 16,006 elements. Medians of ten operations after an initial read.

| Operation | Baseline ms (p90) | Changed ms (p90) | Reply bytes before → after |
| --- | ---: | ---: | ---: |
| Snapshot | 384.97 (397.14) | 167.46 (172.05) | 314,704 → 314,704 |
| Numbered click | 823.67 (855.59) | 154.21 (159.73) | 629,615 → 481 |

The page counted ten hits out of ten on each revision. Both snapshots had 92,218 characters. Two reads and a numbered click add up to about 1.59 → 0.49 seconds using these medians. That sum is an estimate. It excludes the MOSS broker, the model and navigation. Browser start was cold on the first revision and warm on the second, so it is excluded. On pages this large the browser work has much more leverage than the synthetic DOM suggests.

## Native area checks

On the [Windows runner](https://github.com/waifucave/opensky/actions/runs/51877888171/job/160390080469) the desktop proof passed 52/52. The 120×80 crop of the test window used 303 bytes vs 88,618 for the whole display. This was a mostly blank text box. The lock survived a second call, the pointer landed at the requested centre and the reset returned the whole display. The long-text and held-key Stop rows passed. The [Mac runner](https://github.com/waifucave/opensky/actions/runs/51877888171/job/160390080269) built the signed helper with the same bundle identifier and passed the configuration self-test. Real Retina capture and pointing still need a granted test Mac.

The [X11 runner](https://github.com/waifucave/opensky/actions/runs/51877888171/job/160390080314) passed 41/41 desktop rows, including a hit at the centre of the 120×80 crop, reset and both Stop rows. The crop of the text box was 245 bytes vs 27,808 for the whole display. Each runner checked a single point on one display. The multi-display and higher-density checks above use simulated geometry.

## Whole browser task and reconnect

The [second Chrome comparison](https://github.com/waifucave/opensky/actions/runs/51878648987/job/160392542660) timed a fresh snapshot, clicking its first button by number and verifying the resulting heading in a second fresh snapshot. On the same 16,006-element fixture, e216933 → a825b29 took **1,228.65 → 341.12 ms** median, 1,272.65 → 384.13 ms p90, 1,258,999 → 629,880 reply bytes. Ten of ten result changes were verified on each side. This is measured browser work over the pipe, excluding model turns. It is separate from the estimate above and the memory replay.

The [Node job on that push](https://github.com/waifucave/opensky/actions/runs/51878648987/job/160392543057) timed out waiting for a browser reconnect. The log shows where it waited, not which socket event occurred. A separate local fixture closed a new connection before its first line. On e216933 it took 10,001.5 ms from close to reporting the failure. With the close handled immediately it took 1.3 ms (one Node sample each). The result stayed unverified. A socket closed during asynchronous checks is no longer announced as connected. The deadline for a live socket, the reconnect delays and the existing tests are unchanged.

**Playwright form replay.** While checking the indexed select path I replayed a field edit and a drop-down choice using [Playwright's single evaluation argument](https://playwright.dev/docs/evaluating#evaluation-argument) and a synthetic DOM. The helpers previously expected separate arguments like those sent by the two MOSS browser attaches. Both values were wrong in the replay. Unpacking the argument restored **0/2 → 2/2** correct results with the same three page evaluations (set by selector, collect the numbered target, set at its point). This avoids a failed form step, with no measured model-time claim. The runner's Playwright row checks the values and the result of a numbered click in a real page.
