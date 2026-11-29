import { it, assert } from "@effect/vitest";
import { pidgeonWire } from "@patchy/api";
import * as Call from "./Call.js";
import { defineIntegration } from "./definition.js";
import { pidgeon } from "./pidgeon/index.js";

it("requires a runnable implementation and simulation for every write wire row", () => {
  assert.strictEqual(pidgeon.operations.write.simulate instanceof Function, true);
  const missingRead = { ...pidgeon, operations: { write: pidgeon.operations.write } };
  const { simulate: _simulate, ...writeWithoutSimulation } = pidgeon.operations.write;
  const missingSimulation = {
    ...pidgeon,
    operations: { ...pidgeon.operations, write: writeWithoutSimulation }
  };
  const rejectedExamples = () => {
    // @ts-expect-error The read wire row has no runnable row.
    defineIntegration(missingRead);
    // @ts-expect-error Every write wire row must simulate in dev.
    defineIntegration(missingSimulation);
    // @ts-expect-error The write builder also requires simulation.
    Call.write(writeWithoutSimulation);
  };
  assert.isFunction(rejectedExamples);
  assert.isFunction(_simulate);
  assert.strictEqual(pidgeon.wire, pidgeonWire);
});
