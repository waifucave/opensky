// Foreground mode on one window, on the stand-in screen: what its pictures show, where its points land, and what is refused.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META, createMemoryAccessHost } from "../src/access.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { freePlace, overlap } from "../src/screen-window.mjs";
import { Sky } from "../src/sky.mjs";
import { pngSize } from "../src/png.mjs";

const NOTES = "com.opensky.Notes", MOSS = "com.waifucave.moss.code";
const GAME = { id: 7, app: "Notes", title: "Level 3", x: 100, y: 80, width: 320, height: 200 };
const SMALL = { id: 90, app: MOSS, title: "", x: 380, y: 200, width: 200, height: 150, layer: 3 };

async function using(run, { person = () => "always", windows = [GAME], aside, stopped = false, look = false } = {}) {
  const backend = createMemoryBackend();
  backend.configure("Notes", { isRunning: true });
  backend.screen.displays[0].id = 1;
  backend.screen.windows.push(...windows.map((one) => ({ ...one })));
  const sky = new Sky(backend, { sleep: async () => {}, now: () => 0 });
  const store = createMemoryAccessHost(person);
  const input = new PassThrough(), output = new PassThrough(), replies = new Map(), asked = [], notices = [];
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") {
      const request = message.params._meta[ACCESS_META];
      asked.push(request);
      const answer = request.kind === "aside" ? "accept" : { allow: "accept", refuse: "decline", later: "cancel" }[await store.ask(request)];
      if (request.kind === "aside") aside?.(request, backend);
      send({ jsonrpc: "2.0", id: message.id, result: { action: answer, ...(request.kind === "aside" ? { content: { window: 90 } } : {}) } });
    } else if (message.method) notices.push(message); else replies.get(message.id)?.(message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky, host: "moss" });
  let seq = 0;
  const request = (method, params) => new Promise((resolve) => { const id = ++seq; replies.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, ...(aside ? { aside: true } : {}), ...(stopped ? { stopped: true } : {}), ...(look ? { look: true } : {}) } } } });
  const js = async (code, session = "s1") => {
    const { result } = await request("tools/call", { name: "js", arguments: { code }, _meta: { "moss/session": session } });
    const text = result.content.filter((one) => one.type === "text").map((one) => one.text).join("\n");
    const sizes = result.content.filter((one) => one.type === "image").map((one) => { const { width, height } = pngSize(Buffer.from(one.data, "base64")); return [width, height]; });
    return { error: result.isError, text, sizes, view: Number(/Points \[x,y,(\d+)\]/.exec(text)?.[1]) };
  };
  const ok = async (code, session) => { const said = await js(code, session); assert.equal(said.error, false, `${code}: ${said.text.slice(-400)}`); return said; };
  const no = async (code, words) => { const from = acts().length, said = await js(code); assert.equal(said.error, true, code); assert.match(said.text, words, code); assert.equal(acts().length, from, "nothing was done"); return said; };
  const events = (type) => backend.events.filter((one) => one.type === type);
  const acts = () => events("screen");
  const at = (id) => backend.screen.windows.find((one) => one.id === id);
  const place = (id = 7) => { const { x, y, width, height } = at(id); return [x, y, width, height]; };
  const drop = (id) => backend.screen.windows.splice(backend.screen.windows.indexOf(at(id)), 1);
  try { await run({ backend, sky, store, asked, notices, request, send, js, ok, no, events, acts, at, place, drop }); } finally { attached.close(); }
}
const last = (list) => list.at(-1);
const ATTACH = "const win = await cua.screen.attach('Notes');";

test("a window's pictures show that window only, and a point in one is a point in it, also after it moved", () => using(async ({ ok, acts, at, events, backend }) => {
  const first = await ok(`${ATTACH} await win.getScreenshot()`);
  assert.match(first.text, /Attached to the window "Level 3" of Notes, 320x200\./);
  assert.match(first.text, /Window "Level 3" of Notes, picture 320x200\. Points \[x,y,\d+\]\./);
  assert.deepEqual(first.sizes, [[320, 200]]);
  assert.deepEqual(last(events("window_picture")), { type: "window_picture", windows: [7], area: { x: 100, y: 80, width: 320, height: 200 } });
  await ok("await win.click([10, 20])");
  assert.deepEqual([last(acts()).kind, last(acts()).x, last(acts()).y, last(acts()).app], ["click", 110, 100, NOTES]);
  Object.assign(at(7), { x: 300, y: 250 });
  await ok("await win.click([10, 20])");
  assert.deepEqual([last(acts()).x, last(acts()).y], [310, 270]);
  await ok("await win.getScreenshot()");
  assert.deepEqual([last(events("window_picture")).area.x, last(events("window_picture")).area.y], [300, 250]);
  // One that moves between the plan and the press: the driver goes by where it is then.
  const input = backend.screenInput;
  backend.screenInput = async (act) => { at(7).x += 5; return input(act); };
  await ok("await win.click([10, 20])");
  assert.equal(last(acts()).x, 315);
}));

