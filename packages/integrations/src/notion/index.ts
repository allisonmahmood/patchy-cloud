import { NotionSnapshot } from "@patchy/api";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { defineIntegration } from "../definition.js";
import * as Operations from "./Operations.js";
import * as Source from "./Source.js";
export { generate } from "./Generate.js";
import { generate } from "./Generate.js";
export const reaches = (snapshot: NotionSnapshot) =>
  snapshot.dataSources.map(({ id, key }) => ({ id, name: key }));
const metadata = {
  schema: NotionSnapshot,
  discover: Effect.fn("Notion.discover")(function* (credentials: Source.Credentials) {
    return yield* (yield* Source.Source).inspect(
      Redacted.make(credentials.key),
      "read",
      credentials.workspaceId
    );
  })
};
export const notion: typeof Operations.callDefinition & {
  readonly name: "notion";
  readonly modes: readonly ["company"];
  readonly credentials: typeof Source.Credentials;
  readonly metadata: typeof metadata;
  readonly generate: typeof generate;
  readonly reaches: typeof reaches;
} = {
  ...defineIntegration({
    ...Operations.callDefinition,
    name: "notion",
    modes: ["company"],
    credentials: Source.Credentials,
    metadata,
    generate
  }),
  reaches
};
