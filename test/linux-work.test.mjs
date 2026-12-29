import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

for (const [operation, expected] of [["loading", [1, 0, 0]], ["scroll", [1, 0, 1]]]) {
  test("Linux " + operation + " walks once and reads no field contents", { skip: process.platform === "win32" }, () => {
    const result = execFileSync("python3", ["test/fixtures/linux-work.py", operation], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), expected);
  });
}
