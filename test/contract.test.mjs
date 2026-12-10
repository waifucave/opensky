import assert from "node:assert/strict";
import test from "node:test";
import { runContract, BEHAVIORS } from "../contract/contract.mjs";

test("contract behaviors pass", async () => {
  const results = await runContract();
  const failed = results.filter((result) => result.status !== "pass");
  assert.deepEqual(failed, [], failed.map((result) => `${result.id}: ${result.detail}`).join("\n"));
  assert.deepEqual(results.map((result) => result.id).sort(), [...BEHAVIORS].sort());
});
