# OpenSky benchmarks

Measurements for "make OpenSky as fast as it can be". Each benchmark prints one table row per
measurement (name, N, median, p90, max, in ms). It also writes every sample, the machine and its
load average to `bench/results/<name>-<runtime>-<time>.json` (gitignored). They run under
Node (22 or newer) and Bun.

Set `TMPDIR` to a scratch folder first: sky's screenshots and the benchmarks' sockets go under it.
Nothing here installs anything. Fixtures and builds go under `OPENSKY_BENCH_DIR` (default: an `opensky-bench` folder in the temp dir). If `OPENSKY_BENCH_BUSY_FILE` names a file and that file exists, every benchmark refuses to run.

## Phase A: no screen

For session concurrency run `bun bench/sessions.mjs`. It uses separate MOSS callers, a synthetic
serial driver and no real apps. See [RESULTS-sessions.md](RESULTS-sessions.md) for timings and memory.

For the December 26 task comparison see [RESULTS-tasks.md](RESULTS-tasks.md).

How soon the Mac's helper sees things, its pictures of covered windows, and pastes beside the clipboard: `eyes.mjs`, on GitHub's Macs only, with [RESULTS-eyes.md](RESULTS-eyes.md).
`node bench/flows.mjs` or `bun bench/flows.mjs` runs the access host, screen, app, tab and queue
replays entirely in memory with synthetic data. Use a throwaway HOME and TMPDIR. No browser is started.

| File | What it measures | Touches the screen? |
|---|---|---|
| `helper-start.mjs --app <OpenSky Helper.app> [--cold-label x]` | Launch Services start to the first `ping` reply (cold: the first start of a fresh build; warm: later starts), at the product's 100 ms connect poll and at 2 ms; a stdio spawn to its first reply and to its start-up line; the helper's own `boot` trace (exec → first statement → ready) | no: `ping` with `prompt:false` only; the helper idle-exits by itself |
| `helper-rtt.mjs --app <…> [--ping 300] [--list 50]` | `ping` over the socket and over stdio; `list_apps` with `runningOnly` false (what sky sends) and true. With an instrumented helper each row is split into helper time, transport and Node parse | no |
| `trees.mjs [--n 30]` | The renderer (`assignStableIds`, `formatTree`, `diffTrees`) on the trees in `test/trees/` and on synthetic trees of 500, 1,600 (the helper's cap), 5,000 and 20,000 nodes; JSON parse and serialize of a tree reply; a reply line through a real Unix socket | no |
| `profile-tree.mjs` | A V8 CPU profile of a 1,600-node read, summarized by function | no |
| `payload.mjs --jpeg <1080p.jpeg>` | Reading the picture, copying it, base64, and the MCP response's JSON | no |
| `mcp.mjs [--runtime-bin <node or bun>] [--jpeg …]` | The script round trip in MOSS mode on the memory backend. Spawned: spawn → initialize, the first `js` (cold kernel and guide), warm cells, `js_reset`, the first call after a reset. In process: each cell split into the JS layer and the backend, with the backend calls counted (the memory double poses as macOS, so the counts are the requests a Mac's helper would get); 10 calls in one cell vs 10 cells; the 10-step task | no |
| `make-image.mjs <out.png>` | Writes a 1920×1080 window-like PNG; convert it with `sips -s format jpeg -s formatOptions 80` (the helper's JPEG quality) | no |

The phase A run on a test Mac:

```bash
L=${OPENSKY_BENCH_DIR:-${TMPDIR:-/tmp}/opensky-bench}; export TMPDIR=$L/tmp; BUN=bun
node scripts/build-helper.mjs --dev --sign - --out $L/build/inst
node bench/helper-start.mjs --app "$L/build/inst/OpenSky Helper.app" --cold-label fresh
node bench/helper-rtt.mjs --app "$L/build/inst/OpenSky Helper.app" --label inst
node bench/make-image.mjs $L/tmp/shot.png && sips -s format jpeg -s formatOptions 80 $L/tmp/shot.png --out $L/tmp/shot.jpeg
for R in node $BUN; do
  $R bench/trees.mjs --n 20
  $R bench/payload.mjs --jpeg $L/tmp/shot.jpeg
  $R bench/mcp.mjs --runtime-bin $(command -v $R) --jpeg $L/tmp/shot.jpeg
done
```

## Phase B: real apps

`phase-b.mjs` drives Calculator, TextEdit, Finder and Safari. It refuses without `--phase-b`, and
`--dry-run` runs its steps on the memory double. `PLAN-B.md` says what it needs before it runs.
`tasks.mjs` holds the 10-step task. It finds elements by role and name, so the same cells run on
the double and on real apps.

## The layers

Each per-call number splits into:
- **(a) JS**: the MCP server, kernel worker, cua dispatch, sky, the tree renderer, base64, and JSON in Node. The harness (`harness.mjs`) times the whole MCP call and the time spent inside backend calls; (a) is the difference.
- **transport**: the socket or pipe. It is the round trip seen in Node minus the helper's receive-to-send time.
- **(b) the helper's own work**: Swift work outside the accessibility calls, the reply's JSON and the JPEG encode.
- **(c) waiting on macOS and the target app**: each accessibility call (a round trip into the app), the fixed waits and polls, and ScreenCaptureKit.

(b) and (c) come from the helper. With `OPENSKY_TIMING=1` (read once at start) every reply carries `timing`:

- `handleMs`, split exclusively into `selfMs`, `axMs`, `waitMs`, `captureMs` and `encodeMs`, with call counts;
- `walkMs` and `walkNodes` for tree walks;
- `queueMs`, `parseMs` and `serMs`, the reply's `bytes`, and `receivedUptime` and `sentUptime`.

The split is exact while one request is in flight (sky sends one at a time). A reply that overlapped another is marked `overlapped`. Without the flag, replies are unchanged. `OPENSKY_TRACE` adds `req`, `treeWalk` and `boot` lines. On the Node side, `createMacosBackend({ onReply })` reports each reply's round trip, parse time and size.

`WAITS.md` is the original inventory of fixed waits. `BROWSER.md` is the browser measurement plan.
On a dedicated runner, `node bench/cdp-direct.mjs --builtin --shell <chrome> --page <big.html>`
also measures BuiltinBrowser snapshots and numbered clicks on the phase B table (first button labelled
`go 0`). This launches Chrome headless and verifies the page received every click.