test("every call of the screen works in the window, by the same mouse and keyboard", () => using(async ({ ok, acts }) => {
  await ok(`${ATTACH} await win.getScreenshot(); await win.move([1,2]); await win.drag([5,6],[50,60]); await win.scroll([9,9],'down',2); await win.click([3,3],{mouseButton:'right',clickCount:2,key:'shift'}); await win.typeText('hi'); await win.pressKey('Return'); await win.paste('there',{format:'text'})`);
  assert.deepEqual(acts().map((one) => one.kind), ["move", "drag", "scroll", "click", "typeText", "pressKey", "paste"].map((one) => (one === "paste" ? "pressKey" : one)));
  assert.deepEqual([acts()[1].x, acts()[1].y, acts()[1].toX, acts()[1].toY], [105, 86, 150, 140]);
  assert.deepEqual([acts()[2].direction, acts()[2].pages, acts()[3].button, acts()[3].count, acts()[3].modifiers], ["down", 2, "right", 2, "shift"]);
  assert.equal(acts()[4].text, "hi");
}));

test("on a display with scale 2 the picture is sharper and its points still are the window's", () => using(async ({ ok, acts, backend, at }) => {
  backend.screen.displays.push({ id: 2, x: -800, y: 0, width: 800, height: 600, scale: 2 });
  at(7).x = -700;
  const shot = await ok(`${ATTACH} await win.getScreenshot()`);
  assert.deepEqual(shot.sizes, [[640, 400]]);
  await ok("await win.click([20, 40])");
  assert.deepEqual([last(acts()).x, last(acts()).y], [-690, 100]);
}));

