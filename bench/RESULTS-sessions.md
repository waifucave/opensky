# One script runtime per MOSS session

The server now starts a worker and a queue on the first call for each `moss/session`. An unnamed caller has a separate default queue. When a session has no running or queued work for 15 minutes its worker retires. Next time it gets the first-call guide and must reacquire handles. Applications and shared browser connections stay open.

## Measured on Bun

Apple M4 Pro, Bun 1.4.4, 26 December 2026. Five pairs of fresh processes, base 225aeb6 and this change, alternating. Run `bun bench/sessions.mjs` with a throwaway HOME and TMPDIR. For the base, use the same benchmark and harness with the base's source. Both use the memory backend and modules off. The timer rows are five samples per process. Reported values are medians of process medians. No desktop, model, real app or network was involved.

| Named callers | Base RSS MiB | New RSS MiB | Extra since new server initialization, MiB | New first call per worker, ms | New warm call, ms |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 20.4 | 20.9 | 6.0 | 24.57 | 1.17 |
| 5 | 21.2 | 42.8 | 27.3 | 23.71 | 2.46 |
| 20 | 23.8 | 125.4 | 109.7 | 22.33 | 1.50 |

RSS is for the process after a collection, with one small retained name per caller. Growth was about **5.5 MiB per live worker** at 20. The numbers are not a memory cap. A script can keep large objects. The old server already had a worker at initialization. The new server starts workers on demand. Startup timings include running a small first script and receiving the guide. The median cold call at 20 callers ranged from 16 to 35 ms across processes. With the idle interval shortened to 100 ms in the benchmark only, the next cold call took 24.29 ms and the old name was absent.

| Time to reply | Base ms | New ms |
| --- | ---: | ---: |
| Same session, submitted behind its own 200 ms timer | 206.30 | 205.27 |
| Different session, submitted behind the 200 ms timer | 205.17 | 1.25 |
| JavaScript submitted beside two 80 ms driver calls | 169.53 | 1.93 |
| Second caller using that serial driver | 169.34 | 163.73 |

A separate warm pair used the original eight-second sleep. One sample per revision. The other caller's reply took 8,002.91 → 0.14 ms. The sleeper still took eight seconds. Actual model, app and user response times are outside these numbers.

In another single run, starting all 20 workers together and keeping a different name in each took 94.8 ms. All 20 then slept 200 ms concurrently and returned their own saved name and current session. All matched, in 215.1 ms total.

## Shared resources

* The script using the screen holds it until its cleanup finishes. Another session gets the holder's session name and a request to try later immediately. The screen-area preference belongs to the bot independently of that reservation.
* Operations on an app queue by the identifier the normal app lookup returned. A click and typing into that element stay together. The driver publishes one element table per app. After another session uses the app, read again before acting with an old handle. Different apps have independent queues.
* Clipboard changes stay ordered through restoration. The global native key release waits for active input to end. A named caller doing only JavaScript needs no driver request to release keys. Native Stop names only requests from its own call.
* Browser connections are shared. Tab handles, the approval clock, the guide, app trees, picture filenames and script names belong to the caller. A reset, Stop, worker error or timeout affects only that caller.

## Native queue

The two 80 ms requests above use a simulated one-at-a-time driver. Arrival order can differ from submission order once the workers run independently. Actual native work can still queue. No driver scheduling was changed.

The runner probes use `--measure-queue` with the helper socket check or desktop proof. They count the first pair and the median of five warm pairs. The probe is a nonprompting ping on macOS and a cursor read on Windows and X11. Each is timed alone and immediately behind a list of apps on the same connection. No picture or input is needed for the measurement. See the run's “driver queue ms” lines. A difference measures contention for that workload, not the cost of every driver verb.

[Run 51883586244](https://github.com/waifucave/opensky/actions/runs/51883586244), fef7af9, in ms. Both requests in a pair are timed from the start of the listing.

| Probe | Alone, warm | List, warm | Probe behind list, warm | First list | Probe behind first list |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Windows cursor](https://github.com/waifucave/opensky/actions/runs/51883586244/job/160408452428) | 0.24 | 1.84 | 1.85 | 418.24 | 418.38 |
| [X11 cursor](https://github.com/waifucave/opensky/actions/runs/51883586244/job/160408452533) | 3.09 | 12.90 | 15.71 | 33.21 | 35.77 |
| [Mac ping](https://github.com/waifucave/opensky/actions/runs/51883586244/job/160408452685) | 1.74 | 3.14 | 4.70 | 239.72 | 21.96 |

The Windows and X11 drivers process a queue on one thread. A cold request can still delay another native operation substantially. The Mac helper schedules each command on the main actor. It can run another command at a suspension point, as the first pair illustrates. Synchronous input can still occupy that actor. The Mac check did not drive a granted desktop. These numbers support keeping long waits out of the driver, and measuring specific slow commands before changing native scheduling. They do not justify parallel input on the same desktop.
