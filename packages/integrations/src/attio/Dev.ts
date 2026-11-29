import { attioWire } from "@patchy/api";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as DevDoor from "../DevDoor.js";
import { readHandlers, type ReadHandlers } from "../DevReadHandlers.js";
import { ConnectionNotDeclared } from "./Operations.js";

export const handlers = (
  instance: DevDoor.Instance
): Effect.Effect<ReadHandlers<typeof attioWire>, never, HttpClient.HttpClient> =>
  readHandlers(attioWire, { instance, notDeclared: () => new ConnectionNotDeclared({}) });
