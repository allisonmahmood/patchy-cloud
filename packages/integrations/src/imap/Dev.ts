/**
 * IMAP's dev binding is the real mailbox (ADR-0013): mail a builder's agent invents never
 * resembles a company's. `patchy dev` sends each read to the instance's dev door as the machine
 * token's person, whichever local viewer asked; the instance borrows a session from the same pool
 * and gates published patches use. Nothing can change the mailbox through Patchy, so every
 * operation reads live.
 *
 * An attachment comes back as bytes over the door's private transport, at most
 * `files.stage.bytes`, and is staged in the local store once its size and sha256 match what the
 * instance stated: a transfer that ends short, differs or runs over stages nothing. A local
 * staging quota already full refuses before the door is asked, so nothing is downloaded for it.
 */
import { ImapStageAttachment, imapStageAttachment, imapWire } from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { ContractLimits } from "@patchy/limits";
import { Binding, FileStaging, Runtime } from "@patchy/runtime/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { readHandlers } from "../DevReadHandlers.js";
import * as DevDoor from "../DevDoor.js";
import { ConnectionNotDeclared } from "./Operations.js";

const encodeStaged = Schema.encodeEffect(imapStageAttachment.output);

/**
 * The reads and the stage for `patchy dev`: the local manifest routes, the instance reads, and an
 * attachment stages in `staging`, the dev daemon's own store.
 */
export const handlers = Effect.fn("ImapDev.handlers")(function* (
  instance: DevDoor.Instance,
  staging: FileStaging.FileStaging["Service"]
) {
  const http = yield* HttpClient.HttpClient;
  const cryptography = yield* Cryptography.Cryptography;
  const stage = ({ connection: alias, ...args }: typeof ImapStageAttachment.Type) =>
    Effect.gen(function* () {
      const binding = yield* Binding.Binding;
      const declaration = binding.manifest.uses[alias];
      if (!Object.hasOwn(binding.manifest.uses, alias) || declaration?.kind !== "imap")
        return yield* new ConnectionNotDeclared({});
      // A full local quota refuses before the instance downloads anything for it.
      yield* staging.admits(binding, 1);
      const maxBytes = yield* ContractLimits.get("files.stage.bytes");
      const { bytes, meta } = yield* DevDoor.attachment(
        instance,
        {
          op: "imap.stageAttachment",
          connection: { id: declaration.id, handle: declaration.handle },
          args
        },
        maxBytes
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(Cryptography.Cryptography, cryptography)
      );
      const staged = yield* staging.stage(binding, bytes, meta.contentType);
      return yield* encodeStaged({
        ok: true,
        upload: staged.upload,
        size: staged.upload.size,
        sha256: staged.sha256,
        contentType: staged.upload.contentType,
        filename: meta.filename
      }).pipe(Effect.mapError((cause) => new Runtime.SourceUnavailable({ cause })));
    });
  const handler = <I extends Schema.Top & Schema.Codec<unknown, unknown>>(
    input: I,
    run: (
      args: I["Type"]
    ) => Effect.Effect<typeof Schema.Json.Type, Runtime.RuntimeError, Binding.Binding>,
    tracksEffect?: true
  ) =>
    Runtime.handler(
      {
        kind: "integration",
        access: imapWire.operations.stageAttachment.access,
        argsLimitId: imapWire.operations.stageAttachment.argsLimitId,
        input,
        output: Schema.Json,
        ...(tracksEffect ? { tracksEffect } : {})
      },
      run
    );
  return {
    ...(yield* readHandlers(imapWire, {
      instance,
      notDeclared: () => new ConnectionNotDeclared({})
    })),
    "imap.stageAttachment": handler(ImapStageAttachment, stage, true)
  };
});
