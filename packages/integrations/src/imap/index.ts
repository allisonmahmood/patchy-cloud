import { ImapSnapshot } from "@patchy/api";
import * as Effect from "effect/Effect";
import { defineIntegration } from "../definition.js";
import { generate } from "./Generate.js";
import { operations, callDefinition } from "./Operations.js";
import * as Source from "./Source.js";

const metadata = {
  schema: ImapSnapshot,
  discover: Effect.fn("Imap.metadata.discover")(function* (credentials: Source.Credentials) {
    const source = yield* Source.Source;
    return yield* source.inspect(Source.settings(credentials));
  })
};

export const imap: typeof callDefinition & {
  readonly name: "imap";
  readonly modes: readonly ["company"];
  readonly credentials: typeof Source.Credentials;
  readonly metadata?: typeof metadata;
  readonly operations: typeof operations;
  readonly generate: typeof generate;
} = defineIntegration({
  ...callDefinition,
  name: "imap",
  modes: ["company"],
  credentials: Source.Credentials,
  metadata,
  operations,
  generate
});
