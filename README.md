<p align="center"><img src="assets/logo/opensky.png" width="128" alt="OpenSky's logo: an arrow of blue glass on a sky"></p>

# opensky

OpenSky is a computer-use library for agent hosts. Its main API is a `sky` object driven from a persistent JavaScript REPL, which OpenSky serves over MCP to two hosts: MOSS, and Codex as a plugin. The same methods run on macOS, Windows, Linux, and a local browser. A second adapter takes actions in the common computer-tool format and runs them on the same machinery.

On a Mac, **OpenSky Helper** is the app that holds the Accessibility and Screen Recording permissions.

## Install

Node 22 or newer.

```bash
npm install
npx playwright install chromium-headless-shell
```

Playwright's headless Chromium is a separate download from the `chromium` browser package. `browsers.get("chromium")` and the browser tests need that shell.

Linux also needs `python3`, `python3-gi`, `gir1.2-atspi-2.0`, `gir1.2-gtk-3.0`, `xdotool`, `xclip`, `libxss1` and `libxcomposite1`. In a Wayland session, also one that runs X11 programs beside its own, pointing, free typing and pictures end with a plain error. Reading an app and acting through its accessibility interface work there; `test/wayland.test.mjs` runs that with Mousepad under Weston on GitHub's runner. No GNOME or KDE session was run.

Windows needs nothing beyond Windows PowerShell 5.1, which compiles the driver (`drivers/windows/driver.cs`) when it starts. The first start since the computer was turned on takes several seconds and the next about one, so one is made ahead when a host first asks for the tools; it ends again if no call needed it meanwhile. On every system a driver's start has a limit of its own, 60 seconds, and doesn't count against the time of the `js` call that waits for it. `scripts/windows-start/first-call.mjs` measures it.

Where apps can't be used (a missing package, no desktop, PowerShell not allowed to start the driver), a call on an app says why in one line and nothing is done; browser tabs go on. It is asked again with each call, so nothing has to be restarted once it is put right. On Linux a host that runs as a service of the person's own needs no names of the desktop in its environment: the driver asks the person's service manager (`systemctl --user show-environment`) for them, also when the desktop starts later.

macOS builds the helper as its own app, **OpenSky Helper.app**:

```bash
npm run build:helper                 # build/OpenSky Helper.app, ad-hoc signed, hardened runtime
npm run build:helper -- --dev        # com.waifucave.opensky.helper.dev, "OpenSky Helper Dev"
npm run build:helper -- --out <dir> --sign "<identity>" --keychain <file>
npm run build:helper -- --bundle-id <id> --name "<name>"   # a test build with permissions of its own
```

Its icon is `assets/logo/helper.icns`. The logo is painted by `assets/logo/drawing.mjs`; `node assets/logo/make.mjs` makes the pictures and the icon from it, and `--check` (a test runs it too) says whether they are still the drawing's. `assets/logo/social.png` is the picture for the repository's preview, which is set by hand in GitHub's settings.

The bundle id is `com.waifucave.opensky.helper`; the code-signing identifier is the same, and the build prints the designated requirement at the end. `--no-hardened` drops the hardened runtime. `node scripts/macos-smoke.mjs` compiles the old bare binary for its run.

With nothing configured the Node backend starts the helper as a stdio child, preferring `build/OpenSky Helper.app/Contents/MacOS/opensky-helper` and falling back to the old bare binary. If neither exists it fails with `driver_missing` and names `npm run build:helper`.

The Codex plugin no longer compiles anything at first launch. On a Mac it needs `OpenSky Helper.app` inside the bundle: `node scripts/bundle-codex-plugin.mjs` builds it there (so build the plugin on a Mac), and the launcher exits with a message if the app is missing.

### Socket mode

An engine can run the helper as a separate app instead. Start it through Launch Services so macOS gives it its own identity:

```bash
open -g -j -n -a "build/OpenSky Helper.app" --args --socket "$HOME/run/h.sock" --data "$HOME/data" --idle-exit 300
```

- `--socket <path>` listens on a Unix socket (mode 0600; the folder must exist). It serves one client at a time with the same one-JSON-line-per-request protocol as stdio. When a client disconnects the helper releases held keys and waits for the next one. SIGTERM exits and removes the socket file. A stale socket file is replaced; a live helper's is not. Once listening, the helper writes its pid to `helper.pid` in the socket's folder and removes it on exit.
- `--idle-exit <seconds>` exits when no client has been connected for that long. 0, the default, never exits.
- `--data <dir>` puts screenshot files there instead of the temp folder.
- Node side: set `OPENSKY_HELPER_SOCKET` to the path (or pass `socket` to `createMacosBackend`). If nothing listens and `OPENSKY_HELPER_APP` names the app bundle, the client starts it with `open` and waits up to 10 s. A dropped read is retried once. If a reply to input is lost, check what happened before trying again.

## Permissions on a Mac

The permissions belong to **OpenSky Helper**, not to your terminal.

1. Open System Settings, then Privacy & Security, then Accessibility, and enable OpenSky Helper (add it with + if it is not listed).
2. Open Screen & System Audio Recording and enable OpenSky Helper.
3. Quit and start the helper again, then run the command again.
4. At the first picture macOS asks once more, in a window of its own, whether OpenSky Helper may record the screen directly. Only the person answers it; choose Allow. macOS can ask again later.

The first request that asks for permissions (`ping` with `prompt: true`) makes macOS show the prompts. Until both are granted, screenshots and clicks fail with a driver error. In MOSS mode (`--host moss`) the first call of a server run does that itself: with a grant missing it asks macOS for the prompts once, answers in words which grant is missing and where to give it (System Settings > Privacy & Security), and sends nothing to the app; later calls only look, never prompt again, and go through once both grants are there.

A host whose own app does the helper's work, and asks the person for the permissions itself, gives that app's name in `OPENSKY_HELPER_NAME` (at most 60 characters). In MOSS mode OpenSky then makes macOS ask nothing: it only looks, names that app in what it says is missing, and says that the host asks in a window of its own. The helper's own errors use the same name, or the name of the app it is part of. Without the variable everything stays as above.

An ad-hoc or development-signed helper loses its grants whenever its signature changes, which is every rebuild. Sign with a stable identity (`--sign`) so the designated requirement stays the same and the grants stay. When you started the helper from a terminal instead of Launch Services, macOS may attribute the permission to that terminal.

