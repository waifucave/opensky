# Can a background press always land?

**No.** A self-drawn Qt window can take a click while completely covered and the pointer stays elsewhere. Even when the process receives the event, a view may ignore it or its window may move above the person's work. For BlueStacks Air on macOS 27, a dependable Mac-side substitute for the real mouse has **not** been established.

## In the product since 2027-01-02

The caller can have one click or drag go out by route F: `{ asActive: true }` ([README](../../README.md#as-to-the-active-app)). It is off by default, never a fallback and never a second press, so the production decision below still holds for every press that doesn't ask for it. Measured with the helper itself, by [scripts/as-active/run.mjs](../../scripts/as-active/run.mjs):

[Run on 0d46c24](https://github.com/waifucave/opensky/actions/runs/53309363328). A window that draws itself lay behind a person's window, beside it and wholly covered. Its left half takes a press only while its app is active and its window has the keys. A letter was typed into the person's window every 40 ms all the while, in the middle of the presses too. For each system 400 clicks, 100 drags and 20 clicks held for 0.4 s went out as to the active app, and 80 clicks and 20 drags the ordinary way.

| | macOS 26.7.3, ordinary | macOS 26.7.3, as to the active app | macOS 27.0.1, ordinary | macOS 27.0.1, as to the active app |
|---|---|---|---|---|
| Arrived | 100 of 100 | 520 of 520 | 100 of 100 | 520 of 520 |
| Taken by the left half | 0 of 50 | 260 of 260 | 0 of 50 | 260 of 260 |
| Taken by the right half, a plain view that accepts no first press | 0 of 50 | 0 of 260 | 0 of 50 | 0 of 260 |
| Told that it is active, pressed, let go, told that it is over, in this order | | 520 of 520 | | 520 of 520 |
| The person's window lost the front or the keys, the pointer moved | 0 | 0 | 0 | 0 |
| Letters that reached the person's window, and the app | 286 of 286, 0 | 2,862 of 2,862, 0 | 237 of 237, 0 | 2,891 of 2,891, 0 |
| The app's window came above the person's | 99 | 0 | 0 | 0 |
| A click: told active for, and the whole act, middle | | 137 to 149 ms, 336 to 358 ms | | 137 to 150 ms, 342 to 353 ms |

The runners are slow at short waits: the ones asked for add up to 45 ms while it is told active and 160 ms in all. In a Qt window an item that draws itself and a native child view took 30 of 30 each on both systems. The guard: an app that comes to the front when it is pressed had it for up to 111 ms in ten presses on each system, and one that takes the keyboard with a panel for up to 89 ms. All forty were given back, and all forty were told. 0 and 6 letters of the typing went to the app in these. A press that failed its check after the first notice (five on each system), and Stop in a held click and in a drag, all ended with the second notice. A minimized window got nothing.

- **The order matters.** With the second notice sent straight after the release 7 of 260 presses on macOS 27 didn't come in order in [the first run](https://github.com/waifucave/opensky/actions/runs/53303949074): told, pressed, let go, told that it is over. With 20 ms in between all 4,160 of four later runs did, on both systems.
- **A plain view of macOS is no receiver for it.** One that doesn't accept the first press decides before its window gets the keys, and took none. A view that looks for itself, in AppKit or Qt, finds its app active and its window with the keys.
- **Scrolling isn't offered.** It was not measured, and a wheel reaches a window without its app being active.
- **The person goes to the app in the middle of it.** Told that it is no longer active then, it stayed in front without the keys. It isn't told so any more where the person went there.
- **What it costs the person** in an app that comes forward or takes the keyboard with a panel when it is pressed: with a letter every 40 ms, one letter in some of the presses went to that app before the person had their window back. Keeping those would take reading the person's keys, which OpenSky doesn't do.

### One press on the real app, with the normal tool

Prepared, not run. It takes the owner's yes, and is for an app that draws its own window, such as BlueStacks, with its window open (not minimized, not hidden) behind an ordinary app that is in front. On the app's screen there has to be a place where a press does one harmless thing that is seen at once and stays, such as a button that opens a menu. The agent gets this text:

> In the app BlueStacks, make exactly one press, as follows, and nothing else there. The app has to stay behind the window I am working in.
> 1. Run `const app = await cua.getApp("BlueStacks"); await app.getScreenshot();` and find the button [the button] in the picture. If it isn't there, or a question, a password or a payment shows, stop and say so.
> 2. Run this once, with the button's place for X and Y: `await app.click([X, Y], { asActive: true }); await new Promise((done) => setTimeout(done, 1500)); await app.getScreenshot();`
> 3. Press nothing again, whatever the picture shows. Don't attach the window, and use no other way. Tell me the words that came back for the press, word for word, and whether the button did what it does.

| The words | The picture after it | What it means |
|---|---|---|
| "sent as to the active app", with any words after it | the button did it | This app takes presses this way. |
| "sent as to the active app" | as before | This app didn't take it this way in this state. The real mouse (`cua.screen.attach`) is what is left. |
| "was in front already" | any | No trial: another app has to be in front. |
| "came forward or took the keyboard by itself" | any | As above for the press. Besides, this app disturbs the person when it is pressed. |
| "is in front now" | any | The person clicked it meanwhile: no trial. |
| "Nothing was pressed", "The window changed", "typing" | as before | No press was made. The words say why. |

One press settles whether this version took that press in that state. It is no measure of how often.

## Decision by receiver

| Receiver | Judgment | Reason |
|---|---|---|
| This Qt 6.7.2 child using event coordinates | RELIABLE WITH LIMITS | An unminimized drawing can receive exact pairs. Check window order separately from activation. This does not certify every Qt container. |
| Listener using the app's local NSEvent monitor or PID tap | RELIABLE WITH LIMITS | Both can see addressed events even when the drawing takes none. An observer is not the final control. |
| Receiver insisting on AppKit active/key flags | RELIABLE WITH LIMITS | The focus notification can change those flags on this fixture. It does not give a different application actual frontmost status. App-specific activation handlers and private API changes remain risks. |
| Receiver demanding true foreground status, the physical pointer at the target, hardware button state or a real tracking-area crossing | NOT | These posts cannot guarantee those conditions while preserving the person's desktop. |
| Minimized Qt child | NOT | The native events and the child callbacks disagree. The production driver refuses this state. |
| GameController or raw device consumer | NOT | No reliable route established. No connected game mouse was proven. A per-process event is no guarantee of device input. |
| BlueStacks Air, Mac mouse path | NOT | No receiver-side evidence identifies a reliable alternative. A foreground real click changes several variables together. |
| Android guest via a functioning, authorized ADB bridge | RELIABLE WITH LIMITS | Documented input mechanism for the foreground Android display. Air compatibility and timing remain untested. |

**What most likely differs in Air.** Given the reported failure and the success of ordinary Qt event coordinates, investigate the emulator's native-to-guest handoff first. An active/key check or a separate read of the cursor or button state would explain the symptom. A different native child, viewport mapping, graphics/input backend or guest policy could also explain it. Neither Qt's version nor lack of AX buttons identifies which. No BlueStacks binaries were inspected.

**Production decision (for a press that doesn't ask for anything else).** No fallback added. The existing transport already reaches the unminimized fixture. There is no pre-press signal identifying an app that rejects it but accepts another safe route. An activation notice is not harmless by contract. A silent result cannot distinguish a dropped press from a successful press with no immediate visible effect. A second post could act twice. Any future exception needs receiver evidence for a specific app, version and state, one route chosen before down, symbol checks before use, matched release, and the same person, Stop, permission, password and window checks.

## Runner results

The first [run on ff141ee](https://github.com/waifucave/opensky/actions/runs/53179597629) exposed an important distinction. On [26.7.3 (25G342)](https://github.com/waifucave/opensky/actions/runs/53179597629/job/164680045407) the first CG series in each same-Space placement had 200/200 exact pairs and 200/200 letters but the target rose above the typing window. Fourteen subsequent series failed the start-order condition. That job correctly ended red. Those first series are **not** treated as 200 independent background trials. On [27.0.1 (26A434)](https://github.com/waifucave/opensky/actions/runs/53179597629/job/164680045575) all 32 series ran, with no sampled raise, 200/200 pairs per unminimized cell and 0/200 per minimized cell. Neither result is pooled with the revised run below.

The [revised run, a83039d](https://github.com/waifucave/opensky/actions/runs/53181027394) passed both jobs and the syntax check for the manual script. Each same-Space trial now starts with the typing window verified above the target. Each row is 200 separate requested presses. Success of the workflow means all rows ran. The numbers decide whether the route worked.

**Main finding.** On macOS 26.7.3 with no activation notice, the drawing rose above the typing window in 1,599 of 1,600 visible or covered trials sampled during the gesture. That includes 200/200 covered presses with today's CG route. It could obscure the person's work without taking the keyboard. With the notice, the same count was 0/1,600. On macOS 27.0.1 all 3,200 same-Space trials had zero observed raises. Changing only CG to SL never improved the count of exact pairs. This is a difference between two hosted environments, not proof of an OS change.

Across both runners, the PID tap and local monitor each saw 12,800 downs on 12,800 requests. All local downs named the intended window. The unminimized drawing got 9,600 ordered pairs at exactly the intended local and global locations. Of the 3,200 minimized presses, zero reached it. There were no double-click callbacks or extra downs. No other-Space or minimized target appeared on the typing desktop.

- Every row delivered the exact 200-character string. Zero target key downs, observed front PID changes, typing-window key losses, resign notifications or pointer changes. All rows ended inactive and non-key at the target, with stable window, child origin, Space and minimized flags. This measures a simulated typist.
- Neither QCursor nor NSEvent matched the requested point on **any** of the 9,600 Qt downs. Neither HID nor combined-session state reported the left button held there. Example from both CG visible rows — local (12,16) at screen (112,156), both cursor reads (10,10). A global monitor counted zero downs as expected. GameController had no usable mouse observer on either runner. No direct physical IOHID stream was measured.
- Every raw down had NSEvent number 0, subtype 0 and click count 1. Down timestamps increased within each row. The first CG visible event had window location (32,184) on both systems. Its time was 62.776365 seconds on 26 and 97.261557041 on 27. With F the app was active at the local monitor but the event window was **not yet key** there. By the unminimized Qt press callback both were true on all 4,800 F downs. Thus a key check in a local monitor and one in the drawing can give opposite answers. The notice returned no reported error. There was no actual transfer of front PID.
- **CG** is today's pair, **SL** changes the posting function, **M** adds a move and **F** adds a temporary activation notice. The columns count events or trials, not percentages. Active/key are sampled on Qt down. Above before/any counts trials with the target above the typing window just before down and at any sampled point in the gesture. Letters/leaked counts received text characters and target key downs. Move/enter are local AppKit events. See the method below for placement and sampling limits.

### [macOS 26.7.3 (25G342)](https://github.com/waifucave/opensky/actions/runs/53181027394/job/164684555905)

| Placement | Route | PID tap / local | Qt down / up | Exact pairs | Extra / wrong | Active / key | Above before / any | Letters / leaked | Move / enter |
|---|---|---|---|---|---|---|---|---|---|
| visible | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/199 | 200/0 | 0/0 |
| visible | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 0/0 |
| visible | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 200/0 |
| visible | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 200/0 |
| visible | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| visible | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| visible | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| visible | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| covered | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 0/0 |
| covered | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 0/0 |
| covered | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 200/0 |
| covered | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/200 | 200/0 | 200/0 |
| covered | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| covered | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| covered | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| covered | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| mini | CG | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | SL | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | CG M | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | SL M | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | CG F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | SL F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | CG M F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | SL M F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| space | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| space | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| space | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| space | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| space | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |

### [macOS 27.0.1 (26A434)](https://github.com/waifucave/opensky/actions/runs/53181027394/job/164684556131)

| Placement | Route | PID tap / local | Qt down / up | Exact pairs | Extra / wrong | Active / key | Above before / any | Letters / leaked | Move / enter |
|---|---|---|---|---|---|---|---|---|---|
| visible | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| visible | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| visible | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| visible | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| visible | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| visible | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| visible | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| visible | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| covered | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| covered | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| covered | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| covered | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| covered | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| covered | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| covered | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| covered | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| mini | CG | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | SL | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | CG M | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | SL M | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | CG F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | SL F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| mini | CG M F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| mini | SL M F | 200/200 | 0/0 | 0 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | CG | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| space | SL | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 0/0 |
| space | CG M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | SL M | 200/200 | 200/200 | 200 | 0/0 | 0/0 | 0/0 | 200/0 | 200/0 |
| space | CG F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| space | SL F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 0/0 |
| space | CG M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |
| space | SL M F | 200/200 | 200/200 | 200 | 0/0 | 200/200 | 0/0 | 200/0 | 200/0 |

## How to read the measurement

[Workflow](../../.github/workflows/background-click.yml) · [sender and observers](../../scripts/background-click/probe.m) · [Qt receiver](../../scripts/background-click/target.py) · [runner](../../scripts/background-click/measure.py)

A fresh GitHub-hosted desktop runs PySide 6.7.2. The workflow relies on existing runner permissions and checks posting access. It does not edit TCC. A raster QWindow paints a native child view in another QWindow. It has no buttons. This tests view dispatch, not the Metal renderer or a VM. One instrumented handler evaluates the alternative acceptance conditions on identical presses. The other process runs an AppKit text field.

- CG matches the attached driver's posted **mouse pair** at [the base revision](https://github.com/waifucave/opensky/blob/bd5add52eb6ed960ba6de7921daa90179dd3f271/drivers/macos/SkyDriver.swift#L1845-L1862). Private source state, global point, click count one, field 51, both window-under-pointer fields, and CGEventSetWindowLocation relative to the CG frame. SL changes just the post to SLEventPostToPid. No dual posting or retry. A missing symbol skips the affected route and makes the matrix incomplete.
- M adds a routed move 12 ms ahead. The receiver counts native entries separately. We don't fabricate an AppKit tracking number. F posts a target-only activation notice, allows 25 ms, observes actual active and key state on receipt, then posts deactivation after the pair and allows 15 ms. These are requested delays, not timing guarantees. No order-front call or extra make-key mouse pair in the test. A focus attempt counts as effective only where the receiver actually reports focus.
- Each cell uses 200 distinct child-local points in a permuted 20×10 grid, from (12,16) to (259,160). Exact pairs require one down and one up per requested point. The log separately checks sequence, screen coordinates, doubles, extra downs and downs outside the grid. It includes first and last raw down samples in the order type, window, local x/y (AppKit origin), event number, subtype, click count, timestamp in seconds, active, key. QT and NS cursor matches compare independently polled locations against the delivered global point. HID and combined-session button state are sampled at the Qt down callback. A fleeting transition between samples can be missed.
- The front text field receives a plain synthetic A key via the **session**, just before each pair, only with the typing fixture front, active and editing. Check both the resulting text and target key leaks. The runner samples pointer, front PID, key/active and window order before and after each pair, after deactivation for F, and at row end, and observes resign notifications. Even a clean result cannot exclude shorter transitions, other keys, hardware typing or a different IME. This is intentionally a transport stress test. Real OpenSky checks window identity and sheet, prioritizes the person and Stop, waits for typing pauses (300 ms, then 800 ms in the same gap), and refuses a minimized target. Those rules remain unchanged.
- Visible means the drawing is separate from the front typing window. Covered means its entire surface lies underneath. For another Space the typing app enters native full screen and the target must report off the active Space and absent from the onscreen stack. For minimized the target must report miniaturized and absent. We don't infer either from a missing image. For the two same-Space cases only, the fixture puts the typing window back above the drawing **between** trials if necessary. A raise during a trial stays recorded even when the typing app remains active. A hardware observer with no registered mouse or an unavailable tap is unknown, never a successful zero.

## What receives the press

1. A device normally reaches I/O Kit, WindowServer and the target process's run loop. WindowServer annotates and routes Quartz events. A process-targeted post starts further along that path. Apple's [CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent) exposes PID posting and taps but gives the sender no acknowledgment from a view. SkyLight's private interfaces have no supported delivery contract. In particular, a symbol resolving tells us nothing about acceptance.
2. AppKit dispatches an NSEvent through NSApplication and NSWindow, hit testing to find a view. Being the front process, being the key window, having a first responder and being above another window are distinct. A view can decline [the first press while inactive](https://developer.apple.com/documentation/appkit/nsview/acceptsfirstmouse%28for%3A%29). A local monitor can see an event before dispatch to a view. A global monitor sees events for **other** apps. It is not a second confirmation channel for the target. See Apple's [event architecture](https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/EventOverview/EventArchitecture/EventArchitecture.html) and [monitor scope](https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/EventOverview/MonitoringEvents/MonitoringEvents.html).
3. In Qt 6.7.2, [QNSWindow](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnswindow.mm#L280-L330) calls through to AppKit and treats title/frame events specially. [QNSView](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnsview_mouse.mm#L246-L390) accepts first mouse for a live input-enabled view. It reads the real mouse there but doesn't condition the YES on its position. For a finite event position it converts locationInWindow through the event's window to the screen, then to [view and Qt screen points](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnsview.mm#L340-L365). Missing event or NaN coordinates fall back to the real mouse. Input transparency, masks, text composition and Control-click remapping matter. The view tracks buttons and accepted downs for drags and releases.
4. [Mouse handling](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnsview_mouse.mm#L90-L127) converts seconds to milliseconds, maps buttons and modifiers and sends Qt the event coordinates. No ordinary-down test for active app, key window, prior entry, event number or a special mouse subtype appears there. The [tablet path](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnsview_tablet.mm#L20-L28) can consume a tablet subtype. [QGuiApplication](https://github.com/qt/qtbase/blob/v6.7.2/src/gui/kernel/qguiapplication.cpp#L2055-L2110) considers distance, time and previous button for double clicks. Setting click count to one alone does not ensure two nearby rapid presses stay independent.
5. [Tracking](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qnsview_mouse.mm#L218-L245) uses an always-active area in the visible rect and a separate move/entry helper. A posted move need not generate a real tracking-area crossing. [QCocoaWindow](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qcocoawindow.mm#L1142-L1180) reports focus on key changes subject to first responder and popup checks. A guest input bridge can demand more. [QCocoaCursor](https://github.com/qt/qtbase/blob/v6.7.2/src/plugins/platforms/cocoa/qcocoacursor.mm#L44-L50) gets the global position from NSEvent.mouseLocation. No event-local field can make a stationary pointer match arbitrary points.

Qt source inspected under the published commercial/LGPLv3/GPL alternatives. No Qt or GPL code was copied.

## Other implementations and evidence

- [yabai](https://github.com/asmvik/yabai/blob/master/src/window_manager.c#L1157-L1203) (MIT) separates focus records from raising. Read the actual branches. Its same-process handling and its call to a front-process function are important differences from merely notifying one background app. A window manager intentionally transfers focus.
- [Cua's write-up](https://github.com/trycua/cua/blob/main/blog/inside-macos-window-internals.md) describes better Chromium results with SkyLight and focus records. Its proposed internal filtering mechanism is a hypothesis. The [Rust mouse code](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/platform-macos/src/input/mouse.rs) has a single-route selector, a public fallback and separate Chromium preparation including an off-screen pair. Its [SkyLight bindings](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/platform-macos/src/input/skylight.rs) document the function signatures and activation record format (MIT). We test only the target activation/deactivation notification. Sending fake clicks as a primer or defocusing the typist would change the experiment. No event authentication manipulation.
- [Cua issue 2874](https://github.com/trycua/cua/issues/2874) reports duplicate mouse transitions when both posts are used. [Agent Device's results](https://github.com/callstack/agent-device/issues/3213) (MIT project, macOS 26.6.2) cover AppKit, SwiftUI and WebKit, including failure of a button with both routes. Neither is evidence about the Android guest. A visual change could be a clock. No change could be a delayed or invisible action. Never retry a press on that evidence.

## Android route — documents only

The Android guest must be awake with the intended app foremost **inside Android**. ADB shell input addresses that display's input dispatcher. It cannot operate the Mac toolbar, a background Android activity by package name, or guarantee a game accepts synthetic touch. Host occlusion need not matter unless the emulator suspends the guest, throttles it, changes resolution or disconnects.

- Use only an owner-enabled instance and the exact loopback port it shows. An [Air report and support discussion](https://www.reddit.com/r/BlueStacks/comments/1t66dya/bluestacks_air_on_macos_adb_shows_device_briefly/) describes 5555, two serials and a disconnect on shell use. That is a report, no universal port or reliability guarantee. [BlueStacks Desktop for Mac](https://support.bluestacks.com/hc/en-us/articles/50334359047949-BlueStacks-Desktop-on-Mac) is a different product. I found no Air-specific vendor guarantee of the listener binding, authentication, availability or latency.
- After human approval, the documented shape is `adb connect 127.0.0.1:PORT`, verify the exact instance with `adb devices -l`, then always select it with `adb -s SERIAL shell input ...`. Never choose the first device or silently fall back to another serial. Check the foreground guest and current display before each action. Stop for any human activity, prompt, credentials, security UI, disconnect or uncertain outcome. ADB cannot replace OpenSky's app permissions and safety checks.
- [AOSP Android 13 InputShellCommand](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-13.0.0_r1/services/core/java/com/android/server/input/InputShellCommand.java#L270-L398) (Apache-2.0) implements `tap X Y` as one touch down/up at the same coordinate and uptime, `swipe X1 Y1 X2 Y2 MS` as a single interpolated gesture (default 300 ms), and `text hello%sworld` via virtual key events with a space substitution. Text needs a focused editable field and a representable character map. Arbitrary Unicode, multitouch and frame timing are not promised. Never interpolate untrusted text into shell syntax. No fixed tap hold does **not** mean zero latency. Include client, transport, shell startup, dispatch, frame and observation time. No Air timing was measured or defensible millisecond SLA found. Measure command-to-visible-feedback median and tail on a test pad before relying on speed.
- Map the current Android **display** rectangle in the exact picture used for pointing. Exclude Mac chrome, emulator toolbar and letterbox bars. Include Android system bars if they are in the full display. Use the guest's oriented display pixels, accounting for resolution overrides and rotation. For an upright rectangle `(L,T,W,H)` and display `(D,E)`, reject points outside the half-open rectangle, then use `floor((x-L)*D/W), floor((y-T)*E/H)`. Example: the center of a 960×540 viewport at (20,60), picture point (500,330), is (960,540) on 1920×1080. A picture pixel spans two guest pixels here. Use pixel centers for sampled pixels. Invert any additional rotation or crop first. Never apply Retina scaling twice. Recalibrate on resize and check multiple known points. Correct arithmetic cannot validate stale imagery.
- [Android's ADB guide](https://developer.android.com/tools/adb) distinguishes the host server (normally 5037) from guest endpoints. A local listener can be reached by other local software with socket access, including other accounts where permitted. An authorized host server may accept other local clients. Non-loopback binding or forwarding may expose the endpoint to reachable peers. Connecting to localhost alone does not prove the listener is loopback-only. ADB grants powerful shell, install and data operations. Never expose it to a network, assume authentication, or automate consent. Disable it in the emulator when done. Disconnecting a client alone need not close the listener.
- The Android SDK emulator uses paired console/ADB ports and emulator serials. Another vendor may use a different bridge. A physical phone has its own display and debugging consent, typically unlocked USB authorization or Android 11+ wireless pairing. [AOSP's wireless design](https://android.googlesource.com/platform/packages/modules/adb/+/HEAD/docs/dev/adb_wifi.md) distinguishes paired TLS from legacy unencrypted TCP. No device, port or setting was queried here.

## One ordinary press on the real app, only after the owner's yes

Use [one-press.mjs](one-press.mjs) with an already authorized, matching OpenSky Helper app executable. No run on the owner's Mac was performed. Have the owner pause other bots and put an inert touch counter or disposable drawing pad in the Android foreground, with BlueStacks behind an ordinary Mac app. Verify one empty target area where **any** tap is harmless, no modal, fields, security or permission UI. Use the exact running bundle ID, process ID, window number and full frame size from the current window record. X and Y are points from the upper left of that **whole window**, including chrome. Do not use Android coordinates here. Without a verified safe pad, stop.

```sh
OWNER_APPROVED_ONE_TEST_PAD=yes node docs/research/one-press.mjs "$HELPER" "$BUNDLE" "$PID" "$WINDOW" "$WIDTH" "$HEIGHT" "$X" "$Y"
```

This tests the current OpenSky route. One attached left-click request via stdio, no reconnect, no second press, no capture, no deliberate activation or pointer movement. The script checks grants without prompting, the login, app, window, idle time, prompts and typing, supplies an empty-sheet window reference and leaves the helper's final checks in place. Failed preconditions mean no request. The helper can choose AX before posting. Check the printed addresses for exactly types 1 and 2 at the intended window. An address trace describes what was prepared, never what Android accepted. A missing trace or lost reply is inconclusive. Do not repeat.

The helper watches for self-activation and can restore the prior app. The script checks the final pointer and front PID and reports helper restoration. No sender can promise a third-party window will never activate or warp the pointer itself. If even a momentary change is unacceptable, don't run this live. Inspect the guest counter, coordinate and focus afterwards. One mark settles whether this build accepted that one request in that state. It cannot establish reliability or identify the hidden input check. Distinguishing an AppKit drop from emulator filtering or guest rejection would require instrumentation supplied by the vendor or an authorized guest test app.
