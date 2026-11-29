import { liveDevRows, type LiveDevRow } from "./integrationWires.js";
import * as Schema from "effect/Schema";
import { imapStageAttachment } from "./imap.js";
import { ModelsDecideArgs, ModelsGenerateArgs } from "./models.js";
import { FileContentType } from "./schemas.js";

/** Where `patchy dev` sends a read, under the instance's `/api`. */
export const DEV_READ_PATH = "/connections/dev-read";
/** Where `patchy dev` fetches an attachment's bytes, under the instance's `/api`. */
export const DEV_ATTACHMENT_PATH = "/connections/dev-attachment";
/** The response header carrying a dev attachment's `DevAttachmentMeta`, as base64url JSON. */
export const DEV_ATTACHMENT_HEADER = "patchy-attachment";
/** Where `patchy dev` sends a model call, under the instance's `/api`. */
export const DEV_MODEL_PATH = "/connections/dev-model";

/**
 * A `patchy dev` read of an integration that dev reads live (ADR-0013). The repo's manifest only
 * routed it to this connection: the machine token decides the company and the person, and the
 * instance checks the connection itself.
 */
const DevReadConnection = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  handle: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  /**
   * The snapshot revision the repo was generated from, for an integration that decodes by it:
   * the instance reads that snapshot of that connection, so a client generated before a Refresh
   * decodes as generated.
   */
  revision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
});

/** What the instance reads before logging the call, so a refused operation or argument is logged too. */
export const DevReadEnvelope = Schema.Struct({
  op: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,31}\.[A-Za-z]{1,32}$/)),
  connection: DevReadConnection,
  args: Schema.Unknown
}).annotate({ identifier: "DevReadEnvelope" });
export type DevReadEnvelope = typeof DevReadEnvelope.Type;

type DevReadMember<R extends LiveDevRow> = R extends LiveDevRow
  ? Schema.Struct<{
      readonly op: Schema.Literal<R["op"]>;
      readonly connection: typeof DevReadConnection;
      readonly args: R["input"];
    }>
  : never;

/** Every operation explicitly allowed to read live, in released order. */
export const DevRead = Schema.Union(
  liveDevRows.map(
    (row) =>
      Schema.Struct({
        op: Schema.Literal(row.op),
        connection: DevReadConnection,
        args: row.input
      }) as DevReadMember<typeof row>
  )
).annotate({ identifier: "DevRead" });
export type DevRead = typeof DevRead.Type;

/**
 * A `patchy dev` attachment: the instance downloads the part as a published stage does and answers
 * its bytes, at most `files.stage.bytes`, for the dev daemon to stage in its own store.
 */
export const DevAttachment = Schema.Struct({
  op: Schema.Literal("imap.stageAttachment"),
  connection: DevReadConnection,
  args: imapStageAttachment.input
}).annotate({ identifier: "DevAttachment" });
export type DevAttachment = typeof DevAttachment.Type;

/**
 * A `patchy dev` model call: a real call on the provider an admin mapped the role to, made as the
 * machine token's person. `connection` only routes it to the role; `args` are the runtime
 * operation's without its alias. `expiresAt`, epoch milliseconds, is the local action's deadline:
 * it can only shorten the instance's own ceiling, an action's deadline from when the call
 * arrived. The instance applies the model cut-off before it, once.
 */
const devModel = <const Name extends "decide" | "generate", Args extends Schema.Top>(
  name: Name,
  args: Args
) =>
  Schema.Struct({
    op: Schema.Literal(`models.${name}`),
    connection: DevReadConnection,
    args,
    expiresAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  });
export const DevModelCall = Schema.Union([
  devModel("decide", ModelsDecideArgs),
  devModel("generate", ModelsGenerateArgs)
]).annotate({ identifier: "DevModelCall" });
export type DevModelCall = typeof DevModelCall.Type;

/** What the instance says of the bytes it answers, so the daemon can tell a cut transfer. */
export const DevAttachmentMeta = Schema.Struct({
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  contentType: FileContentType,
  filename: Schema.NullOr(Schema.String)
});
export type DevAttachmentMeta = typeof DevAttachmentMeta.Type;
