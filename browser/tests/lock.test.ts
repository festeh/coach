import assert from "node:assert/strict";
import { test } from "node:test";
import { formatLeft } from "../src/lib/format";
import { lockStatus, lockTimes } from "../src/lib/lock";

const NOW = Date.UTC(2027, 0, 1, 12, 0);

function message(focus: number, release: number | null) {
  return {
    type: "focusing",
    focusing: focus > 0,
    since_last_change: 0,
    focus_time_left: focus,
    agent_release_time_left: release
  };
}

const statusAfter = (focus: number, release: number | null, seconds: number) =>
  lockStatus(lockTimes(message(focus, release), NOW), NOW + seconds * 1000);

test("nothing running means locked, with no time", () => {
  assert.deepEqual(statusAfter(0, null, 0), { state: "locked", left: 0 });
});

test("a release counts down from one message, then locks", () => {
  assert.deepEqual(statusAfter(0, 600, 0), { state: "released", left: 600 });
  assert.deepEqual(statusAfter(0, 600, 599), { state: "released", left: 1 });
  assert.deepEqual(statusAfter(0, 600, 600), { state: "locked", left: 0 });
});

test("a focus session counts down, then the lock stays", () => {
  assert.deepEqual(statusAfter(1500, null, 60), { state: "focus", left: 1440 });
  assert.deepEqual(statusAfter(1500, null, 1500), { state: "locked", left: 0 });
});

test("a focus session hides a release until it ends", () => {
  assert.deepEqual(statusAfter(60, 300, 30), { state: "focus", left: 30 });
  assert.deepEqual(statusAfter(60, 300, 60), { state: "released", left: 240 });
});

test("a started second counts as a whole one", () => {
  assert.equal(statusAfter(0, 600, 0.4).left, 600);
});

test("time left reads in minutes, and in seconds for the last one", () => {
  assert.deepEqual([754, 61, 60, 59, 1].map(formatLeft), ["13 min", "2 min", "1 min", "59 s", "1 s"]);
  assert.deepEqual([3600, 3601, 5400].map(formatLeft), ["1 h", "1 h 1 min", "1 h 30 min"]);
});
