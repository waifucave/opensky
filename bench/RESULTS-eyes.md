# Seeing things sooner on a Mac, pictures that may be old, and the clipboard left alone

`bench/eyes.mjs` runs the helper of 7662a2b and this source's in turn on the same windows, each first every other time, on GitHub's macOS 15 and 26 (workflow Eyes). It opens windows, so it runs nowhere else. Whole numbers are milliseconds, median / 95th percentile, from [run 53197051677](https://github.com/waifucave/opensky/actions/runs/53197051677).

## What came out

| What | N | macOS 15, before | after | macOS 26, before | after |
|---|---:|---:|---:|---:|---:|
| An app opens and loads: answered this long after its loading sign was gone | 30 | 137 / 307 | 30 / 64 | 271 / 614 | 193 / 674 |
| An app opens with a web page: answered this long after the page had loaded | 21 | 152 / 291 | 63 / 101 | 250 / 367 | 117 / 179 |
| A picture of a minimised window | 2 | 20,002, no answer | 1,046, says why there is none | 94 | 92, said to be old |
| A picture of a hidden app | 2 | 20,007, no answer | 1,139, says why there is none | 82 | 87, said to be old |
| A page in Chrome that others cover whole: old picture given without a word | 6 | 5 of 6 | none | 5 of 6 | none |
| Plain text pasted into a text area, app in front | 10 | 109 / 140 | 9 / 115 | 111 / 286 | 10 / 214 |
| The same into a field | 10 | 105 / 116 | 9 / 44 | 105 / 121 | 11 / 22 |
| Plain text pasted into a field of an app behind | 21 | 21 / 26 | 18 / 24 | 16 / 21 | 11 / 16 |
| Times one such paste changed the clipboard | 62 | 2 | 0 | 2 | 0 |
| A waiter goes on after its picture is there | 100 | 0.2 / 18.6 | 0.1 / 0.3 | 0.2 / 19.2 | 0.1 / 0.3 |

The Mac with macOS 26 was slow in that run. In the two before it ([53194770923](https://github.com/waifucave/opensky/actions/runs/53194770923), [53193766395](https://github.com/waifucave/opensky/actions/runs/53193766395)) a loading app was answered after 174 and 200 ms before and 51 and 48 after; its 95th percentile went up once and down once (493 to 314, 396 to 534), so only the median is better there. Pasting into an app behind is about as quick as it was; what it gains is the clipboard.

Every page was in the list whole, 40 lines of 40, before and after, and the new helper never answered before the app was ready. Every text was in its field. Where an editor takes only a paste the clipboard is borrowed as before (2 changes, then back).

What didn't move: an app that opens with a window and no loading (it already waited for the window's own notice), a covered window's picture (66 / 75 to 70 / 108 on macOS 15, 100 / 148 to 99 / 203 on 26), a window read on Stage Manager's strip with its picture (316 to 306, and 331 to 353).

## How each wait ends now

- **Loading.** The signs that made the list say "loading" are watched for their end. The list that is read anew then still decides, and so it does every 200 ms without a word.
- **A page.** Looked for every 120 ms as before, and at once when it says that it has loaded. On macOS 15 the word itself seldom comes in that time and the answer is sooner all the same; why listening does that isn't known.
- **Old pictures.** A minimised or hidden window, one on another desktop, and one that Chromium draws under others that cover all of it. macOS 26 still gives the first three, with whatever the app drew last. A stream of a minimised or hidden window is told "suspended" on both systems.

## Out again

- **An opened menu by its notice.** The press answers only once the menu is open. The first look found it 63 times of 63 on each system, and listening cost 3 ms.
- **A picture from a window stream.** The first frame of a stream took 37 ms on macOS 15 and 47 on 26, a single picture 19 and 21. In a stream that runs on, a covered window that doesn't change says nothing new for 84 ms (15) or not at all (9 of 12 on 26), so it can't tell a still window from one that stopped.
- **Waiting for the list of windows without a look every 2 ms.** The read of a window on the strip ended up to 39 ms sooner, in the middle of the person's own window coming back, and the picture after it came 21 to 71 ms later.

## Not measured

Firefox gave no picture on the runners within the limit. Electron apps go by Chromium's files inside them and were not opened. Nothing ran on macOS 27.
