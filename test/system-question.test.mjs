// A question of macOS that a session may ask to have answered, and one it is let answer by itself, on the stand-in screen over a real connection.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ACCESS_META, QUESTIONS_META, createMemoryAccessHost } from "../src/access.mjs";
import { createMacosBackend } from "../src/backends/macos.mjs";
import { createMemoryBackend } from "../src/backends/memory.mjs";
import { attachMcp, createFrameParser, encodeMessage } from "../src/repl/server.mjs";
import { Sky } from "../src/sky.mjs";

const ASKS = "\u201cclaude\u201d is an app downloaded from the Internet. Are you sure you want to open it?";
const QUESTION = { id: 33, app: "com.apple.coreservices.uiagent", title: "", x: 300, y: 100, width: 300, height: 150, layer: 8, prompt: true, asks: ASKS, buttons: ["Cancel", "Open"] };
const SAID = "The person has a card for it.";

async function using(run, { question = true, windows = [QUESTION], answer = { action: "accept", content: { say: SAID } } } = {}) {
  const backend = createMemoryBackend();
  backend.configure("Notes", { isRunning: true });
  backend.screen.windows.push(...windows.map((one) => ({ ...one })));
  const store = createMemoryAccessHost(() => "always"), input = new PassThrough(), output = new PassThrough(), replies = new Map(), asked = [];
  const send = (message) => input.write(encodeMessage(message));
  const parser = createFrameParser(async (message) => {
    if (message.method === "elicitation/create") {
      const request = message.params._meta[ACCESS_META];
      if (request.kind === "question") asked.push(request);
      send({ jsonrpc: "2.0", id: message.id, result: request.kind === "question" ? answer : { action: { allow: "accept", refuse: "decline", later: "cancel" }[await store.ask(request)] } });
    } else if (!message.method) replies.get(message.id)?.(message);
  });
  output.on("data", (chunk) => parser(chunk));
  const attached = await attachMcp({ input, output, sky: new Sky(backend, { sleep: async () => {}, now: () => 0 }), host: "moss" });
  let seq = 0;
  const request = (method, params) => new Promise((resolve) => { const id = ++seq; replies.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
  const hello = await request("initialize", { protocolVersion: "2025-06-18", capabilities: { experimental: { [ACCESS_META]: { version: 1, ...(question ? { question: true } : {}) } } } });
  /** A bot's call, or with `bot: false` a coding session's. */
  const js = async (code, { bot = true } = {}) => {
    const { result } = await request("tools/call", { name: "js", arguments: { code }, _meta: { "moss/session": bot ? "bot" : "code", ...(bot ? { [QUESTIONS_META]: true } : {}) } });
    return { error: result.isError, text: result.content.filter((one) => one.type === "text").map((one) => one.text).join("\n") };
  };
  const refOf = (said) => /cua\.systemQuestion\("(33-[0-9a-f]{8})"/.exec(said.text)?.[1];
  const presses = () => backend.events.filter((one) => one.type === "question_press");
  try { await run({ backend, asked, hello, request, js, refOf, presses, at: () => backend.screen.windows.find((one) => one.id === 33) }); } finally { attached.close(); }
}
const PRESS = { action: "accept", content: { press: true } };

test("a bot reads how to ask for an answer, in a picture, in the list and where a press is refused; asking presses nothing", () => using(async ({ hello, js, refOf, asked, presses }) => {
  assert.equal(hello.result.capabilities.experimental[ACCESS_META].question, true);
  const shot = await js("await cua.screen.getScreenshot()"), ref = refOf(shot);
  assert.match(shot.text, /Only the person answers it.*If it stands in the way of the task, ask for its answer: `await cua\.systemQuestion\("33-[0-9a-f]{8}", \{ wants: "\.\.\.", why: "\.\.\." \}\)`/);
  assert.equal(refOf(await js("await cua.systemQuestion()")), ref);
  const refused = await js("await cua.screen.click([350, 150])");
  assert.equal(refused.error, true);
  assert.equal(refOf(refused), ref);
  const said = await js(`await cua.systemQuestion(${JSON.stringify(ref)}, { wants: "Open", why: "I need it to\\nrun your command." })`);
  assert.deepEqual([said.error, said.text.includes(SAID)], [false, true]);
  assert.deepEqual(asked.map(({ kind, session, wants, why, question }) => ({ kind, session, wants, why, question })), [{ kind: "question", session: "bot", wants: "Open", why: "I need it to run your command.",
    question: { id: 33, pid: 41, program: "com.apple.coreservices.uiagent", words: ASKS, buttons: ["Cancel", "Open"] } }]);
  assert.equal(presses().length, 0);
}));

test("a coding session reads the words it always had and can't ask", () => using(async ({ js, refOf, asked, presses }) => {
  const shot = await js("await cua.screen.getScreenshot()", { bot: false });
  assert.match(shot.text, /Tell the person only if it stands in the way of the task/);
  assert.doesNotMatch(shot.text, /systemQuestion\("/);
  assert.doesNotMatch((await js("await cua.systemQuestion()", { bot: false })).text, /systemQuestion\("/);
  const ref = refOf(await js("await cua.systemQuestion()"));
  const said = await js(`await cua.systemQuestion(${JSON.stringify(ref)}, { wants: "Open", why: "x" })`, { bot: false });
  assert.match(said.text, /Only the person answers it\. Nothing was done/);
  assert.deepEqual([said.error, asked.length, presses().length], [true, 0, 0]);
}));

test("a host that doesn't take such questions hears of none", () => using(async ({ hello, js }) => {
  assert.equal("question" in hello.result.capabilities.experimental[ACCESS_META], false);
  assert.doesNotMatch((await js("await cua.screen.getScreenshot()")).text, /systemQuestion\("/);
}, { question: false }));

test("a question with a password field isn't asked about", () => using(async ({ js, refOf, asked }) => {
  const open = await js("await cua.systemQuestion()");
  assert.equal(refOf(open), undefined);
  assert.match(open.text, /Tell the person only if/);
  assert.equal(asked.length, 0);
}, { windows: [{ ...QUESTION, secret: true }] }));

test("the button and the reason are named, and a question that changed or is gone is said so", () => using(async ({ js, refOf, asked, at }) => {
  const ref = JSON.stringify(refOf(await js("await cua.systemQuestion()")));
  assert.match((await js(`await cua.systemQuestion(${ref}, { wants: "Trash", why: "x" })`)).text, /wants takes one of its buttons: "Cancel", "Open"/);
  assert.match((await js(`await cua.systemQuestion(${ref}, { wants: "Open" })`)).text, /why takes one sentence/);
  at().asks = "\u201cother\u201d is an app downloaded from the Internet. Are you sure you want to open it?";
  assert.match((await js(`await cua.systemQuestion(${ref}, { wants: "Open", why: "x" })`)).text, /asks something else now\. Nothing was done\..*other/);
  at().state = "closed";
  assert.match((await js("await cua.systemQuestion()")).text, /No question of the system is open/);
  assert.equal(asked.length, 0);
}));

test("one the person lets answer by itself has its button pressed once, and the transcript says what was asked and which button", () => using(async ({ js, refOf, presses }) => {
  const ref = refOf(await js("await cua.systemQuestion()"));
  const said = await js(`await cua.systemQuestion(${JSON.stringify(ref)}, { wants: "Open", why: "x" })`);
  assert.deepEqual(presses(), [{ type: "question_press", id: 33, button: "Open" }]);
  assert.match(said.text, /The system asked "\u201cclaude\u201d is an app downloaded.*"Open" was pressed, and the question is gone/);
}, { answer: PRESS }));

test("where macOS takes no press from a program it is pressed once and said", () => using(async ({ js, refOf, presses }) => {
  const ref = refOf(await js("await cua.systemQuestion()"));
  assert.match((await js(`await cua.systemQuestion(${JSON.stringify(ref)}, { wants: "Open", why: "x" })`)).text, /still stands: the system wants this one pressed at the computer itself/);
  assert.equal(presses().length, 1);
}, { answer: PRESS, windows: [{ ...QUESTION, stays: true }] }));

test("the host's press for the person's answer: the same question alone, on top, once", () => using(async ({ js, asked, refOf, request, presses, backend, at }) => {
  const ref = refOf(await js("await cua.systemQuestion()"));
  await js(`await cua.systemQuestion(${JSON.stringify(ref)}, { wants: "Open", why: "x" })`);
  const { question } = asked[0];
  const look = async () => (await request("opensky/question", { question })).result.there;
  const press = async (button, other = {}) => (await request("opensky/question", { question: { ...question, ...other }, button })).result.end;
  assert.equal(await look(), true);
  assert.equal(await press("Open", { words: "Another?" }), "changed");
  assert.equal(await press("Trash"), "changed");
  backend.screen.windows.unshift({ id: 50, app: "Notes", title: "", x: 320, y: 120, width: 200, height: 100 });
  assert.equal(await press("Open"), "covered");
  backend.screen.windows.shift();
  assert.equal(presses().length, 0);
  assert.equal(await press("Cancel"), "pressed");
  assert.deepEqual(presses(), [{ type: "question_press", id: 33, button: "Cancel" }]);
  assert.deepEqual([await look(), await press("Open"), at().state], [false, "gone", "closed"]);
}));

test("the Mac's driver gets the question's window under a name of its own, beside the request's id", async () => {
  const sent = [];
  const backend = createMacosBackend({ client: { request: async (cmd, params) => { sent.push([cmd, params]); return { end: "pressed" }; } } });
  assert.equal(await backend.answerQuestion({ id: 33, pid: 41, program: "p", words: "w", buttons: ["Open"], button: "Open" }), "pressed");
  assert.deepEqual(sent, [["answer_question", { window: 33, pid: 41, program: "p", words: "w", buttons: ["Open"], button: "Open" }]]);
});