## Asking the person

OpenSky draws no window and keeps no answers. A host that wants to be asked declares `capabilities.experimental["opensky/access"] = { "version": 1 }` when it connects; OpenSky confirms it under the same name, and says there whether `js` has modules; before every call that reaches an app OpenSky then sends it an `elicitation/create` with the question under `_meta["opensky/access"]`. The host answers at once when it already knows, and otherwise shows a card. For that card it may ask for the app's own icon with `opensky/icon` (`{ "id" }` gives `{ "png" }`, a small picture in base64, or null). `src/access.mjs` holds the whole interface and a host in memory that keeps answers the way a host should.

- One identifier per app, however the caller spelled it: a bundle id on a Mac; a packaged app's id or the program's file name on Windows; the desktop entry's name, or the program's path, on Linux. An app that does not exist is not asked about, and nothing is opened before the answer.
- `accept`, `decline`, or `cancel` for "no answer yet". A call waits up to 45 seconds; that time does not count as the call's own. Then it ends in plain words, so that one open card does not hold up other sessions.
- Always, this session, this turn, or never: the host keeps it, so a change in its settings counts from the next call.
- The person's own browser is asked for like an app, reached as one or through its extension. Those are two ways to one thing: a refusal of either is a refusal of both (`also` in the question), while an "always" counts for its own way only. MOSS's built-in browser is not asked for.
- A host that declares `"blocked": true` is told when a browser of the person's can't be used (refused, macOS's permissions missing, no way to it on this desktop), so that it can show what they can do; one that declares `"busy": true` is told when the person is using the app themselves, and gets the notification `notifications/opensky/free` once they have stopped, or, with `"through": true`, once the session got through by itself. `src/access.mjs` has both.
- A terminal is asked for like any app; the question carries the line "This app can run commands."
- MOSS's own windows, and the system's own permission and password windows, are off limits: refused without a question, attached or in the foreground (`src/app-rules.mjs`).
- On a Mac the program that asks permission questions also says that an app quit unexpectedly. Such an alert is no permission question: a picture of the display names it, its buttons can be clicked in the foreground or with `cua.getApp("UserNotificationCenter")`, and it holds up no keys. It counts as one only where its sentence, the words below it and all its buttons are macOS's own for a crash, in one of its languages; every other window of that program, and one that can't be read, stays the person's, and while one is open the program can't be attached. The question to the host carries the line "It shows an alert that … quit unexpectedly." The workflow Crash alerts proves it on GitHub's Macs.
- A host that does not declare it is asked nothing and has no foreground mode. Codex mode keeps its own prompts.

## MOSS sessions

Send the same `_meta["moss/session"]` on each `js` and `js_reset` for one bot. Calls without a name share the unnamed runtime. Each session runs its own scripts in order. Other bots can run while one sleeps, loops or waits for a card. Stop, timeout, reset and a worker failure affect only that session. After 15 minutes with no running or queued call its worker retires. The next call starts fresh with the guide, so get handles again. The server keeps the shared browser connections open.

One script holds the screen from its first `cua.screen` call through cleanup. A competing bot immediately hears which session is using it and to try later. A picture-area lock sets the crop for future pictures. It leaves the mouse free between scripts. Operations on one app run in order. If another session took over the app's element list, read it again before acting. A paste keeps the clipboard until it puts the original contents back.

The Windows and Linux drivers still handle native requests in order. Some Mac requests can overlap while the helper awaits a result. See the [session and driver measurements](bench/RESULTS-sessions.md).

## Foreground mode

`cua.screen` works with the person's own mouse and keyboard in what is on the screen, with no app attached: `getState()` (the app in front and its elements), `getScreenshot({ display })`, `click`, `move`, `drag`, `scroll`, `typeText`, `paste` and `pressKey`. Targets are element numbers from its `getState()` or points of its picture.

It is asked for once, as "your mouse and keyboard". An app that is already allowed needs no second card when the act lands in it. An app the person refused stays refused. A screen picture of any size always needs the foreground answer itself. An act waits up to about three seconds for the person to stop using the mouse or keyboard and then gives up, with nothing done, and it is not sent when another app has come to that place in the meantime.

### One window

For one app, attach its window. The mouse and the keyboard are the person's, as above; pictures and points are that window's alone.

```js
const win = await cua.screen.attach("Chess")           // or attach("Chess", { window: "Game 2" }), by title or by the number the reply lists
await win.getScreenshot()                              // that window and nothing else, wherever it is now
await win.click([120, 80])                             // a point of that picture is a point of the window
await win.detach()                                     // and the window goes back where it was
```

`win` has `getScreenshot`, `click`, `move`, `drag`, `scroll`, `typeText`, `paste` and `pressKey`, with the same arguments as `cua.screen`, and `detach`. It has no element list and takes no `area`, `lock` or `display`; `cua.screen` goes on working beside it. `src/screen-window.mjs` holds the rules, and the workflow One window runs them with real windows on GitHub's Macs, Windows and Linux.

- **Asking** is that of foreground mode. Attaching and each picture ask for the screen itself, and for the app too, so that one the person refused stays refused. Attaching has an action of its own, `attach_window`, which acts; it comes as `kind: "foreground"` with the id `foreground`, first with the app and then with `app: null`, so the answer to one card covers both. Bringing the window forward, moving it and every act wait for the person to stop using the mouse and keyboard; the sign and Stop are the same.
- **The picture** follows the window when it moves or changes its size, at up to its display's own pixels. A point of an older picture goes to the same place of the window after a move; after a change of size it is refused, and a new picture is needed. A menu, sheet, dialog or popup of the app that reaches outside makes the picture larger. Once pictures differ in what they show, points take the picture's number, `[x,y,view]`, as above.
- **In front of it**: another app's window, or another ordinary window of the same app, is named in the caption with the part it covers, and isn't shown. The same goes for a question of the system, below.
- **A question of the system** (permission, password, security) is the person's alone: a press on it is refused, nothing closes, moves or hides it, and its program can't be attached. It stops nothing else. The attach answer, the captions of both kinds of picture, `cua.screen.getState()` and the refusals say what it asks (its title, text and buttons, as accessibility reads them), where it lies, and that work goes on beside it; an attached window that can move goes out from under it. On a Mac no keys are sent while one is open, by `cua.screen`, an attached window or an app that would have to come forward for them: it can have the keyboard without being in front, and a key posted to one app was seen to go to another that had it. A text field of an app from `cua.getApp(name)` takes `typeText` without keys.
- **Its answer, from elsewhere.** A host that declares `question: true` beside the version can take such a question to the person (a Mac only). Calls it marks with `_meta["moss/questions"]: true` may ask for the answer with `await cua.systemQuestion(ref, { wants, why })`, whose `ref` stands in the captions and in `cua.systemQuestion()`; the script presses nothing by it. The host then asks for one press of one button with `opensky/question`, or says that this session answers such questions itself. Before the press the helper looks again: the same window of the same program of macOS, the same text and buttons, and its button on top; anything else, and nothing is pressed. It is pressed once. Where macOS takes no press from a program the question stays, that is said, and no other way is tried. A question with something to type in, one of `SecurityAgent` or of Touch ID, and one that can't be read whole are never asked about. Calls without the mark keep the words above.
- **How long it lasts**: as long as an attached app. At the end of a turn the window goes back to its place, and `win` and its pictures count on: the first call of the next turn brings the window forward again by itself, wherever it is and whatever its size, and asks for the screen as attaching does, so a card comes only where the host's answer has run out. Attaching the same window again is harmless. It ends with `detach()`, 15 idle minutes, a lock, a refusal of the screen, a runtime reset, or when the window is gone.
- **Out of the way**: under a window that stays on top, such as the host's own small one, the attached window is moved to the nearest free place on its display when it is attached, before a picture and before an act. It is made smaller only where it fits nowhere, never below half its size, and not for an act. It goes back at `detach()` or at the end of the use, unless it was moved since. A window that is maximized on Windows or Linux, in full screen, or not movable stays, and the caption says what covers which part.
- **A press** goes out only when the driver finds the window, or something that belongs to it, at that place in that moment. Otherwise it is refused with what is there, and nothing is done. The host's small window is asked to step aside first. Typing needs the window in front.
- **Gone**: a window that was closed or minimised, is hidden or on another space, or whose app has quit, is answered in one line. Attaching again brings back one that still exists.

A Wayland session has none of this, as nothing there uses the screen.

### Looking closer in MOSS

Ask for an area in pixels of the **whole display**, from its top left. The four integers are x, y, width and height. The area must fit one display and be at least 2 by 2. `display` is a zero-based index. These work on Mac, Windows and X11.

```js
await cua.screen.getScreenshot({area: [100, 50, 500, 300]})              // just this picture
await cua.screen.getScreenshot({area: [100, 50, 500, 300], lock: true})  // keep it for this session
await cua.screen.getScreenshot()                                         // the same area, freshly taken
await cua.screen.getScreenshot({area: null})                             // unlock and look at the whole display
```

Each is a separate example. A one-off area overrides a lock for one picture. A crop can miss a dialog or a card outside. Look at the whole display when in doubt. No action takes a picture.

Use the pixels of the picture you saw. When its caption says `Points [x,y,7]`, click with `await cua.screen.click([120,80,7])`. Move, scroll and each end of a drag work the same way. Plain `[x,y]` works while all pictures cover the same whole display. After a crop or display change, include the number even for the newest picture. A plain pair then lists the choices without acting. A new use of the screen starts clean for plain pairs.

The session remembers geometry for its last 50 pictures through changes or resets of the area, and past an end of screen use (MOSS sends one with every turn's end), so a numbered point can use a picture from the turn before. A picture is forgotten if its display moves, resizes, changes scale or goes away, and all of them when the person locks or unlocks the screen, refuses the screen, or the session is idle for 15 minutes. A place can still be valid after its contents change. Look again when that may have happened. Element numbers still need the latest list. With `emit:false`, the returned buffer carries the number in `.view`. Showing that buffer with `nodeRepl.emitImage` includes the caption.

Locks require a named `_meta["moss/session"]`. A changed display, runtime reset (including Stop or timeout), lost screen permission or end of screen use drops the lock. The next picture reports that. A host ending screen use should send the MCP notification `notifications/opensky/screen-ended` with `params: { "_meta": { "moss/session": "<session>" } }`. OpenSky cannot observe a host-only end of use without that signal. A new session never inherits a lock.

While the screen is used, OpenSky shows a small sign at the top of it, for a host that asks for it (`stopped`, below): who is using the computer, and a Stop. One session has the screen at a time, and the sign names that one, on the display its last act was on. It stays until the use is over, 30 seconds after the last act at most. An attached app that takes text or a key in no other way comes forward and has the person's keyboard; the screen is that session's for as long as this lasts, with the sign, or it is told in one line that another one has it. The sign moves off the places an act is for, stays away for that act where there is no such place, and takes no focus. The person's press on Stop ends the running call of the session it named at once, that one's alone, and nothing more is done for it until its host says that the use is over. On a Mac and on Windows the sign is in no picture. Under X11 with a compositor the picture shows what the windows under it show; where nobody has that part (no compositor, the desktop's bare ground), the sign is seen, and the picture's caption says where it stands. A Wayland session has no sign, as nothing there uses the screen, and Linux needs GTK 3 for Python for it.

A host that starts OpenSky with `--host moss` can say more:

- with each call, who makes it: `_meta["opensky/who"]: { "name": "Maple", "color": "#D15F0C" }`, and `darkColor` where the colour is another one in dark. Without it the sign says OpenSky.
- `notifications/opensky/screen-card` with `params: { "card": { "x": 0, "y": 0, "width": 0, "height": 0 } }` where the host shows something of its own at the top of the screen, and `{ "card": null }` once it is gone: the sign goes below it.
- `stopped: true` beside its other words in `opensky/access`: then the sign is shown, and it hears `notifications/opensky/screen-stopped` when the person pressed Stop. Any other host gets no sign.
- `look: true` there: it hears `notifications/opensky/look` after a look or an act, at most once a second for a session: the app and its window's title (or the display's number for the whole screen), where the session's own pointer is as parts of the picture's width and height, and the picture when one was taken anyway. Nothing is captured for it, the script has its answer first, and typed text is never in it. A Wayland session has no pointer to tell of.

### The pointer in an attached app

Each session has a coloured arrow in the window it is using. It appears near the middle on the first read, follows clicks, scrolling and drags, and settles after a single sway. Only the glass arrow and its glow are drawn. A press lights the tip. A refusal turns both red and briefly rocks the arrow. Reduce Motion keeps the colour changes and removes the movement. It lets clicks through. A window in front covers it. Switching to foreground mode, resetting the session or stopping ends that session's pointer. Send the same `notifications/opensky/screen-ended` at turn end for attached work too. There is also a 30-second idle limit.

The arrow is on by default and takes `color` and optional `darkColor` from the sign. To turn it off, include `pointer: false` in `_meta["opensky/who"]` on each call. This leaves the foreground sign and Stop alone.

On macOS this uses the existing helper and permissions. Windows requires display capture exclusion. On X11 the optional drawing uses GTK 3, Cairo and Python Xlib (`python3-gi-cairo` and `python3-xlib` on Debian). Without those libraries or on Wayland attached work continues without an arrow. The drawing is in `src/pointer-art.mjs`, shared by all three drivers. The Attached pointer workflow checks it on GitHub desktops and saves the state pictures and click timings.

In an attached app too, an act waits and then gives up while the person is using the mouse or keyboard in that same app. Reading goes on.

On a Mac, pressing a control through accessibility can continue while you type in another window. A background click or drag that needs a posted mouse-down can use a 300 ms pause in typing. A second press in that same pause waits for 800 ms of quiet. The light inside the arrow changes while it waits. Stop cancels it immediately. After 15 seconds without a suitable pause OpenSky reports that you're busy and leaves the press unsent. Foreground input keeps its own timing.

Password fields are never read or typed into, in an attached app or in the foreground, on any system.

## What works where

An attached app never uses the person's mouse: the pointer isn't moved, hidden or borrowed, not for a moment either. A click, a scroll or a drag the app takes in no other way is refused before anything is done, in one line that names `cua.screen.attach`, which works with the person's own mouse and which the agent has to choose. Only typing and keys that an app takes in no other way bring its window forward for a moment.

"Background" leaves the person's pointer, keyboard and front window alone; "forward" is the app in front for the act, after which the person's window goes back; "brief" is an app that came to the front by itself for a moment and was put back. `scripts/desktop-proof.mjs` runs the rows, for Windows and Linux on GitHub's runners (workflow `Desktop`) and for macOS on a Mac with Stage Manager on, with another window in front whose text box has to stay empty.

| In an attached app | macOS | Windows | Linux (X11) |
|---|---|---|---|
| Read, and a picture while covered | background | background | background |
| Press a button, a link or a menu entry | background | background; Chrome and Edge at times brief | background |
| Type, select, paste in a plain text editor | background | background | background |
| Type into a web page's field | background; Safari: brief at times; an editor that draws its own text (Visual Studio Code): brief | brief | forward |
| Select a file in the file manager | background | background | refused in Thunar, which lists no files |
| Scroll | background; a page without a scroll bar (Chrome): brief, by its keys | background | background where there is a scroll bar or a web page, else refused |
| Shortcuts | brief | forward | forward |
| Right click | sent to the app from behind | in Chrome, Edge (at times brief), Electron, File Explorer and plain text fields, else refused | background where the element offers its menu (web pages), else refused |
| Double click | sent to the app from behind | in Chrome, Edge (at times brief), Electron and File Explorer; selects the word in a text; else refused | opens a list's entry; selects the word in a text; else refused |
| Drag | sent to the app from behind | selects in a text; else refused, since it can turn into Windows' own drag and drop, which goes by the real pointer | selects in a text; else refused |
| A click on a point of a game or a canvas | sent to the app from behind | background in Chrome, Edge and Electron, else refused | refused |
| A click or a drag in an app that takes them only while it is active | sent to the app from behind, as to the active app, where the caller says so | no such way | no such way |

On a Mac a covered window is pictured where it is. A picture says so when it may be old: the window is minimised, hidden or on another desktop, or others cover all of it and Chromium draws it (Chrome and its like, Electron apps), which stops then, while macOS hands out the last frame without a word. macOS 15 gives no picture of a minimised or hidden window at all, which is said within a second. The element list is read anew in every case.

What is sent from behind is not confirmed by the app: when nothing in its window changed within a second, the agent is told. On a Mac, where the app also lists nothing to press at that place, the answer names `{ asActive: true }` (below) and then `cua.screen.attach` as the ways to take once the press is known to have missed, and the session hears it again when it opens that app; not once a press of that kind was seen to change something there. A picture that moves by itself, as a game's, tells nothing, so then nothing is said, and no press is ever repeated by OpenSky. (BlueStacks takes presses from behind too: a bot that played in it for a day had its clicks answered with the pointer elsewhere, its window being the one in front.) Which windows take a mouse event or message with the pointer elsewhere was measured with `scripts/without-pointer/measure.mjs`: on Linux Mousepad, Thunar and Chrome took none, and an Electron app came to the front and stayed there.

### As to the active app

Some apps that draw their own window take a press only while they are the active app. On a Mac the caller can have one click or drag go out as if it were:

```js
await app.click([320, 240], { asActive: true })
await app.drag([320, 400], [320, 160], { asActive: true })   // in sky: as_active
```

Just before the press the app gets the notice macOS gives it when the person switches to it, and just after it the one for switching away. Nobody else gets either. The window stays behind, the pointer stays where it is, and the person's keys go on to the window they are in. It is off unless the caller asks, goes out once, and is never tried by OpenSky instead of an ordinary press or after one: from outside, a press that did nothing looks like one that was missed.

- It goes with one plain left click, held or not (`durationMs`), and with a drag. Another button, a double click and a key are refused. Scrolling has no such option: a wheel reaches a window without its app being active, and a drag scrolls where a finger would. An app that is in front already gets an ordinary press, and the answer says so.
- Everything an ordinary press is checked for is checked before the app is told and again right before the press: the window and its sheet, a minimized window, the pause in the person's typing, Stop. Access, password windows and the system's questions are as for any press. If a check fails in between, nothing is pressed, and the app is told that it is no longer active all the same.
- An app can come to the front because it was pressed, or take the keyboard with a panel. The person gets their window back at once, and the answer says so: what they typed in those moments can have gone to the app. OpenSky never reads or repeats what they type. Where the person went to the app themselves, with a click or a Command key, it stays with them, and the answer says that it is in front. An app that comes forward later than the answer, within a second, is put back too, without a word of it.
- What it can't promise: that the app takes the press. An app that goes by the real pointer, by the hardware, or by being really in front sees through it, and so does a plain view of macOS that leaves alone the click which brings its window up. The function that carries the notice is a private one of macOS. Where it is missing, nothing is pressed and the answer says why.

`scripts/as-active/run.mjs` measures it with the helper itself on GitHub's Macs, beside the ordinary press (workflow As to the active app). [docs/research/background-click.md](docs/research/background-click.md) has where it comes from and the numbers.

Run on macOS: TextEdit, Calculator, Finder, Preview, Chrome, Safari, Visual Studio Code, and a small program without a bundle id.

On Linux Chrome is started the ordinary way there, with no flag for accessibility: the driver's first look makes it show its page.

Run on Windows: Notepad, File Explorer, Chrome, Edge, and a small Electron app. Run on Linux: Mousepad, Thunar, Chrome, and the same Electron app. Nothing else was.

## Commands

```bash
node src/cli.mjs doctor --backend memory
node src/cli.mjs js --code 'await sky.list_apps()'
node src/cli.mjs repl
node src/cli.mjs loop --model sonnet --mock
node src/cli.mjs contract
node scripts/macos-smoke.mjs
```

`loop` calls `https://openrouter.ai/api/v1/chat/completions`. The key is `OPENROUTER_API_KEY`. Without a key, pass `--mock`. `--model sonnet` is `anthropic/claude-sonnet-5.5`. `--model deepseek` is `deepseek/deepseek-v4.1-flash-1017` (the 17 October 2026 snapshot). The unversioned id `deepseek/deepseek-v4.1-flash` is an older snapshot and is not the default.

`--schema js` is the default and exposes the `js` tool. `--schema openai` exposes one `computer` function whose actions use the public computer-use names. `--schema anthropic` exposes member tools and translates the ones that have a computer-tool action. `zoom`, `cursor_position`, `left_mouse_down`, and `left_mouse_up` are refused.

## sky

`sky.target` is `mac`, `windows`, or `linux`.

| Method | What it does |
| --- | --- |
| `list_apps()` | Running regular apps and recent apps, sorted by use. Background processes such as loginwindow are left out. |
| `get_app_state({ app, disableDiff, showBounds })` | (macOS words; the other systems differ where the table above says.) Launches the app in the background if needed. Returns a file URL of the key window itself (JPEG on macOS, PNG elsewhere) plus width and height, and accessibility text. `state.app` is the bundle path. The first Safari read includes the web content. Off-screen elements inside that web content stay in the tree. |
| `click({ app, element_index, x, y, mouse_button, click_count, key, duration, as_active })` | `element_index` wins when both an index and a point are present. A left click on a text field sets `AXFocused` and presses the field when that action exists. `as_active` is described under [As to the active app](#as-to-the-active-app). |
| `drag({ app, from_x, from_y, to_x, to_y, as_active })` | Window-relative points. |
| `paste({ app, text, format })` | `format` is `text`, `md`, or `html`. Markdown and HTML are placed on the pasteboard as rich text and pasted with Command-V, so the document receives formatted text rather than the raw markup. The plain-text flavor is the text with the markup removed. A leading or trailing space is kept as a normal space. The previous clipboard is restored. On a Mac `text` goes straight into a field that takes it and shows it, with the clipboard neither read nor changed; the paste over the clipboard is what remains for every other field and for formatted text. |
| `perform_secondary_action({ app, element_index, action })` | The action must already be listed on that element. `Press` and `AXPress` both mean `press`. The same folding applies to the other friendly names. AX names remain aliases. |
| `press_key({ app, key, duration })` | xdotool-style keys, sent to that app. A single uppercase letter is shift plus that letter. A bare named key or a single character is that character on the current layout: `equal` and `=` insert `=`, `slash` and `/` insert `/`, and `?` inserts `?`, including `é`. `question`, `exclam`, `colon`, and `at` insert `?`, `!`, `:`, and `@`. An explicit `shift+` named key is the US physical key, and the current layout says which character comes out: `shift+7` is `/` on Portuguese, and `shift+slash` is `_` on Portuguese and `?` on US. Return and Enter insert a newline through the accessibility value when the focused element is a settable text area, and press Equals in Calculator. On a keypad with no focused text, digits, operators, and Delete press the matching button. Escape presses All Clear (AC), the same result as Escape when Calculator is frontmost. If that button is currently Clear, it is pressed and then All Clear is pressed, so an expression such as `7+2` is cleared completely rather than leaving `7+`. Unknown names fail with `key_not_found`. `KP_0` through `KP_9`, `KP_Add`, `KP_Subtract`, `KP_Multiply`, `KP_Divide`, `KP_Decimal`, and `KP_Equal` press the matching Calculator button. `KP_5` then Return in TextEdit inserts `5` and then a newline (`5\n`). On Calculator those keys press 5 and then Equals. `shift+8` on Calculator does not report `type_failed` when the display text is unchanged. |
| `scroll({ app, element_index, x, y, direction, pages })` | Direction is `up`, `down`, `left`, `right`, or `u`, `d`, `l`, `r`. One page is the visible fraction of that scroll bar. `element_index` scrolls that element, including a Safari web area. A point outside the window is clamped into the window. A short TextEdit document still receives the scroll. A scroll that is already at that edge returns success. |
| `select_text({ app, element_index, text, prefix, suffix, selection_type })` | `selection_type` is `text`, `cursor_before`, or `cursor_after`. The call focuses the field before selecting. The return value includes the range. |
| `set_value({ app, element_index, value })` | Sets an editable value. |
| `type_text({ app, text })` | Types into the target app without activating it. A settable focused text value is edited at the selection, including newlines. `AXSelectedText` replaces the selection when the field is not empty and not fully selected. An empty field or a full selection is replaced through `AXValue`. Calculator and other keypads are pressed by button name (`Add`, `Equals`, and the digits). A browser address field is used only when that field is focused, or the text looks like a URL, or it ends with a newline. Page focus with other text, such as `zz`, fails with `no_focused_element` and does not fill the address field. If the target is not frontmost and has no settable focused element and no keypad button, the call fails with `no_focused_element` and posts no key events. |

`app` is a display name, a path, or a bundle id. Coordinates are pixels of that window's screenshot, origin at the top left. A point outside the window throws `out_of_bounds`.

On macOS, a bare named key or a single character is the character on the current layout, not a US key position. `equal` inserts `=`, `slash` inserts `/`, and `?`, `!`, and `é` insert those characters. An explicit `shift+` named key is the physical US key. `shift+slash` produces `_` on a Portuguese keyboard and `?` on a US keyboard. `shift+equal` is the physical equal key, not the `=` character. Bare characters such as `é`, `=`, `/`, `?`, and `!` are accepted as key names.

Clicks, scrolling, dragging, and accessibility edits are delivered to the target app in the background. They do not activate that app. Key and Unicode events are posted with `CGEvent.postToPid` only, and only when that app is frontmost and its focused element belongs to it. There is no HID tap and no session tap. A background app with no settable focused text and no matching keypad button fails with `no_focused_element` and posts nothing. A posted character that does not change the target's value or selection fails with `type_failed`. Return, Enter, Escape, Tab, arrows, and function keys sent to a non-text focused element do not need a value change. A browser address field is filled through accessibility only when it is focused, or the text looks like a URL, or the text ends with a newline.

After an action, the next `get_app_state` returns immediately when the app is not showing a loading control. While one is visible, it polls a cheap check every 50ms for at most 400ms. The default text is a diff against the previous tree. Element ids stay stable across those diffs, including when a window title changes, and are renumbered from 0 only on a full read. `disableDiff: true` returns the full tree. If the previous `text` property was never read, the next call also returns the full tree. The focused window is written first, with the toolbar and main content ahead of navigation. The menu bar is top-level titles only, unless that menu is open. Clicking a menu bar item presses it by accessibility, including when its coordinates sit outside the window, and the next read includes that open menu. Large outlines keep the on-screen rows and stop after a few seconds. The text drops repeated `press` and `show menu` actions, and it is cut before the menu bar if it would pass 15,000 characters. Pass `showBounds: true` to include element bounds; they are hidden by default. An `element_index` that is not an integer throws `invalid_argument`. Secondary actions use friendly names such as `press`, `raise`, `show menu`, `scroll to visible`, `zoom`, `open`, and `delete`.

`duration` is seconds. A number above 30 is treated as milliseconds. Holds are capped at 10 seconds.

Confirmation categories are not inferred from pixels. Pass `category` on an action. Handoff and confirm categories throw `confirmation_required` unless `setPolicyHook` returns `{ allow: true }`. Preapproval categories pass only when that id is in `preapproved`.

Inside the REPL the cell global is `cua`; there is no `sky` global and no package to import for it. The npm name is `opensky`.

`opensky repl` is an MCP server on stdio named `opensky` (`serverInfo` is `{ name: "opensky", version }` from package.json), protocol `2025-06-18`. It accepts Content-Length frames and newline-delimited JSON, and it answers in the framing the client used. It has two host modes, and both use the text in `src/repl/text.mjs`:

- Codex mode, the default: `tools/list` returns `js`, `js_add_node_module_dir`, `js_reset`, and `turn_ended`. The Codex plugin enables `js`, `js_reset`, and `turn_ended`, and `turn_ended` is hidden from the model with `_meta.ui.visibility`. Its Stop, Interrupt, and SubagentStop hooks call `turn_ended`, which releases held keys and restores a clipboard that a cut-off paste changed. The first action on each app asks the user through an MCP form elicitation; its Codex interop fields let Codex remember the answer for the session. The guide adds one line saying browsers are not available in a `js` call yet.
- MOSS mode (`--host moss` or `OPENSKY_HOST=moss`): only `js` and `js_reset`, no prompts of its own (it asks through the host, above), native apps and the browser attach, and the end-of-turn work after every call. The person's own browser is an app there like any other. Where the host connects it (`connect: true` in what it declares, then the request `opensky/browser` with `{ open: true }`, once the person asked for that), `cua.browsers.list()` has `extension` while it is connected, and a `js` call opens it with `cua.browsers.get("extension")` (below); the host hears of every change (`notifications/opensky/browser`). Its tabs answer `goto`, `click`, `type`, `press`, `scroll`, `screenshot`, `snapshot`, `content`, `wait`, `url`, `title` and `close`; the client listens on `OPENSKY_BROWSER_SOCKET` when that is set (MOSS sets it inside its plugin data folder, and the host installer below bakes the same socket into the launcher when the variable is set at install time). `OPENSKY_BROWSER_ONLY=1` runs the same server with no native apps (memory sky, app calls refused in plain words, a browser-only guide): MOSS's browser-only plugin on Linux and Windows uses it, with `cua.browsers.get("builtin")` reaching MOSS's built-in browser over the attach socket below in place of the extension.
  `OPENSKY_MODULES=off` gives `js` no imports and no `fetch`: for a host with nothing around this process that holds what a script may do with files, programs and the network. It limits what a script is given; it is not a sandbox.

On macOS, `repl` uses the macOS backend. A `js` call runs as one evaluation. The default limit is 30 seconds. A timeout clears JavaScript names. Check the current app or tab before repeating an action, since earlier steps may have succeeded. `nodeRepl.env` contains only `OPENSKY_SURFACES`.

In MOSS mode, at every level but `automatic`, the person's own request covers the steps it plainly needs: installing software, opening what was just installed or downloaded, adding a browser extension, accepting the terms of an app or service they asked to use, changing a subscription, making a booking and a social reaction, besides signing in and the other covered steps. Money, sending or publishing, public text, deleting, account access, credentials, security and medical steps, finishing a sign-up and CAPTCHAs are still asked about every time. At `automatic`, only money, sending or publishing, social reactions, public text, deleting, account access and a password change are asked about, once, and only when the person's own request didn't ask for the step; getting around a safety barrier stays theirs. Codex mode asks as `src/policy.mjs` says.

The first reply includes the guide and confirmation rules. A MOSS host that has already supplied the full preloaded tool description to a named session can send `_meta["moss/descriptionShown"]` with `moss/session` and `moss/level`. It is the lowercase hexadecimal SHA-256 of the UTF-8 bytes of `JSON.stringify([level, description])`, using the plugin's exact description for that level. Only a match replaces the first reply's guide with a short reminder. A change of level, reset, timeout or request for documentation brings the guide back.

When an element list is cut, pass its suggested character offset to `app.getAXState({offset})` or `cua.screen.getState({offset})`. Each call reads the current window. If it has changed, start over with a full read before using element numbers. A host that sets `outputCharLimit` gets one cut notice across all the text a script writes, with a slice to request from a retained value.

## Browser

```js
import { setupBrowserRuntime } from "./src/index.mjs";
const { agent } = await setupBrowserRuntime();
const browser = await agent.browsers.get("chromium");
const tab = await browser.tabs.new();
```

`setupBrowserRuntime()` is a Node library call, separate from the `cua` calls in the REPL. Its `browsers.get(name)` opens one of:

- `chromium`, `firefox`, or `webkit`: Playwright's own engines, each in a fresh headless context. `getDefault()` and `getForUrl(url)` open `chromium`.
- `chrome` or `edge`: the installed Chrome or Edge through Playwright's channels. If it is not installed the call fails.
- `extension`: the user's own Chromium browser through OpenSky for Chrome and the native host that `opensky browser-host install` sets up (below). It drives only tabs it opened.

An explicit name never falls back to another browser. A tab can `goto(url)`, `click({ selector })` or `click({ x, y })`, `type`, `press`, `scroll`, `screenshot()`, `snapshot()` (numbered page text), `content()`, and `close()`; `tab.playwright` is the Playwright page. A `js` call in the REPL reaches only the `extension` attach, and only in MOSS mode; the Codex-mode guide says browsers are not available there. Playwright screenshots use CSS pixels, so a `deviceScaleFactor` of 2 does not change the PNG size.

`extension` does not ship a Chrome extension: it uses OpenSky for Chrome (OpenSky for Edge in Edge's store) from the browser's store. The extension connects only after the person's yes: adding it is one, and someone who had it before 1.3.0 is asked once. opensky drives only tabs it opened, in a group named “OpenSky · …”, and it never calls the view-moving `tabs.present` method. Page reads run in an isolated world named `winter`. Clicks, typing, scrolling, and screenshots go through the extension's allowlisted CDP methods. There is no main-world JavaScript. A screenshot asks the extension to hide its overlay first, then shows the border, cursor, and working pill again after the PNG is taken. The capture is the visual viewport, so a scrolled page is not cropped from the document origin. Each tab keeps the viewport size from its own attach. `snapshot`, selectors, and `content` walk open shadow roots. A selector can cross those boundaries, including `>` into a shadow child. `snapshot` keeps at most 2000 nodes. Headings and paragraphs in the main article come first, with their text, ahead of link lists and ahead of navigation, headers, and footers. Hidden, script, style, and svg nodes are skipped, and nameless layout wrappers are not recorded. A Wikipedia check should fail when no paragraph names the subject. `tabs.new` waits for the document to settle so the title is filled in.

If the host is never contacted, `browsers.get("extension")` throws `browser_extension_missing` and says that the browser can be used as an app.

### Install the browser host

```bash
node src/cli.mjs browser-host install
node src/cli.mjs browser-host install --dev
node src/cli.mjs browser-host install --dry-run
node src/cli.mjs browser-host install --user-data-dir /path/to/chrome-profile
```

`--dev` installs `com.opensky.browser.dev` and also allows the unpacked extension id `jikdcokcpbacalfeipkognejnlnobbbf`. The default host is `com.opensky.browser` and allows the Chrome Web Store id `flfkppajaamjgfmdljlklfdffkdcmicc` and the Edge id `bapmmpefcbjabfdfeehimdhldpjaoemd`. The command writes a launcher that runs this repo's `src/browser/native-host.mjs` with an absolute Node path, because Chrome's PATH is too small to find `node`. A Homebrew Cellar path such as `/opt/homebrew/Cellar/node/25.4.0/bin/node` is rewritten to the stable prefix `/opt/homebrew/bin/node` when that file exists, so `brew upgrade node` does not break the host. Other versioned installs use `node` as resolved on PATH at install time when that resolved path is not itself versioned. It writes a manifest only where a browser support directory already exists, and it never deletes a manifest.

`--user-data-dir <dir>` installs the host only into `<dir>/NativeMessagingHosts/<name>.json`. It does not also write the default browser manifests. On macOS and Linux, Chrome reads user-level native-messaging hosts from the active user-data directory. The host retries that socket about every 2.5 seconds while nothing is listening. Quit the browser and open it again after installing so it starts this host.

- macOS: `~/Library/Application Support/<browser>/NativeMessagingHosts/com.opensky.browser.json` for Chrome, Chrome Beta, Dev, Canary, Chrome for Testing, Chromium, Edge and its channels, Brave and its channels, Vivaldi, Opera and its channels, and Arc, when that browser's support directory exists. The launcher is `~/.opensky/host/opensky-browser-host`. Dev uses `~/.opensky-dev`.
- Linux: `~/.config/<browser>/NativeMessagingHosts/com.opensky.browser.json` for `google-chrome` and its channels, `chromium`, `microsoft-edge` and its channels, Brave, Opera, and Vivaldi, when that directory exists.
- Windows: one manifest at `%LOCALAPPDATA%\opensky\com.opensky.browser.json`, plus an HKCU value under `Software\<browser>\NativeMessagingHosts\com.opensky.browser` for Chrome, Chromium, Edge, Brave, Vivaldi, and Opera when that browser's key already exists. The launcher is a `.cmd` that calls `node`. Dev uses the pipe `\\.\pipe\opensky-browser-dev` and the host name `com.opensky.browser.dev`. Chrome for Testing does not need a separate registry entry. Since Chrome 146 its own host directories are macOS and Linux only; on Windows it still reads `Software\Google\Chrome\NativeMessagingHosts`, and `--user-data-dir` does not change that lookup. Passing `--user-data-dir` on Windows writes only that profile file and skips the registry, so Windows Chrome will not see the host. Use the default install there. The installer does not create a missing `Software\Google\Chrome` key.

The browser starts the host. The host connects to the opensky process on `~/.opensky/run/browser.sock` (mode `0600`; dev is `~/.opensky-dev/run/browser.sock`; Windows uses `\\.\pipe\opensky-browser`). On Linux the host checks `SO_PEERCRED`, and on macOS `LOCAL_PEERPID`, and it requires the runtime's pid and token. Installing the manifest does not let the extension in. Quit the browser and open it again after installing so it reloads the host list. Then turn on the Winter popup switch.

## Computer-tool actions

The secondary adapter (`--schema openai`, `src/openai/`) takes the computer-use action format of OpenAI's public Responses API, listed under Sources. It accepts `click`, `double_click`, `drag`, `keypress`, `move`, `screenshot`, `scroll`, `type`, and `wait`. Positive `scroll_y` scrolls down. One wheel click is 100 pixels. The returned screenshot stays at the declared width and height. Device pixels are `model pixel * scale`.

Pending safety checks must be echoed in `acknowledged_safety_checks` or the call throws before any input. GA output uses `computer_screenshot` and `detail: "original"`. Preview output uses `input_image` and, for a browser, `current_url`.

`move` has no sky method. `applyOpenAIActions` reports it as a gap and still runs the other actions. `back` and `forward` buttons throw on the browser.

## Smoke run on your Mac

One command:

```bash
node scripts/macos-smoke.mjs
```

It installs dependencies if needed, compiles the helper, asks for Accessibility and Screen Recording, and drives TextEdit through each sky method with OpenSky's macOS backend. TextEdit does not need to be open. `get_app_state` and each action launch it in the background when it is not running, then wait up to 5 seconds for a window that is no longer loading. A failed step is recorded in the report instead of aborting the run. The script writes `macos-smoke-report.json` and `macos-smoke-report.md`.

TextEdit may keep a document that contains the marker. The script does not close your other documents.

## Tests

```bash
npm test
```

`test/contract.test.mjs` covers the sky contract, the REPL, the computer-tool adapter, and browser selection rules on the memory double. `test/trees.test.mjs` renders every accessibility tree in `test/trees/` and compares it with the golden `.txt` next to it; after an intended renderer change, `OPENSKY_UPDATE_GOLDEN=1 node --test test/trees.test.mjs` writes them again. `test/extension-host.test.mjs` speaks the Winter native-messaging protocol to a fake extension. `test/access.test.mjs` covers asking and foreground mode against a host in memory. `test/linux.test.mjs` drives a GTK fixture when `DISPLAY` is set. `test/browser.test.mjs` launches Playwright. The macOS backend needs a real machine; CI builds and checks its helper, and drives real apps on Windows and Linux.

Install browsers before the browser test:

```bash
npx playwright install chromium firefox webkit
npx playwright install chromium-headless-shell
```

## Gaps

- Linux foreground input is XTest through xdotool. A grab by the window manager can still see a Super chord. A Wayland session has no foreground here, also where it runs X11 programs beside its own.
- Windows: an app running as administrator takes no input from a program that is not. Not run: packaged apps, several displays, scaling above 100%, and a person typing at the same time.
- macOS foreground mode and the password rule in native apps compile and pass the helper's self-test, but have not run on a screen: the test helper has no permissions yet.
- Anthropic `zoom`, cursor position, and mouse down or up are refused.
- OpenRouter's public Messages schema used for this work did not list a native computer tool. Claude is given function tools, not a claim of native computer-tool passthrough.
- macOS screenshots initialize CoreGraphics before ScreenCaptureKit. Capture uses the accessibility window's `CGWindowID` and that `SCWindow` only. A Stage Manager thumbnail of that same window is used when the full backing is blank or ScreenCaptureKit rejects the independent capture. An on-screen window is also tried as a display crop that includes only that window (`SCContentFilter(display:including:)`), cropped to its frame, so other windows are excluded. If that capture fails, a display-wide crop of the same frame is used only when `CGWindowListCopyWindowInfo` with `optionOnScreenAboveWindow` shows nothing overlapping it. A higher-layer window that overlaps, including a panel from the same app, also covers it. The Dock, Notification Center, menu bar, cursor, and Control Center do not. A Software Cursor window is ignored only when it belongs to the one known computer-use app whose cursor overlay `src/capture-error.mjs` names. WindowManager windows do not cover the target. A window from any other app still does, including one titled Software Cursor or Stage Manager. When that list cannot be read, the crop is skipped and no pixels are returned. Before any capture, a window whose own on-screen size is at most 140 points while the reported size is at least 200 points is not visible. That result is final: a later capture does not replace it, including when the crop fallback is the path that would have run. Action indexes use the elements from the last `get_app_state`. A skipped crop reports `The window is covered by another window.` when another window covers the frame, or `Could not determine whether the window is covered.` when the overlap cannot be determined. When ScreenCaptureKit has already rejected the window, that covered reason is appended after `Fallback:` and the rejection stays. The first capture error stays in `screenshot.error` and starts with `Could not capture this window. ScreenCaptureKit rejected the capture (invalid parameter)`. The window's layer, on-screen state, frame size, and sharing state follow. A later failure is appended after `Fallback:`. A blank image sets `screenshot.error` instead of returning white. `CGWindowListCreateImage` is not called. That path is not executed here.
- The browser host is tested with a fake extension that speaks the native-messaging protocol. A real OpenSky for Chrome install, the person's yes, the extension's CDP allowlist, macOS `LOCAL_PEERPID`, and the Windows named-pipe ACL were not run here. Screenshot device pixels on a real Chrome tab are therefore unverified. The clip asks for CSS pixels at scale 1.

## Sources

Public OpenAI guides: [computer use](https://developers.openai.com/api/docs/guides/tools-computer-use), [integration](https://developers.openai.com/api/docs/guides/tools-computer-use-integration), and [SDK drivers](https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers).

OpenRouter model list: `https://openrouter.ai/api/v1/models`. Sonnet 5.5 id `anthropic/claude-sonnet-5.5`. DeepSeek V4.1 Flash current snapshot `deepseek/deepseek-v4.1-flash-1017`.

The Codex plugin format and the `turn_ended` hook shape were checked against the Apache-2.0 Codex CLI. See NOTICE.
