import assert from "node:assert/strict";
import test from "node:test";
import { collectBackendSteps, codexExecArgs, referenceEnv, taskPrompt, DEFAULT_CODEX } from "../scripts/macos-parity.mjs";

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
