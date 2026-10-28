import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { collectBackendSteps, codexExecArgs, judgeReferenceCase, referenceEnv, resolveOutDir, scrollBarValue, scrollMoved, taskPrompt, valueTarget, DEFAULT_CODEX } from "../scripts/macos-parity.mjs";

test("codex exec args stay on the public CLI", () => {
  const args = codexExecArgs({
    workdir: "/tmp/opensky-parity",
    lastMessage: "/tmp/opensky-parity/last.txt",
    prompt: taskPrompt("type_text", "Call sky.type_text.", "marker"),
  });
  assert.equal(args[0], "exec");
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--skip-git-repo-check"));
  assert.ok(args.includes("--ephemeral"));
  assert.ok(args.includes("--enable"));
  assert.ok(args.includes("computer_use"));
  assert.ok(args.includes("danger-full-access"));
  assert.equal(args.includes("--remote"), false);
  assert.equal(args.some((arg) => /api[_-]?key|authorization|bearer/i.test(arg)), false);
  assert.match(args.at(-1), /sky\.type_text/);
  assert.equal(DEFAULT_CODEX.includes("CodexCLI.app"), true);
});

test("reference env does not forward API keys", () => {
  const env = referenceEnv({
    PATH: "/usr/bin",
    OPENAI_API_KEY: "secret",
    CODEX_API_KEY: "secret",
    OPENAI_API_TOKEN: "secret",
    CODEX_HOME: "/Users/example/.codex",
  });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.equal(env.OPENAI_API_TOKEN, undefined);
  assert.equal(env.CODEX_HOME, "/Users/example/.codex");
  assert.equal(env.PATH, "/usr/bin");
});

test("reference output paths are absolute and non-marker tasks are judged from the reply", () => {
  assert.equal(path.isAbsolute(resolveOutDir("rel", "/tmp/opensky-parity")), true);
  assert.equal(resolveOutDir("rel", "/tmp/opensky-parity"), "/tmp/opensky-parity/rel");
  assert.equal(resolveOutDir("/tmp/out"), "/tmp/out");
  assert.equal(judgeReferenceCase({
    id: "list_apps",
    exitCode: 0,
    lastMessage: '{"id":"list_apps","ok":true}',
    observed: false,
  }).status, "pass");
  assert.equal(judgeReferenceCase({
    id: "click",
    exitCode: 0,
    stdout: '{"type":"function_call","name":"click"}\n{"ok":true}',
    lastMessage: "",
    observed: false,
  }).status, "pass");
  assert.equal(judgeReferenceCase({
    id: "press_key",
    exitCode: 0,
    stdout: "",
    lastMessage: "done",
    observed: false,
  }).status, "inconclusive");
  assert.equal(judgeReferenceCase({
    id: "type_text",
    exitCode: 0,
    lastMessage: '{"id":"type_text","ok":true}',
    observed: false,
  }).status, "inconclusive");
  assert.equal(judgeReferenceCase({
    id: "scroll",
    exitCode: 1,
    lastMessage: "",
    observed: false,
  }).status, "fail");
});

test("scroll and key checks require an accessibility change", () => {
  assert.equal(scrollMoved(0.1, 0.4), "moved");
  assert.equal(scrollMoved(0, 0), "limit");
  assert.equal(scrollMoved(0.2, 0.2), "unchanged");
  assert.equal(scrollMoved(null, 0.2), "missing");
  const snapshot = {
    nodes: [
      { role: "AXScrollBar", orientation: "AXHorizontalOrientation", value: "0", states: ["disabled"], bounds: { x: 0, y: 180, width: 200, height: 12 } },
      { role: "AXScrollBar", orientation: "AXVerticalOrientation", value: "0.4", states: [], bounds: { x: 190, y: 0, width: 12, height: 180 } },
      { role: "AXStaticText", name: "Untitled", value: "Untitled", states: [] },
      { role: "AXTextArea", name: "Body", value: "hello", states: ["settable"] },
    ],
  };
  assert.equal(scrollBarValue(snapshot), 0.4);
  assert.equal(valueTarget(snapshot.nodes).role, "AXTextArea");
});

test("a failing step is recorded and later steps still run", async () => {
  const calls = [];
  const sky = {
    async list_apps() {
      calls.push("list_apps");
      return [];
    },
    async get_app_state() {
      calls.push("get_app_state");
      throw new Error("No running app matches TextEdit");
    },
    async type_text() {
      calls.push("type_text");
      throw new Error("type failed");
    },
    async press_key() {
      calls.push("press_key");
    },
    async click() {
      calls.push("click");
    },
    async scroll() {
      calls.push("scroll");
    },
    async drag() {
      calls.push("drag");
    },
    async paste() {
      calls.push("paste");
    },
    async set_value() {
      calls.push("set_value");
    },
    async select_text() {
      calls.push("select_text");
    },
    async perform_secondary_action() {
      calls.push("perform_secondary_action");
    },
    async turnEnded() {
      calls.push("turn_ended");
      return { turn_id: "1" };
    },
    backend: {
      async clipboardGet() {
        return { text: "clip" };
      },
      async tree() {
        calls.push("tree");
        throw new Error("No running app matches TextEdit");
      },
      async close() {
        calls.push("close");
      },
    },
  };
  const results = await collectBackendSteps(sky);
  const status = Object.fromEntries(results.map((row) => [row.id, row.status]));
  assert.equal(status.get_app_state, "fail");
  assert.equal(status.type_text, "fail");
  assert.equal(status.press_key, "pass");
  assert.equal(status.perform_secondary_action, "fail");
  assert.equal(status.turn_ended, "pass");
  assert.equal(calls.at(-1), "close");
  assert.equal(results.some((row) => row.id === "cleanup"), true);
});