test("a menu or dialog that reaches outside is in the picture, can be clicked there, and a pair without a number is then asked for one", () => using(async ({ ok, no, acts, backend, events, drop }) => {
  const plain = await ok(`${ATTACH} await win.getScreenshot()`);
  backend.screen.windows.unshift({ id: 8, app: "Notes", title: "", x: 60, y: 260, width: 100, height: 120, layer: 101, part: true });
  const grown = await ok("await win.getScreenshot()");
  assert.deepEqual(grown.sizes, [[360, 300]]);
  assert.match(grown.text, /also shows what the app opened outside the window/);
  assert.deepEqual(last(events("window_picture")), { type: "window_picture", windows: [7, 8], area: { x: 60, y: 80, width: 360, height: 300 } });
  await no("await win.click([5, 290])", /Use \[x,y,view\] with the picture's number\. Newest first: /);
  await ok(`await win.click([5, 290, ${grown.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y], [65, 370]);
  await ok(`await win.click([5, 6, ${plain.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y], [105, 86]);
  drop(8);
  await no(`await win.click([5, 290, ${grown.view}])`, /Nothing of the window is at that place now\. Nothing was done/);
}));

test("a second window of the app is chosen by title or number, and it is no menu: over the target it is refused", () => using(async ({ ok, no, backend, acts }) => {
  const said = await ok(ATTACH);
  assert.match(said.text, /"Level 3" of Notes.*Its other windows: "Scores" \(9\); attach\("Notes", \{ window: title or number \}\) takes one\./);
  await ok("const scores = await cua.screen.attach('Notes', { window: 'scores' }); nodeRepl.write(scores.title)");
  assert.equal(backend.screen.windows[0].id, 9);
  await ok("await win.getScreenshot()");
  await no("await win.click([100, 100])", /Another window of Notes covers that place\. Nothing was done/);
  await ok("const again = await cua.screen.attach('Notes', { window: 7 }); await again.getScreenshot(); await again.click([100, 100])");
  assert.equal(acts().length, 1);
  await no("await cua.screen.attach('Notes', { window: 'Nope' })", /has no window "Nope"\. It has: "Level 3" \(7\), "Scores" \(9\)/);
}, { windows: [GAME, { id: 9, app: "Notes", title: "Scores", x: 150, y: 120, width: 200, height: 150 }] }));

test("another app's window and a system prompt are said, not shown", () => using(async ({ ok, no, backend, events, drop }) => {
  await ok(ATTACH);
  backend.screen.windows.unshift({ id: 30, app: "Finder", title: "Files", x: 200, y: 180, width: 300, height: 300 }, { id: 31, app: "com.apple.SecurityAgent", title: "", x: 600, y: 20, width: 100, height: 100, layer: 8, prompt: true });
  backend.screen.front = null;
  const shot = await ok("await win.getScreenshot()");
  assert.match(shot.text, /Over it, not shown here: Finder at \[100,100,220,100\]\./);
  assert.match(shot.text, /A question of the system is open beside this window; its text can't be read\. Only the person answers it\. Go on with your own work beside it/);
  assert.match(shot.text, /Another window is in front: attach again before typing/);
  assert.deepEqual(last(events("window_picture")).windows, [7]);
  await no("await win.click([150, 150])", /Finder covers that place\. Nothing was done/);
  await no("await win.drag([5, 5], [150, 150])", /Finder covers that place/);
  await no("await win.typeText('secret')", /Keys could go to it, so none was sent/);
  drop(31);
  await no("await win.typeText('secret')", /Another app is in front now\. Nothing was done/);
}));

const ASKS = "\u201cclaude\u201d is an app downloaded from the Internet. Are you sure you want to open it?";
/** macOS's own question, over the right part of the window. */
const QUESTION = { id: 33, app: "com.apple.coreservices.uiagent", title: "", x: 300, y: 100, width: 300, height: 150, layer: 8, prompt: true, asks: ASKS, buttons: ["Cancel", "Open"] };
const SAYS = /"\u201cclaude\u201d is an app downloaded from the Internet\. Are you sure you want to open it\?" \(buttons: "Cancel", "Open"\)/;

test("a question of the system over a part of the window: what it asks and where it lies is said, beside it all goes on, and it is the person's", () => using(async ({ ok, no, acts, place, at }) => {
  const said = await ok(ATTACH);
  assert.match(said.text, SAYS);
  assert.match(said.text, /lies over this window at \[200,20,120,150\]/);
  assert.match(said.text, /Go on with your own work beside it: only presses on it, and keys while it is open, are refused\. Tell the person only if it stands in the way of the task: what it asks, and which answer you need\./);
  const shot = await ok("await win.getScreenshot()");
  assert.match(shot.text, /A question of the system lies over this window at \[200,20,120,150\]: /);
  assert.match(shot.text, SAYS);
  await ok("await win.click([50, 100]); await win.drag([10, 10], [60, 60]); await win.scroll([50, 100], 'down'); await win.move([20, 20])");
  assert.equal(acts().length, 4);
  for (const code of ["await win.click([250, 100])", "await win.drag([5, 5], [250, 100])", "await win.scroll([250, 100], 'down')"]) {
    const refused = await no(code, /A question of the system is there, at \[200,20,120,150\]: .*Only the person answers it\. Nothing was done\. Go on with your own work beside it\./);
    assert.match(refused.text, SAYS);
  }
  for (const code of ["await win.typeText('hi')", "await win.pressKey('Return')", "await win.paste('hi', { format: 'text' })"]) await no(code, /Only the person answers it\. Keys could go to it, so none was sent/);
  const { x, y, width, height } = at(33);
  assert.deepEqual([x, y, width, height, ...place()], [300, 100, 300, 150, 100, 80, 320, 200], "neither was moved");
}, { windows: [QUESTION, { ...GAME, fixed: true }] }));

test("a window that can move goes out from under the question, which stays where it is", () => using(async ({ ok, acts, place, at }) => {
  const said = await ok(`${ATTACH} await win.getScreenshot(); await win.click([250, 100])`);
  assert.match(said.text, /moved out from under a question of the system; it goes back when you detach/);
  assert.match(said.text, /A question of the system is open beside this window: /);
  assert.equal(overlap({ x: place()[0], y: place()[1], width: 320, height: 200 }, at(33)), null);
  assert.deepEqual([at(33).x, at(33).y], [300, 100]);
  assert.equal(acts().length, 1);
}, { windows: [QUESTION, GAME] }));

test("a question that comes up in the middle of a task: the next press beside it goes on, one on it is refused, and keys wait until it is answered", () => using(async ({ ok, no, acts, backend, drop }) => {
  await ok(`${ATTACH} await win.getScreenshot(); await win.typeText('a')`);
  backend.screen.windows.unshift({ ...QUESTION });
  await ok("await win.click([50, 100])");
  await no("await win.click([250, 100])", /A question of the system is there/);
  await no("await win.typeText('b')", /Keys could go to it/);
  assert.match((await ok("await win.getScreenshot()")).text, SAYS);
  drop(33);
  await ok("await win.click([250, 100]); await win.typeText('b')");
  assert.equal(acts().length, 4);
  assert.doesNotMatch((await ok("await win.getScreenshot()")).text, /question of the system/);
}, { windows: [{ ...GAME, fixed: true }] }));

test("the whole screen with a question on it, also in front: pictures, the list and presses beside it go on", () => using(async ({ ok, no, acts, backend }) => {
  const shot = await ok("await cua.screen.getScreenshot()");
  assert.match(shot.text, /A question of the system lies at \[300,100,300,150\]: /);
  assert.match(shot.text, SAYS);
  const part = await ok("await cua.screen.getScreenshot({ area: [250, 50, 100, 100] })");
  assert.match(part.text, /A question of the system lies at \[50,50,50,50\]: /);
  assert.match((await ok("await cua.screen.getScreenshot({ area: [0, 300, 100, 100] })")).text, /A question of the system is open outside this area: /);
  const whole = Number(/Points \[x,y,(\d+)\]/.exec(shot.text)[1]);
  await ok(`await cua.screen.click([150, 200, ${whole}])`);
  await no(`await cua.screen.click([350, 200, ${whole}])`, /A question of the system is there.*Only the person answers it/);
  await no("await cua.screen.typeText('yes')", /Keys could go to it, so none was sent/);
  assert.equal(acts().length, 1);
  // Its program is the one in front.
  backend.configure("Notes", { id: QUESTION.app, displayName: "CoreServicesUIAgent" });
  backend.screen.front = QUESTION.app;
  const state = await ok("await cua.screen.getState()");
  assert.match(state.text, /A question of the system lies at \[300,100,300,150\]: .*That question is in front, so no elements are listed\./s);
  assert.match(state.text, SAYS);
  assert.doesNotMatch(state.text, /Save/);
  await ok(`await cua.screen.click([700, 500, ${whole}])`);
  for (const code of ["await cua.screen.pressKey('Return')", "await cua.screen.typeText('yes')"]) await no(code, /A question of the system is there.*Only the person answers it/);
  await no("await cua.getApp('CoreServicesUIAgent')", /off limits/);
}, { windows: [QUESTION, GAME] }));

test("a crash alert over it is named, and is no permission question", () => using(async ({ ok, no, backend }) => {
  await ok(ATTACH);
  backend.screen.windows.unshift({ id: 32, app: "com.apple.UserNotificationCenter", title: "", x: 200, y: 180, width: 300, height: 300, alert: "an alert that BlueStacks quit unexpectedly" });
  const shot = await ok("await win.getScreenshot()");
  assert.match(shot.text, /Over it, not shown here: an alert that BlueStacks quit unexpectedly at \[100,100,220,100\]\./);
  assert.doesNotMatch(shot.text, /question of the system/);
  await no("await win.click([150, 150])", /There is an alert that BlueStacks quit unexpectedly over that place; cua\.screen can click its buttons\. Nothing was done/);
  await ok("await win.typeText('on')");
}));

test("it is moved from under what stays on top before the first click, and goes back at detach", () => using(async ({ ok, no, acts, place, events }) => {
  const said = await ok(ATTACH);
  assert.match(said.text, /moved out from under com\.waifucave\.moss\.code; it goes back when you detach/);
  assert.equal(overlap({ x: place()[0], y: place()[1], width: 320, height: 200 }, SMALL), null);
  assert.deepEqual(place().slice(2), [320, 200], "it fits, so it keeps its size");
  const [x, y] = place();
  await ok("await win.getScreenshot(); await win.click([300, 190])");
  assert.deepEqual([last(acts()).x, last(acts()).y], [x + 300, y + 190]);
  await ok("await win.detach()");
  assert.deepEqual(place(), [100, 80, 320, 200]);
  assert.equal(last(events("window_place")).back, true);
  await no("await win.click([1, 1])", /not attached any more/);
}, { windows: [SMALL, GAME] }));

test("a small window that comes later: it moves for the click, whose point still is the window's", () => using(async ({ ok, acts, place, backend }) => {
  await ok(`${ATTACH} await win.getScreenshot()`);
  backend.screen.windows.unshift({ ...SMALL });
  await ok("await win.click([310, 150])");
  const [x, y] = place();
  assert.notDeepEqual([x, y], [100, 80]);
  assert.deepEqual([last(acts()).x, last(acts()).y], [x + 310, y + 150]);
}));

test("one that can't fit is made smaller, and gets its size back", () => using(async ({ ok, place }) => {
  const said = await ok(ATTACH);
  assert.match(said.text, /made smaller, \d+x\d+/);
  const [x, y, width, height] = place();
  assert.ok(width < 780 || height < 580);
  assert.equal(overlap({ x, y, width, height }, { ...SMALL, x: 580, y: 420 }), null);
  await ok("await win.detach()");
  assert.deepEqual(place(), [10, 10, 780, 580]);
}, { windows: [{ ...SMALL, x: 580, y: 420 }, { ...GAME, x: 10, y: 10, width: 780, height: 580 }] }));

test("full screen, a fixed window, and one with a least size stay, the reply says what covers which part, and a click there is refused", async () => {
  for (const more of [{ fullScreen: true }, { fixed: true }, { least: { width: 700, height: 560 } }]) await using(async ({ ok, no, place, acts }) => {
    const shot = await ok(`${ATTACH} await win.getScreenshot()`);
    assert.deepEqual(place(), [0, 0, 800, 600], JSON.stringify(more));
    assert.match(shot.text, /Over it, not shown here: com\.waifucave\.moss\.code at \[580,420,200,150\]/);
    await no("await win.click([600, 450])", /covers that place, and it is off limits: only the person works there\. Nothing was done/);
    await ok("await win.click([20, 30])");
    assert.equal(acts().length, 1);
  }, { windows: [{ ...SMALL, x: 580, y: 420 }, { ...GAME, x: 0, y: 0, width: 800, height: 600, ...more }] });
});

test("one that leaves full screen is moved then", () => using(async ({ ok, at, place, acts }) => {
  await ok(`${ATTACH} await win.getScreenshot()`);
  Object.assign(at(7), { ...GAME, fullScreen: false });
  await ok("const shot = await win.getScreenshot(); await win.click([300, 190, shot.view])");
  assert.equal(overlap({ x: place()[0], y: place()[1], width: 320, height: 200 }, SMALL), null);
  assert.equal(acts().length, 1);
  await ok("await win.detach()");
  assert.deepEqual(place(), [100, 80, 320, 200]);
}, { windows: [SMALL, { ...GAME, x: 0, y: 0, width: 800, height: 600, fullScreen: true }] }));

test("the host's small window steps aside for a click where the window itself can't", () => using(async ({ ok, acts, asked }) => {
  await ok(`${ATTACH} await win.getScreenshot(); await win.click([600, 450])`);
  assert.deepEqual(last(asked.filter((one) => one.kind === "aside")).points, [[600, 450]]);
  assert.equal(acts().length, 1);
}, { windows: [{ ...SMALL, x: 580, y: 420 }, { ...GAME, x: 0, y: 0, width: 800, height: 600, fullScreen: true }],
  aside: (request, backend) => { if (request.points) backend.screen.windows.find((one) => one.id === 90).x = 0; } }));

test("one the person moved meanwhile is left there, now and at the end", () => using(async ({ ok, no, at, place }) => {
  await ok(`${ATTACH} await win.getScreenshot()`);
  Object.assign(at(7), { x: 300, y: 180 });
  await no("await win.click([200, 100])", /off limits/);
  await ok("await win.detach()");
  assert.deepEqual(place(), [300, 180, 320, 200]);
}, { windows: [SMALL, GAME] }));

test("the end of the use puts it back too, and so do Stop and a closing server", async () => {
  for (const how of ["ended", "stop", "close"]) await using(async ({ ok, no, send, place, backend, request }) => {
    await ok(`${ATTACH} await win.getScreenshot(); await win.move([5, 5])`);
    assert.notDeepEqual(place(), [100, 80, 320, 200]);
    if (how === "ended") send({ jsonrpc: "2.0", method: "notifications/opensky/screen-ended", params: { _meta: { "moss/session": "s1" } } });
    if (how === "stop") backend.pressStop();
    if (how === "close") { await request("ping"); return; }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(place(), [100, 80, 320, 200], how);
    if (how === "ended") await ok("await win.click([5, 5])");
  }, { windows: [SMALL, GAME], stopped: true });
  let screen;
  await using(async ({ ok, place, backend }) => { await ok(ATTACH); screen = backend.screen; assert.notDeepEqual(place(), [100, 80, 320, 200]); }, { windows: [SMALL, GAME] });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([screen.windows.find((one) => one.id === 7).x, screen.windows.find((one) => one.id === 7).y], [100, 80]);
});

const turnEnds = async (send) => {
  send({ jsonrpc: "2.0", method: "notifications/opensky/screen-ended", params: { _meta: { "moss/session": "s1" } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
};

test("a numbered point of an earlier turn's picture is the window's, wherever it went since", () => using(async ({ ok, no, send, at, acts }) => {
  const shot = await ok(`${ATTACH} await win.getScreenshot()`);
  await turnEnds(send);
  await ok("await win.click([10, 20])");
  await ok(`await win.click([10, 20, ${shot.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y], [110, 100]);
  await turnEnds(send);
  Object.assign(at(7), { x: 300, y: 250 });
  await ok(`await win.drag([10, 20, ${shot.view}], [30, 40, ${shot.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y, last(acts()).toX, last(acts()).toY], [310, 270, 330, 290]);
  // Detached and attached again, it is the same window.
  await ok("await win.detach()");
  await no(`await win.click([10, 20, ${shot.view}])`, /not attached any more/);
  await turnEnds(send);
  await ok(`const again = await cua.screen.attach('Notes'); await again.click([10, 20, ${shot.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y], [310, 270]);
  // Another size is another picture, also in a later turn.
  await turnEnds(send);
  at(7).height = 260;
  await no(`await win.click([10, 20, ${shot.view}])`, /changed its size since that picture/);
  const fresh = await ok("await win.getScreenshot()");
  assert.deepEqual(fresh.sizes, [[320, 260]]);
  await ok(`await win.click([10, 255, ${fresh.view}])`);
}));

test("a window that was moved, or made smaller, and put back at the turn's end", async () => {
  await using(async ({ ok, send, place, acts }) => {
    const shot = await ok(`${ATTACH} await win.getScreenshot()`);
    const aside = place();
    await turnEnds(send);
    assert.deepEqual(place(), [100, 80, 320, 200]);
    // Still under the small window: it is moved for the click again, and goes back with this turn too.
    await ok(`await win.click([300, 190, ${shot.view}])`);
    assert.deepEqual(place(), aside);
    assert.deepEqual([last(acts()).x, last(acts()).y], [aside[0] + 300, aside[1] + 190]);
    await turnEnds(send);
    assert.deepEqual(place(), [100, 80, 320, 200]);
  }, { windows: [SMALL, GAME] });
  await using(async ({ ok, no, send, place }) => {
    const shot = await ok(`${ATTACH} await win.getScreenshot()`);
    assert.notDeepEqual(place(), [10, 10, 780, 580]);
    await turnEnds(send);
    assert.deepEqual(place(), [10, 10, 780, 580]);
    await no(`await win.click([10, 20, ${shot.view}])`, /changed its size since that picture/);
  }, { windows: [{ ...SMALL, x: 580, y: 420 }, { ...GAME, x: 10, y: 10, width: 780, height: 580 }] });
});

test("in the next turn every call works at once and brings the window back into use", async () => {
  const other = { id: 30, app: "Finder", title: "Files", x: 200, y: 180, width: 300, height: 300 };
  for (const call of ["getScreenshot()", "click([150, 150])", "typeText('on')", "pressKey('Return')", "paste('x', { format: 'text' })", "scroll([150, 150], 'down')"]) {
    for (const how of ["behind another app", "minimised", "moved and resized"]) await using(async ({ ok, no, send, at, backend, acts, events }) => {
      await ok(`${ATTACH} await win.getScreenshot()`);
      await turnEnds(send);
      if (how === "behind another app") { backend.screen.windows.unshift({ ...other }); backend.screen.front = null; }
      if (how === "minimised") at(7).state = "minimized";
      if (how === "moved and resized") Object.assign(at(7), { x: 300, y: 250, width: 400 });
      const place = `${call}, ${how}`;
      if (how === "moved and resized" && /\[150/.test(call)) {
        // A point of a picture of another size is no place; one look is all it takes.
        await no(`await win.${call}`, /changed its size since that picture/);
        const shot = await ok("await win.getScreenshot()");
        await ok(`await win.${call.replace("150, 150", `150, 150, ${shot.view}`)}`);
      } else {
        const did = await ok(`await win.${call}`);
        if (call.startsWith("get")) assert.equal(did.sizes.length, 1, place);
      }
      assert.equal(backend.screen.windows[0].id, 7, place);
      assert.equal(acts().length, call.startsWith("get") ? 0 : 1, place);
      assert.equal(events("window_front").length, 2, "once for attaching and once for the new turn");
    });
  }
});

test("a new turn asks for the screen again only where the answer has run out, and attaching the same window again is harmless", async () => {
  await using(async ({ ok, send, store }) => {
    await ok(`${ATTACH} await win.getScreenshot()`);
    for (const code of ["await win.click([10, 20])", "await cua.screen.attach('Notes'); await win.click([10, 20])"]) { await turnEnds(send); await ok(code); }
    assert.equal(store.cards.length, 1);
  }, { person: () => "session" });
  let answer = "once";
  await using(async ({ ok, no, send, store, events }) => {
    await ok(`${ATTACH} await win.getScreenshot()`);
    // An app allowed for itself is no yes for bringing its window back.
    store.set(NOTES, "always");
    store.endTurn("s1");
    await turnEnds(send);
    answer = "later";
    await no("await win.click([10, 20])", /has not answered/);
    await no("await win.getScreenshot()", /has not answered/);
    assert.equal(events("window_front").length, 1);
    answer = "once";
    await ok("await win.click([10, 20])");
    assert.equal(events("window_front").length, 2);
  }, { person: () => answer });
});

test("a window gone since the last turn is answered in one line", async () => {
  for (const gone of ["closed", "quit"]) await using(async ({ ok, no, send, drop, backend, events }) => {
    await ok(`${ATTACH} await win.getScreenshot()`);
    await turnEnds(send);
    if (gone === "closed") drop(7); else backend.configure("Notes", { isRunning: false });
    await no("await win.click([10, 20])", gone === "closed" ? /was closed\. Nothing was done/ : /has quit\. Nothing was done/);
    assert.equal(events("window_front").length, 1);
  });
});

test("a point of an earlier turn is refused where something covers it or the window is gone, and the display's own count on beside it", () => using(async ({ ok, no, send, backend, drop, acts }) => {
  const own = await ok(`${ATTACH} await win.getScreenshot()`), whole = await ok("await cua.screen.getScreenshot({ area: [200, 150, 300, 180] })");
  await turnEnds(send);
  backend.screen.windows.unshift({ id: 30, app: "Finder", title: "Files", x: 200, y: 180, width: 300, height: 300 });
  await ok(`await win.click([150, 150, ${own.view}])`);
  backend.screen.windows.unshift(...backend.screen.windows.splice(1, 1));
  await no(`await win.click([150, 150, ${own.view}])`, /Finder covers that place/);
  await ok(`await cua.screen.click([40, 8, ${whole.view}])`);
  assert.deepEqual([last(acts()).x, last(acts()).y], [240, 158]);
  drop(7);
  await no(`await win.click([5, 5, ${own.view}])`, /was closed\. Nothing was done/);
}));

test("a refusal of the screen forgets the window and its pictures", () => using(async ({ ok, no, store }) => {
  const shot = await ok(`${ATTACH} await win.getScreenshot()`);
  store.set("foreground", "refuse");
  await no("await win.getScreenshot()", /does not allow/);
  store.set("foreground", "always");
  await no(`await win.click([1, 1, ${shot.view}])`, /not attached any more/);
  await no(`await cua.screen.attach('Notes'); await win.click([1, 1, ${shot.view}])`, /no picture of this window/);
}));

test("the card for attaching is foreground's: one yes for a turn covers it, its pictures and its acts, and the next turn asks again", async () => {
  await using(async ({ ok, no, store, asked, send }) => {
    await ok(`${ATTACH} await win.getScreenshot(); await win.click([1, 1]); await cua.screen.getScreenshot()`);
    assert.deepEqual(store.cards.map(({ kind, id, action, app }) => [kind, id, action, app?.id]), [["foreground", "foreground", "attach_window", NOTES]]);
    assert.deepEqual(asked.filter((one) => one.action === "attach_window").map((one) => one.app?.id ?? null), [NOTES, null]);
    store.endTurn("s1");
    await turnEnds(send);
    await ok("await win.getScreenshot()");
    assert.equal(store.cards.length, 2);
  }, { person: () => "once" });
  // An app that is already allowed brings no yes for the screen with it.
  await using(async ({ no, store, events }) => {
    store.set(NOTES, "always");
    await no(ATTACH, /does not allow/);
    assert.deepEqual(store.cards.map(({ id, app }) => [id, app]), [["foreground", null]]);
    assert.equal(events("window_front").length, 0);
  }, { person: () => "refuse" });
});

test("Stop ends an attached window's use, and nothing is done for it until the host says that the use is over", () => using(async ({ ok, js, send, backend, acts, place, notices }) => {
  const shot = await ok(`${ATTACH} await win.getScreenshot(); await win.move([5, 5])`);
  backend.pressStop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(place(), [100, 80, 320, 200]);
  assert.equal(notices.filter((one) => one.method === "notifications/opensky/screen-stopped").length, 1);
  const from = acts().length;
  assert.match((await js(ATTACH)).text, /pressed Stop/);
  assert.equal(acts().length, from);
  await turnEnds(send);
  await ok(`const later = await cua.screen.attach('Notes'); await later.click([10, 20, ${shot.view}])`);
}, { windows: [SMALL, GAME], stopped: true }));

test("a reset runtime attaches again to the window as it is, and its first place is not forgotten", () => using(async ({ ok, request, place }) => {
  await ok(ATTACH);
  const moved = place();
  await request("tools/call", { name: "js_reset", arguments: {}, _meta: { "moss/session": "s1" } });
  await ok(ATTACH);
  assert.deepEqual(place(), moved);
  await ok("await win.detach()");
  assert.deepEqual(place(), [100, 80, 320, 200]);
}, { windows: [SMALL, GAME] }));

test("closed, minimised, on another space, hidden, or its app gone: a plain answer, and the whole display goes on", async () => {
  for (const [state, words] of [["minimized", /is minimised\. Nothing was done\. `cua\.screen\.attach\("Notes"\)` brings it back/], ["elsewhere", /is on another space/], ["hidden", /Notes is hidden/], ["closed", /was closed\. Nothing was done/], ["quit", /Notes has quit/]]) await using(async ({ ok, no, at, drop, backend, acts }) => {
    await ok(`${ATTACH} await win.getScreenshot()`);
    if (state === "closed") drop(7); else if (state === "quit") backend.configure("Notes", { isRunning: false }); else at(7).state = state;
    for (const call of ["getScreenshot()", "click([5, 5])", "typeText('x')"]) assert.match((await no(`await win.${call}`, words)).text, /`cua\.screen` still shows and works on the whole display/);
    const whole = await ok("await cua.screen.getScreenshot()");
    assert.deepEqual(whole.sizes, [[800, 600]]);
    await ok(`await cua.screen.click([700, 500, ${whole.view}])`);
    assert.equal(acts().length, 1);
    await ok("await win.detach()");
  });
  await using(async ({ no }) => { await no(ATTACH, /Notes has no window/); }, { windows: [] });
  await using(async ({ no, backend }) => { backend.configure("Notes", { isRunning: false }); await no(ATTACH, /Notes is not running\. Open it first/); });
});

test("the whole display works in the middle of it, each picture with its own numbers", () => using(async ({ ok, no, acts }) => {
  const own = await ok(`${ATTACH} await win.getScreenshot()`);
  const whole = await ok("await cua.screen.getScreenshot()");
  await ok("await cua.screen.click([10, 20]); await win.click([10, 20])");
  assert.deepEqual(acts().map((one) => [one.x, one.y]), [[10, 20], [110, 100]]);
  await no(`await win.click([10, 20, ${whole.view}])`, /no picture of this window/);
  await no(`await cua.screen.click([10, 20, ${own.view}])`, /Unknown or changed view/);
  await no("await win.click(3)", /a point \[x, y\] of its picture/);
  await no("await win.getScreenshot({ area: [0, 0, 9, 9] })", /always the whole window/);
}));

test("a window that changed its size asks for a new picture", () => using(async ({ ok, no, at, acts }) => {
  const old = await ok(`${ATTACH} await win.getScreenshot()`);
  at(7).width = 400;
  await no("await win.click([10, 20])", /changed its size since that picture/);
  const fresh = await ok("await win.getScreenshot()");
  assert.deepEqual(fresh.sizes, [[400, 200]]);
  await no(`await win.click([10, 20, ${old.view}])`, /changed its size/);
  await ok(`await win.click([399, 20, ${fresh.view}])`);
  assert.equal(last(acts()).x, 499);
}));

test("nothing about permission is less: the same cards, a refused app stays refused, and a person at the keyboard comes first", async () => {
  await using(async ({ ok, store, asked }) => {
    await ok(`${ATTACH} await win.getScreenshot(); await win.click([1, 1])`);
    assert.deepEqual(store.cards.map((one) => one.kind), ["foreground"]);
    // Each picture asks for the screen itself, as a picture of it does.
    assert.ok(asked.some((one) => one.action === "get_screenshot" && one.app === null));
  }, { person: () => "session" });
  await using(async ({ no, store, place, events }) => {
    store.set(NOTES, "refuse");
    await no(ATTACH, /does not allow/);
    store.set(NOTES, "always");
    await no(ATTACH, /does not allow/);
    assert.deepEqual(place(), [100, 80, 320, 200]);
    assert.equal(events("window_front").length, 0);
  }, { person: () => "refuse", windows: [SMALL, GAME] });
  await using(async ({ ok, store, no }) => {
    await ok(`${ATTACH} await win.getScreenshot()`);
    store.set(NOTES, "refuse");
    await no("await win.getScreenshot()", /does not allow/);
  });
  await using(async ({ no, ok, backend, events }) => {
    backend.screen.personActive = 1000;
    await no(ATTACH, /The person is using the mouse or keyboard/);
    assert.equal(events("window_front").length, 0);
    backend.screen.personActive = 1;
    await ok(`${ATTACH} await win.getScreenshot()`);
    backend.screen.personActive = 1000;
    await no("await win.click([1, 1])", /The person is using the mouse or keyboard/);
  });
  await using(async ({ no }) => { await no("await cua.screen.attach('MOSS Code')", /off limits|Invalid app/); });
});

test("one session has the screen, and a window is its own", () => using(async ({ ok, js }) => {
  await ok(`${ATTACH} await win.getScreenshot()`);
  assert.match((await js("await win.click([1, 1])", "s2")).text, /win is not defined/);
  const long = js("await win.move([2, 2]); await new Promise((done) => setTimeout(done, 300))");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.match((await js(ATTACH, "s2")).text, /is using the screen/);
  await long;
}));

test("a host that hears of looks is told the app, the window's title and the place in its picture", () => using(async ({ ok, notices }) => {
  const told = () => notices.filter((one) => one.method === "notifications/opensky/look").map((one) => one.params._meta[ACCESS_META]);
  const heard = async (count) => { for (let turn = 0; turn < 100 && told().length < count; turn += 1) await new Promise((resolve) => setTimeout(resolve, 50)); };
  await ok(`${ATTACH} await win.getScreenshot()`);
  await heard(1);
  // (One a second at most: the click is told in the next one.)
  await ok("await win.click([160, 50])");
  await heard(2);
  const [first, second] = told();
  assert.deepEqual([first.app, first.title, first.display, typeof first.image], ["Notes", "Level 3", undefined, "string"]);
  assert.deepEqual([second.app, second.pointer], ["Notes", { x: 0.5, y: 0.25 }]);
}, { look: true }));

test("a picture of a window that keeps changing ends in words, and one change is taken up", () => using(async ({ ok, js, backend }) => {
  await ok(ATTACH);
  const take = backend.screenPicture;
  let turns = 0;
  backend.screenPicture = async (args) => (turns++ ? take(args) : { changed: true });
  await ok("await win.getScreenshot()");
  backend.screenPicture = async () => ({ changed: true });
  assert.match((await js("await win.getScreenshot()")).text, /kept changing while its picture was taken/);
}));

test("a system without it names the whole display", () => using(async ({ no, backend }) => {
  delete backend.screenWindow;
  await no(ATTACH, /not available on this system.*Use cua\.screen for the whole display/);
}));

test("the guide teaches the window first, the whole display for several apps, and fits on every system", async () => {
  const { ACCESS_SECTION } = await import("../src/repl/text.mjs");
  assert.match(ACCESS_SECTION, /For one app attach its window: `const win = await cua\.screen\.attach\("App"\)`/);
  assert.match(ACCESS_SECTION, /It outlasts a turn like `app`; end: `win\.detach\(\)`\. `cua\.screen`, the whole display, only if several apps matter/);
  assert.match(ACCESS_SECTION, /last 50\. Look again after changes/);
  assert.match(ACCESS_SECTION, /area:\[x,y,w,h\],lock:true/);
  const { listedTools } = await import("../src/repl/server.mjs");
  for (const system of ["mac", "windows", "linux"]) for (const modules of [true, false]) for (const text of Object.values(listedTools("moss", false, true, modules, system)[0]._meta["moss/descriptionByLevel"])) assert.ok(text.length < 8192, `${system}: ${text.length}`);
});

test("the nearest free place", () => {
  const work = { x: 0, y: 25, width: 1000, height: 700 };
  const window = { x: 600, y: 400, width: 300, height: 200 };
  assert.deepEqual(freePlace(window, work, []), window);
  assert.deepEqual(freePlace(window, work, [{ x: 850, y: 500, width: 150, height: 225 }]), { ...window, x: 542 });
  assert.equal(freePlace({ ...window, width: 1000 }, work, [{ x: 0, y: 200, width: 1000, height: 400 }]), null);
  assert.equal(freePlace(window, work, [work], true), null);
  assert.deepEqual(freePlace({ x: 0, y: 25, width: 1000, height: 700 }, work, [{ x: 800, y: 600, width: 200, height: 125 }], true), { x: 0, y: 25, width: 1000, height: 567 });
});

test("a window's picture that may be old says so", () => using(async ({ ok, backend }) => {
  const take = backend.screenPicture;
  assert.doesNotMatch((await ok(`${ATTACH} await win.getScreenshot()`)).text, /may be old/);
  backend.screenPicture = async (args) => ({ ...await take(args), old: "covered" });
  const shot = await ok("await win.getScreenshot()");
  assert.match(shot.text, /Points \[x,y,\d+\]\. This picture may be old: other windows cover all of it, and a browser doesn't draw then\./);
  assert.deepEqual(shot.sizes, [[320, 200]]);
}));
