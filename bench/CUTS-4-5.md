# Cuts 4 and 5: prepared, waiting for phase B

Neither can be proven without real apps on a screen. Both change what the helper does around an
action, so they are measured against phase B's rows (`bench/phase-b.mjs`): `walkMs`,
`walkNodes`, `waitMs` and `waitCalls` per click, type and scroll, before and after.

## Cut 4: no full tree walk before each action

**Now.** `click`, `scroll`, `type_text`, `set_value`, `select_text` and `secondary` each start with `try buildTree(app)` (the `handle` cases). This is a full window walk of up to 1,600 nodes in a 3.5 s budget, done only to turn `elementIndex` into an `AXUIElement`. Sky has just read the same window, and `publishTree` has already kept the elements of that read (`publishedByPid`).

**Proposal.**
1. Resolve the index from the published elements of the last `tree` reply for that pid, when that reply is the one sky's index came from. Sky would send the tree's generation with the action; the helper keeps one generation per pid.
2. Before acting, check the element is still alive and still the same element: one `AXUIElementCopyAttributeValue(AXRole)` call, compared with the published role, name, identifier and subrole. On any mismatch, or for a point click with no index, fall back to today's `buildTree`.
3. Keep the walk where its result is used for more than the index: `typeText`'s `pressButtons(tree, …)` keypad map, the window frame for point clicks (`tree.window`), and scroll's `enclosingScrollArea`. Those need the window element and frame, which a single `focusedWindow` and `axFrame` read can supply without walking the tree.

**What it must not change.** The reply, the element acted on, and the refusal when the index is stale. A stale index must still fail or fall back; it must never act on a different element.

**Phase B measures:** click, type and scroll rows, `walkMs` before (expected ≈ the read's `walkMs`) and after (expected ~0, with one `axCalls` for the liveness check), plus the 10-step task total.

## Cut 5: fixed waits on hot paths (WAITS.md #14, #15, #21, #34)

| # | Now | Proposal | Must keep |
|---|---|---|---|
| 15 `postChunks` | 12 ms after every posted character | post up to 20 UTF-16 units per event with `keyboardSetUnicodeString`, then the existing `requireTextChange` check once | the same text in the target, in order; Return and newlines still as key 36 |
| 34 `scrollWheel` | 80 ms after every wheel event | return once the scrolled element's position or scroll value changes, polled every 10 ms, capped at today's 80 ms | the next read sees the scrolled content |
| 21 `pressOne` | 50 ms after each keypad press | wait for the keypad display value to change, every 10 ms, cap 50 ms | Calculator's Clear/All Clear sequence still clears `7+` completely |
| 14 `pressButtons` | 20 ms after each keypad button | the same display-change wait, cap 20 ms | digits are not dropped or reordered |

Each is a poll with today's value as its cap, so the worst case is unchanged and the usual case ends at the event. Phase B gives `waitMs` per action before and after. Each cut is checked by its correctness row: the typed text is present, the scroll moved, the display shows the expected value.
