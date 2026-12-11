# Speed cuts, second round: results on real apps

Measured on a test Mac (Apple M1), 2026-12-11 between 15:47 and 15:58Z, with the granted dev helper rebuilt for each side. Node 25 ran `bench/phase-b.mjs` on Calculator, TextEdit and the ~10,000-element Safari page. Medians are in ms: N=10 per call, N=5 for the 10-step task.

- **Base:** main 0a8ceb4.
- **Head:** this branch's head, five cuts:
  1. a read waits for a window that has not appeared yet;
  2. less helper-own work;
  3. no walk before an action;
  4. settles that end on the change;
  5. the app lookup and the batched URL read.

Load average was 1.3–3 during run 1. Run 2 (base, then head) came right after, at load 5–10, and did not include Calculator (see "Not measured").

## Per call

Each cell is base → head, from run 1.

| App · call | total | (a) JS | (b) helper own | (c) AX calls | (c) waits |
|---|---|---|---|---|---|
| Calculator · read | 244 → 100 | 6 → 6 | 135 → 38 | 93 → 52 | 0 → 0 |
| Calculator · click | 100 → 55 | 2 → 1 | 23 → 13 | 73 → 38 | 0 → 0 |
| Calculator · type "12+30=" | 282 → 99 | 1 → 1 | 30 → 17 | 122 → 77 | 126 → 3 |
| Calculator · scroll | 181 → 98 | 2 → 1 | 53 → 14 | 43 → 1 | 81 → 81 |
| TextEdit · read | 121 → 76 | 2 → 2 | 71 → 23 | 45 → 49 | 0 → 0 |
| TextEdit · click | 54 → 15 | 1 → 1 | 20 → 11 | 32 → 2 | 0 → 0 |
| TextEdit · type a line | 50 → 40 | 1 → 1 | 21 → 13 | 27 → 25 | 0 → 0 |
| TextEdit · scroll | 42 → 17 | 1 → 1 | 22 → 13 | 18 → 2 | 0 → 0 |
| Safari · read | 274 → 164 | 36 → 32 | 93 → 25 | 137 → 102 | 0 → 0 |
| Safari · click a link | 160 → 7 | 1 → 1 | 34 → 5 | 122 → 1 | 0 → 0 |
| Safari · scroll | 204 → 29 | 1 → 1 | 36 → 7 | 135 → 14 | 31 → 6 |

Run 2 agrees within 1–8 ms on every TextEdit and Safari row. For example, Safari click was 169 → 9 and TextEdit read 124 → 79.

## The 10-step task

| | total | (a) JS | (b) helper own | (c) AX | (c) waits | (c) capture |
|---|---|---|---|---|---|---|
| Calculator | 1,767 → 840 | 36 → 31 | 672 → 212 | 703 → 404 | 208 → 84 | 138 → 95 |
| TextEdit | 1,055 → 593 | 24 → 24 | 518 → 186 | 413 → 278 | 0 → 0 | 95 → 93 |
| Safari | 2,134 → 1,046 | 198 → 165 | 569 → 156 | 1,158 → 542 | 31 → 6 | 140 → 141 |

## Which cut moved what

- **Helper's own work (b).** A `sample` of the helper during 250 back-to-back Calculator reads put about a fifth of each read in `resolve()`. It asked every running app `isTerminated`, and each ask is a synchronous Launch Services round trip. The fix asks only the matching app.
  - The once-per-node environment reads (`axDumpEnabled`), visible in the base profile, are gone.
  - The profile does not single out the other cuts (the one-window record, trace formatting); their share is not measured separately.
- **Accessibility calls on a read (c).** Role description, input labels and the document URL now come in the batched read. Calculator's read went from 93 to 52 ms of AX time. TextEdit's read did not move (45 → 49); the profile was not taken on TextEdit, so why is not known.
- **Accessibility calls on an action (c).** No walk before an action: Safari click 122 → 1, TextEdit click 32 → 2. Calculator's click and type still spend 38 and 77 ms, now in the press itself and the keypad lookup.
- **Waits (c).**
  - Calculator typing went from 126 to 3 ms: each press's settle ends on the display's value-changed notification.
  - Safari's scroll poll went from 31 to 6 ms.
  - The wheel scroll over Calculator's keypad stays at 81 ms. Nothing there can scroll, so no signal ever comes, and the old wait remains the cap.

## Correctness

- **Replies equal the base helper's.** A read of a TextEdit document and of a freshly launched Calculator was compared with sorted keys and timing dropped. Only `pid` differed, because each side launched its own app. A third comparison in run 2 differed in Calculator's node count, 40 against 43. There, the head side read a Calculator instance that still showed an earlier calculation. That is a state difference, not a reply difference.
- **Live rows (a live-row script run on that test Mac):**
  - Base: 5 of 12 passed. Seven TextEdit rows failed after `open -g`. The first failed with `no_window: No key window for TextEdit`, and the rest followed from it.
  - Head: 12 of 12 passed in each of the three runs. These include "TextEdit: the state read has the document's text and a window picture", "Calculator: 7+2= by type_text shows 9" and "the front app is the same as at the start".
- **Self-test:** `OPENSKY_SELF_TEST=1` passed 12 of 12. `npm test` passed 139 with 2 skipped; `bun test test/` had 0 failures.

## Not measured

- **Bun:** no phase-B run under Bun on these builds.
- **Calculator in run 2:** phase B skipped Calculator because an instance started during the run's comparison step was still open. Its numbers here are from run 1 only.
- **The window wait:** its time on the live row was not separated out. The row only shows that the read now succeeds.
- **Finder:** not run.

## After review fixes (same test Mac, 16:04Z)

- **A scroll ends when the position holds still, not at its first change.** It ends once the value has moved and then stayed unchanged for 34 ms, which is two frames at 60 Hz, or at the old cap. Rows on Safari's big page: after six scrolls, the scroll bar read at once equaled the one read 500 ms later, 6 of 6.
  - The cost is the quiet period. Safari scroll is now 29 → 64 ms total (waits 6 → 40); base was 204.
  - Other rows are unchanged within noise. Calculator click is 52, type 98, scroll 99. TextEdit click is 15. Safari click is 9.
  - 10-step task: Calculator 872, TextEdit 615, Safari 1,097.
- **A parked TextEdit window** (minimized into the Stage Manager strip) was read with its text and a picture. The window's own record was found every time: the whole-list fallback was not needed.
- The live-row script passed 12 of 12 again.
