import assert from "node:assert/strict";
import test from "node:test";
import { WeightedMemory } from "./weighted-memory.js";

test("WeightedMemory keeps sticky context and decays older records", () => {
  const memory = new WeightedMemory<string>({
    positionDecay: 0.5,
    minWeight: 0.01,
    maxItems: 10
  });

  memory.remember("studio style", { timestamp: 1, weight: 0.3, sticky: true });
  memory.remember("older record", { timestamp: 2, weight: 1 });
  memory.remember("newer record", { timestamp: 3, weight: 1 });

  const active = memory.active({ now: 4 });
  assert.equal(active.find((entry) => entry.value === "studio style")?.effectiveWeight, 0.3);
  assert.equal(active.find((entry) => entry.value === "newer record")?.effectiveWeight, 1);
  assert.equal(active.find((entry) => entry.value === "older record")?.effectiveWeight, 0.5);
});
