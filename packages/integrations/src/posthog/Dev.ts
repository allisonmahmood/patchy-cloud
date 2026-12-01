/**
 * PostHog's dev binding is the real connection (ADR-0013): `patchy dev` sends each query to the
 * instance's dev door as the machine token's person, whichever local viewer asked. PostHog can't
 * write, so every operation it has reads live.
 */
import { posthogWire } from "@patchy/api";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as DevDoor from "../DevDoor.js";
import { readHandlers, type ReadHandlers } from "../DevReadHandlers.js";
import { ConnectionNotDeclared } from "./Operations.js";

export const handlers = (
  instance: DevDoor.Instance
): Effect.Effect<ReadHandlers<typeof posthogWire>, never, HttpClient.HttpClient> =>
  readHandlers(posthogWire, { instance, notDeclared: () => new ConnectionNotDeclared({}) });
