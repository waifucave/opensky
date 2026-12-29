import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

for (const [operation, expected] of [["loading", [1, 0, 0]], ["scroll", [1, 0, 1]]]) {
  test("Linux " + operation + " walks once and reads no field contents", { skip: process.platform === "win32" }, () => {
    const result = execFileSync("python3", ["test/fixtures/linux-work.py", operation], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result), expected);
  });
}

test("a number of the Linux list stays with its element when another comes in before it, and says so when it is gone", { skip: process.platform === "win32" }, () => {
  const { pressed, answers } = JSON.parse(execFileSync("python3", ["test/fixtures/linux-elements.py"], { encoding: "utf8" }));
  assert.deepEqual(answers, ["background", "element_not_found: That element is gone. Read the app's state again.", "background"]);
  assert.deepEqual(pressed, ["Save", "Delete"]);
});

test("a Linux slider is set, and a bar that stays as it is says that nothing changed", { skip: process.platform === "win32" }, () => {
  assert.deepEqual(JSON.parse(execFileSync("python3", ["test/fixtures/linux-elements.py", "value"], { encoding: "utf8" })), [["background", 70], ["Element value did not change", 30]]);
});
