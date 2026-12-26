import assert from "node:assert/strict";
import test from "node:test";
import { matchedPress, pawnResult } from "../scripts/drawn-apps/proof.mjs";

test("the Qt press must land in the requested window with the claimed focus", () => {
  const behind = {event:1, window:39, active:false, key:false};
  const front = {...behind, active:true, key:true};
  assert.equal(matchedPress([behind],"front",39), undefined);
  assert.equal(matchedPress([{...front,key:false}],"front",39), undefined);
  assert.equal(matchedPress([front],"front",40), undefined);
  assert.equal(matchedPress([front],"behind",39), undefined);
  assert.equal(matchedPress([behind],"behind",39), behind);
  assert.equal(matchedPress([front],"front",39), front);
});

test("Chess requires the right change of both squares in this trial", () => {
  const before = "14 button white pawn, e2 bounds=434,201,52,49\n30 button e4 bounds=434,308,49,44";
  const after = "14 button e2 bounds=434,201,52,49\n30 button white pawn, e4 bounds=434,308,49,44";
  assert.match(pawnResult(after, after, "e"), /not proven/);
  assert.match(pawnResult(before, before, "e"), /not proven/);
  assert.match(pawnResult(before, after.split("\n")[1], "e"), /not proven/);
  assert.equal(pawnResult(before, after, "e"), "yes");
});
