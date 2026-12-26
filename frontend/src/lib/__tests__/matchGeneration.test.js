import { test } from "node:test";
import assert from "node:assert/strict";
import { isCurrentMatchGeneration } from "../matchGeneration.js";

test("Ask the Match accepts an answer for the displayed match generation", () => {
  const snapshot = { instanceId: "demo-physical-4", generation: 4 };
  assert.equal(isCurrentMatchGeneration({ instanceId: "demo-physical-4", generation: 4 }, snapshot), true);
});

test("Ask the Match rejects an answer after the match generation changes", () => {
  const snapshot = { instanceId: "demo-physical-5", generation: 5 };
  assert.equal(isCurrentMatchGeneration({ instanceId: "demo-physical-4", generation: 4 }, snapshot), false);
  assert.equal(isCurrentMatchGeneration({ instanceId: "demo-physical-5", generation: 4 }, snapshot), false);
  assert.equal(isCurrentMatchGeneration(null, snapshot), false);
});
