import assert from "node:assert/strict";
import test from "node:test";
import { profileNameFromLocalState } from "../src/browser/chrome-profile.mjs";

test("the Chrome profile name is the last-used Local State entry", () => {
  assert.equal(profileNameFromLocalState({
    profile: {
      last_used: "Default",
      info_cache: {
        Default: { name: "Your Chrome" },
        "Profile 1": { name: "Work" },
      },
    },
  }), "Your Chrome");
  assert.equal(profileNameFromLocalState({
    profile: { last_used: "Profile 1", info_cache: { "Profile 1": { name: "Work" } } },
  }), "Work");
  assert.equal(profileNameFromLocalState({ profile: { info_cache: {} } }), null);
  assert.equal(profileNameFromLocalState({}), null);
  assert.equal(profileNameFromLocalState({
    profile: {
      profiles_order: ["Default"],
      info_cache: { Default: { name: "Beta Chrome" } },
    },
  }), "Beta Chrome");
  assert.equal(profileNameFromLocalState({
    profile: { info_cache: { Default: { name: "Only Default" } } },
  }), "Only Default");
});
