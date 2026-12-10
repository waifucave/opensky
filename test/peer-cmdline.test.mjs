import assert from "node:assert/strict";
import test from "node:test";
import { cmdlineLooksLikeNode, processLooksLikeNode } from "../src/browser/peer.mjs";

test("a runtime started with node or with bun is accepted, another program is not", () => {
  assert.equal(cmdlineLooksLikeNode("/usr/bin/node\0src/cli.mjs\0repl\0"), true);
  assert.equal(cmdlineLooksLikeNode("bun\0src/cli.mjs\0repl\0"), true);
  assert.equal(cmdlineLooksLikeNode("/home/u/.bun/bin/bun\0src/cli.mjs\0"), true);
  assert.equal(cmdlineLooksLikeNode("/usr/bin/python3\0x.py\0"), false);
  assert.equal(cmdlineLooksLikeNode("/usr/bin/bunny\0x\0"), false);
  assert.equal(cmdlineLooksLikeNode(""), true);
});

function failing(code) {
  return async () => { throw Object.assign(new Error(code), { code }); };
}

test("a command line that cannot be read passes, as before", async () => {
  assert.equal(await processLooksLikeNode(1, failing("EACCES")), true);
});

test("a system with no /proc entry passes, and a readable command line is judged by its program", async () => {
  assert.equal(await processLooksLikeNode(1, failing("ENOENT")), true);
  assert.equal(await processLooksLikeNode(1, async () => Buffer.from("/usr/bin/bun\0src/cli.mjs\0")), true);
  assert.equal(await processLooksLikeNode(1, async () => Buffer.from("/usr/bin/python3\0x.py\0")), false);
});
