# Phase B plan: real apps on Beta's screen (written, dry-run only)

`bench/phase-b.mjs` is written and has been dry-run on the memory double (`--dry-run`). It has
not run against a real app. It launches apps in the background, reads them, takes window
screenshots, clicks, types and scrolls, so it waits for:

1. **The lead's word** that Beta's screen is ours for the run, with `~/moss-dev/BUSY` absent. The script refuses while BUSY exists.
2. **The owner's macOS grants** for the helper build that runs, Accessibility and Screen Recording. The instrumented helper (`OPENSKY_TIMING`) is a different binary from the lead's granted build, and an ad-hoc signature changes on every rebuild, which drops the grants. Either:
   - the lead signs the instrumented build with the identity in `~/moss-dev/keys` (this lane never touches it), so the designated requirement matches the granted one; or
   - the owner grants `~/moss-dev/lanes/spd/build/inst/OpenSky Helper.app` once, and it is not rebuilt during phase B.
3. **No downloads.** Calculator, TextEdit, Finder and Safari ship with macOS. Xcode's window is optional and only if Xcode is already installed.

## Fixtures (created by the script under `~/moss-dev/lanes/spd/`)

- `many/`: 3,000 empty files, opened in Finder with `open -g`.
- `big.html`: about 10,000 elements (2,000 rows × link, button, input), opened in Safari with `open -g -a Safari file://…`. No network.

## Run

```bash
L=~/moss-dev/lanes/spd
export TMPDIR=$L/tmp
open -g -j -n -a "$L/build/inst/OpenSky Helper.app" --env OPENSKY_TIMING=1 \
     --args --socket $L/run/h.sock --idle-exit 600 --data $L/tmp
cd $L/src
node bench/phase-b.mjs --phase-b --socket $L/run/h.sock --apps calculator,textedit,finder,safari --n 10
~/moss-dev/tools/bun/1.4.4/bun bench/phase-b.mjs --phase-b --socket $L/run/h.sock --apps textedit --n 10
```

The helper exits by itself 600 s after the last client leaves.

## What each app gets (N=10; the 10-step task N=5)

For Calculator, TextEdit, Finder (3,000 files) and Safari (big page):
- the tree walk (`getAXState` full, no picture) and the window screenshot (`getScreenshot`), timed separately;
- a click, typing a line (not for Finder or Safari), a one-page scroll;
- the 10-step task from `bench/tasks.mjs`, one cell per step.

Every row is split into layers from the helper's `timing` and the harness:
- **(a) JS**: MCP server, kernel worker, cua dispatch, sky, the tree renderer, base64, and JSON on the Node side.
- **transport**: the socket.
- **(b) helper own work**: Swift outside accessibility calls, the reply's JSON, the JPEG encode.
- **(c) waiting on macOS and the app**: accessibility calls (`axMs`, `axCalls`), fixed waits and polls (`waitMs`), and ScreenCaptureKit (`captureMs`).

The parts add up to the total. The helper's own split is exact when one request is in flight; a reply marked `overlapped` is noted in its row. `OPENSKY_TRACE_FILE` adds `treeWalk ms= nodes=` and `req` lines when a single request needs a closer look.

## What phase B answers

- How big real trees get (`walkNodes`), and so how much the quadratic renderer (`bench/README.md`, cut 1) costs on real apps.
- What a click costs, given that every action re-walks the tree in the helper (`walkMs` on click rows).
- Accessibility round trips per read (`axCalls`, `axMs`): the floor no language change can move.
- Capture against encode for a 1080p window.
