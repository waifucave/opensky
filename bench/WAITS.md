# Fixed waits in OpenSky (inventory, phase A)

Line numbers are `drivers/macos/SkyDriver.swift` and `src/` at 95618b3 (before the timing
instrumentation moved them). Classes:

- **U**: unconditional on its path, always paid.
- **P**: a poll with a cap, paid until the condition holds (the cost is the time to the event plus up to one poll interval).
- **F**: failure or timeout only.

`pump(s)` on the main thread is `RunLoop.run(mode:before:)`, which returns early when an input source fires. Its nominal value is therefore a cap. On the helper's quiet main run loop it is usually paid in full. Phase B measures it: `waitMs` and `waitCalls` in each reply's `timing`.

The browser code (`src/browser/*`) is excluded: MOSS mode refuses browser surfaces, and the browser plan is in `BROWSER.md`.

## Swift helper

| # | Where (95618b3) | Wait | Class | When it applies | Could an event replace it? |
|---|---|---|---|---|---|
| 1 | `writeAll` :57 | `usleep(1ms)` per EAGAIN | F | the socket's send buffer is full | `poll(POLLOUT)` |
| 2 | `resolve` :247, `waitForCallback` :265 | run loop in 50 ms slices, cap 5 s | P | the app is not running and is launched | already the open completion; fine |
| 3 | `waitUntilReady` :273–283 | **a full `buildTree` every 200 ms**, cap 5 s (shared with #2) | P | every launch by `ensure_app`/`tree`/actions on a closed app | `kAXWindowCreated`/`kAXFocusedWindowChanged` observer plus `cheapLoading`, not a full walk per poll |
| 4 | `waitForMenu` :714 | poll 30 ms, cap 450 ms | P | after pressing a menu bar item | `kAXMenuOpenedNotification` |
| 5 | `buildTree` :944 | `treeBudgetSeconds` 3.5 s walk budget | cap | every walk; not a wait, a ceiling | — |
| 6 | `buildTree` :1111–1117 | poll 120 ms, cap 600 ms, **plus 200 ms U** when the web tree is empty, then a second walk | P+U | browser-like app without a web area (first Safari read) | `AXLoadComplete` on the web area |
| 7 | `waitForFocused` :1293 | poll 20 ms | — | no callers (dead code) | remove |
| 8 | `waitOnStage` :1640 via `stageParkedWindow` :1871–1881 | poll 50 ms, caps 200/300/300/400 ms | P | capturing a Stage Manager strip window | window-moved notification or SCStream frame attachments (already used by LiveCapture) |
| 9 | `armUndo` :1944 | `undoDelay` 60 ms `asyncAfter` | U (off the reply path) | focus undo after AXAddToStage of a parked window | — |
| 10 | `undoStripFocusSteal` :1964 | poll 4 ms, cap 1 s | P | after a parked restore steals focus | `NSWorkspace.didActivateApplicationNotification` |
| 11 | `waitUntilCGMatchesAX` :2031–2040 | poll 20 ms, cap 1.5 s | P | unminimize with `settle`, `settle_window` | `kAXResizedNotification` / stream frame size |
| 12 | `click` :2097 | `duration` | U by request | a held click | keep |
| 13 | `insertText` :2215–2232 | poll 50 ms, cap 600 ms | P | every accessibility text insert (typeText into a field, Return in a text area) | `kAXValueChangedNotification` |
| 14 | `pressButtons` :2300 | **20 ms after every keypad button** | U | typing into Calculator-like keypads | wait on the display value instead |
| 15 | `postChunks` :2313 | **12 ms after every character** | U | text posted as key events (web fields, apps without a settable focused value, setValue's last resort) | post up to 20 UTF-16 units per event (`keyboardSetUnicodeString`), then verify once |
| 16 | `requireTextChange` :2330 | poll 50 ms, cap 600 ms | P | after #15 | value-changed notification |
| 17 | `focusWebText` :2380 | 50 ms U | U | the synthetic click used when accessibility focus did not take | `kAXFocusedUIElementChanged` |
| 18 | `focusElement` :2392 | 50 ms U | U | the paste path and keyboard focus moves, when the element was not already focused | same |
| 19 | `waitForNavigation` :2461 | poll 50 ms, cap 1.2 s | P | a URL typed into an address field | `AXLoadComplete` / title change |
| 20 | `typeText` :2544 | poll 50 ms, cap 600 ms | P | web fallback after #15 | value-changed notification |
| 21 | `pressOne` :2783 | **50 ms after each press** | U | keypad keys and Calculator's Clear/All Clear | display value change |
| 22 | `pressKeypadKey` :2871 | 20 ms | U | a keypad key from `press_key` | same |
| 23 | `waitForOwnedText` :3019–3030 | poll 50 ms caps 400 ms + 300 ms | P | the paste path | focused-element-changed notification |
| 24 | `deliverPaste` :3044 | poll 50 ms, cap 600 ms | P | rich paste, after ⌘V | value-changed notification |
| 25 | `pressKey` :3103 | `duration` | U by request | a held key | keep |
| 26 | `setValue` :3130, :3144 | 50 ms when the first read-back differs; 50 ms after posted keys | U on mismatch | set_value on fields that apply asynchronously, web fields | value-changed notification |
| 27 | `secondary` :3213, :3218 | 80 ms twice | F | the zoom fallback when AXZoomWindow fails | frame change |
| 28 | `captureIndependentWindow` :3942 | poll 4 ms, cap 12 s | P | capture fallback path | the ScreenCaptureKit completion already signals; the poll costs up to 4 ms |
| 29 | `awaitShareBox` :4003 | poll 4 ms, cap 3 s | P | joining a capture warm-up | continuation instead of a poll |
| 30 | `LiveCapture.parkedWait` :4499 | event-driven, cap 3 s | P (event) | Stage Manager unpark (frames, motion) | already events |
| 31 | `waitForStageContent` :4744 | poll 2 ms, cap 500 ms | P | a front-app getAXState that warms a capture | continuation |
| 32 | `takeStageWindows` :4755 | poll 2 ms, cap 1.5 s for `SCShareableContent` | P | **every fresh screenshot** | cache the content between captures and refresh on window-list change |
| 33 | `scrollByAccessibility` :5064 | poll 30 ms, cap 500 ms | P | every accessibility scroll | `kAXValueChanged` on the scroll bar |
| 34 | `scrollWheel` :5137 | **80 ms after the wheel event** | U | every wheel scroll (no settable scroll bar, web areas) | the scrolled element's position/value change |
| 35 | `spotlightApps` :5183 | poll 20 ms, cap 1.5 s | P | **every `list_apps`**, both `runningOnly` modes; also sky's app lookup when `lookup_running` misses | the query's finish is already the event; the cost is the query itself (measured ~120–145 ms on an M1 test Mac): cache its result for a few seconds |
| 36 | `main_actor_ping` :5363 | poll 1 ms | — | diagnostic only | — |

### Not a wait, but per-request work worth naming

- Every action (`click`, `scroll`, `type_text`, `set_value`, `select_text`, `secondary`) starts with a **full `buildTree`** to resolve its element index (SkyDriver.swift `handle`, cases at :5604–5663 in 95618b3). A click costs a tree walk of up to 1,600 nodes, inside a 3.5 s budget. Phase B's `walkMs` per click measures it.
- `trace()` (:2002) reads `ProcessInfo.processInfo.environment` twice per call, which builds a dictionary each time, even when tracing is off. It runs on every request path (`treeDone`, `getAppReturn`, `handoff`…).
- `resolve()` lists `NSWorkspace.runningApplications` on every request.

## Node side

| # | Where | Wait | Class | When | Could an event replace it? |
|---|---|---|---|---|---|
| N1 | `src/sky.mjs` :45–46, `#settle` :630–643 | one `is_loading` request, then poll 50 ms, cap 400 ms, while the app shows a loading control | P | the first read after an action on that app | a helper-side loading-finished notification; the `is_loading` request itself is one more round trip per read after an action |
| N2 | `src/backends/driver-client.mjs` :170 (`retryMs` 100) | connect poll 100 ms after a Launch Services start, cap 10 s | P | first request when the helper is not running | measured: warm start 156 ms at a 2 ms poll vs 218 ms at 100 ms (bench/helper-start.mjs) |
| N3 | `driver-client.mjs` request timeout 20 s; `repl/session.mjs` cell timeout 30 s | — | F | failures only | — |
| N4 | `src/openai/computer.mjs` :132, `sky-adapter.mjs` :12 | `wait` action, 1 s default | U by request | the OpenAI adapter's `wait` | keep |
