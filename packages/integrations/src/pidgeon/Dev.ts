import { type DeclarationMetadata, pidgeonReads, type PidgeonReadOperation } from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { Runtime } from "@patchy/runtime/core";
import type * as HttpClient from "effect/http/HttpClient";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as DevHandlers from "../DevHandlers.js";
import type * as DevDoor from "../DevDoor.js";
import { callDefinition, ConnectionNotDeclared } from "./Operations.js";

export type Simulated = DevHandlers.Simulated;
const answers: {
  readonly [K in PidgeonReadOperation]: (value: unknown) => Option.Option<typeof Schema.Json.Type>;
} = {
  "threads.list": Schema.decodeUnknownOption(pidgeonReads["threads.list"].output),
  "threads.get": Schema.decodeUnknownOption(pidgeonReads["threads.get"].output),
  "messages.get": Schema.decodeUnknownOption(pidgeonReads["messages.get"].output),
  "messages.search": Schema.decodeUnknownOption(pidgeonReads["messages.search"].output),
  "labels.list": Schema.decodeUnknownOption(pidgeonReads["labels.list"].output)
};
export const handlers = Effect.fn("PidgeonDev.handlers")(function* (
  instance: DevDoor.Instance,
  connections: (typeof DeclarationMetadata.Type)["pidgeon"],
  simulated: (write: Simulated) => Effect.Effect<void>
): Effect.fn.Return<
  { readonly "pidgeon.read": Runtime.JsonHandler; readonly "pidgeon.write": Runtime.JsonHandler },
  never,
  Cryptography.Cryptography | HttpClient.HttpClient
> {
  return yield* DevHandlers.handlers(callDefinition, {
    instance,
    connections,
    simulated,
    writable: (snapshot) => snapshot.access === "send",
    notDeclared: () => new ConnectionNotDeclared({}),
    decode: (args, value) =>
      answers[(args as { readonly operation: PidgeonReadOperation }).operation](value)
  });
});
