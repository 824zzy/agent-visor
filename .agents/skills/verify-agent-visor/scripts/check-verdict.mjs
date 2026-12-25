#!/usr/bin/env node
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verdict } from "./verify.mjs";

const pill = { label: "7d 8%", weeklyDescription: "weekly 8 percent remaining", stale: false, visible: true };
const observe = (...controls) => ({ panelCount: 3, controls });
for (const [name, reference, observation, expected] of [
  ["weekly only", 8, observe(pill), "PASS"],
  ["two windows", 8, observe({ ...pill, label: "5h 95% | 7d 8%" }), "PASS"],
  ["wrong week with matching five-hour value", 8, observe({ ...pill, label: "5h 8% | 7d 18%" }), "FAIL"],
  ["wrong spoken percentage", 8, observe({ ...pill, weeklyDescription: "weekly 80 percent remaining" }), "FAIL"],
  ["missing", 8, observe(), "FAIL"],
  ["duplicate", 8, observe(pill, pill), "FAIL"],
  ["hidden", 8, observe({ ...pill, visible: false }), "FAIL"],
  ["stale", 8, observe({ ...pill, stale: true }), "FAIL"],
  ["no reference", undefined, observe(pill), "INCONCLUSIVE"],
  ["unreadable UI", 8, { blocked: "No Accessibility" }, "INCONCLUSIVE"],
  ["no visible menu", 8, { panelCount: 0, controls: [] }, "INCONCLUSIVE"],
]) {
  test(name, () => assert.equal(verdict(reference, observation)[0], expected));
}
