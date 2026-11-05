import assert from "node:assert/strict";
import test from "node:test";
import { frameShowsMotion, hostSeconds, minimizedDecision, resolveDisplay } from "../src/frame-filter.mjs";

const timebase = { numer: 125, denom: 3 };
const addMach = 500_000;
const addUptime = 120_000;
const clocks = { addMach, addUptime, ...timebase };

function ticks(seconds) {
  return (seconds * 1e9 * timebase.denom) / timebase.numer;
}

test("mach ticks convert with the timebase, not as uptime seconds", () => {
  const seconds = hostSeconds(ticks(addMach + 0.04), timebase.numer, timebase.denom);
  assert.ok(Math.abs(seconds - (addMach + 0.04)) < 1e-6);
});

test("a tick count is matched to the mach clock, not uptime", () => {
  const resolved = resolveDisplay(ticks(addMach + 0.05), clocks);
  assert.equal(resolved.name, "mach");
  assert.equal(resolved.kind, "ticks");
  assert.ok(resolved.seconds > addMach);
});

test("content rect growth accepts a complete frame", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 140, height: 330, display: ticks(addMach - 0.2) },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "rect");
});

test("the same rect captured before AXAddToStage is not motion", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, display: ticks(addMach - 0.03) },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, false);
  assert.equal(verdict.reason, "before");
});

test("the same rect displayed after AXAddToStage is motion", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, display: ticks(addMach + 0.02) },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "display");
  assert.equal(verdict.clock, "mach-ticks");
  assert.ok(verdict.deltaMs > 0);
});

test("a CMTime dictionary on the mach clock is display time", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, display: { value: Math.round((addMach + 0.04) * 1e9), timescale: 1e9 } },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "display");
  assert.equal(verdict.clock, "mach-cmtime");
});

test("idle and blank frames are not motion even when the rect changed", () => {
  for (const status of [1, 2, 3, 4, 5]) {
    const verdict = frameShowsMotion(
      { status, width: 200, height: 400, display: ticks(addMach + 1) },
      { width: 23, height: 124 },
      clocks,
    );
    assert.equal(verdict.accept, false, String(status));
    assert.equal(verdict.reason, "status");
  }
});

test("an unknown status still accepts a changed rect", () => {
  const verdict = frameShowsMotion(
    { status: null, width: 80, height: 244 },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "rect");
});

test("scale change accepts when the rect is unchanged", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, scale: 1, display: ticks(addMach - 1) },
    { width: 23, height: 124, scale: 2 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "scale");
});

test("a display value on neither clock is not motion", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, display: 12 },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, false);
  assert.equal(verdict.reason, "clock");
});

test("no display time and a changed rect is motion", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 182, height: 386, display: null },
    { width: 170, height: 240 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "rect");
});

test("no display time and the same rect is not a clock rejection", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 170, height: 240, display: null },
    { width: 170, height: 240 },
    clocks,
  );
  assert.equal(verdict.accept, false);
  assert.equal(verdict.reason, "same");
});

test("AXMinimized true is minimized even when the frames match", () => {
  const decision = minimizedDecision({
    axMinimized: true, axWidth: 610, axHeight: 860, cgWidth: 610, cgHeight: 860,
  });
  assert.equal(decision.minimized, true);
  assert.equal(decision.reason, "ax");
});

test("a strip thumbnail with another app front is parked, not minimized", () => {
  const decision = minimizedDecision({
    axMinimized: false, axWidth: 610, axHeight: 860, cgWidth: 64, cgHeight: 127, appIsFront: false,
  });
  assert.equal(decision.minimized, false);
  assert.equal(decision.reason, "parked");
});

test("a strip thumbnail while that app is front is minimized", () => {
  const decision = minimizedDecision({
    axMinimized: false, axWidth: 610, axHeight: 860, cgWidth: 64, cgHeight: 130, appIsFront: true,
  });
  assert.equal(decision.minimized, true);
  assert.equal(decision.reason, "front-strip");
});

test("a window whose accessibility frame is already the thumbnail is not minimized", () => {
  const decision = minimizedDecision({
    axMinimized: false, axWidth: 64, axHeight: 130, cgWidth: 64, cgHeight: 130,
  });
  assert.equal(decision.minimized, false);
  assert.equal(decision.reason, "shown");
});

test("an on-stage window is not minimized", () => {
  const decision = minimizedDecision({
    axMinimized: false, axWidth: 610, axHeight: 860, cgWidth: 610, cgHeight: 860,
  });
  assert.equal(decision.minimized, false);
  assert.equal(decision.reason, "shown");
});

test("mach ticks stored as a CMTime with timescale 1 convert with the timebase", () => {
  const verdict = frameShowsMotion(
    {
      status: 0,
      width: 170,
      height: 240,
      display: { value: ticks(addMach + 0.04), timescale: 1 },
    },
    { width: 170, height: 240 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.reason, "display");
  assert.equal(verdict.clock, "mach-ticks");
  assert.equal(verdict.source, "attachment");
});

test("an attachment on neither clock falls back to the PTS", () => {
  const verdict = frameShowsMotion(
    {
      status: 0,
      width: 170,
      height: 240,
      display: 12,
      pts: ticks(addMach + 0.05),
    },
    { width: 170, height: 240 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.source, "pts");
  assert.equal(verdict.clock, "mach-ticks");
});

test("host arrival is used when neither attachment nor PTS lines up", () => {
  const verdict = frameShowsMotion(
    {
      status: 0,
      width: 170,
      height: 240,
      display: 12,
      pts: 12,
      arrived: addMach + 0.02,
    },
    { width: 170, height: 240 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.source, "host");
  assert.equal(verdict.clock, "mach-seconds");
});

test("uptime seconds are used when that is the nearer clock", () => {
  const verdict = frameShowsMotion(
    { status: 0, width: 23, height: 124, display: addUptime + 0.03 },
    { width: 23, height: 124 },
    clocks,
  );
  assert.equal(verdict.accept, true);
  assert.equal(verdict.clock, "uptime-seconds");
});
