import assert from "node:assert/strict";
import test from "node:test";
import { codexExecArgs, referenceEnv, taskPrompt, DEFAULT_CODEX } from "../scripts/macos-parity.mjs";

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
