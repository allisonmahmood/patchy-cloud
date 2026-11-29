/**
 * GitHub's dev binding is the real connection (ADR-0013): invented CI runs, logs and pull requests
 * never resemble a company's. `patchy dev` sends each read to the instance's dev door as the
 * machine token's person, whichever local viewer asked, and the instance reads the connection's
 * current set, so no revision rides along. GitHub can't be written through Patchy, so every
 * operation reads live.
 */
import { githubWire } from "@patchy/api";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as DevDoor from "../DevDoor.js";
import { readHandlers, type ReadHandlers } from "../DevReadHandlers.js";
import { ConnectionNotDeclared } from "./Errors.js";

export const handlers = (
  instance: DevDoor.Instance
): Effect.Effect<ReadHandlers<typeof githubWire>, never, HttpClient.HttpClient> =>
  readHandlers(githubWire, { instance, notDeclared: () => new ConnectionNotDeclared({}) });
