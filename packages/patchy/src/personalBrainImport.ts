import { Cryptography, Secrets } from "@patchy/core";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { LocalError } from "./CliError.js";
import * as Codex from "./personalBrainCodex.js";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeThread = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    cwd: Schema.String,
    parentThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    forkedFromId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    source: Schema.optionalKey(Schema.Unknown),
    threadSource: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
);
const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({ turnId: Schema.String, item: Schema.Unknown })
);
const decodeUser = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("userMessage"),
    id: Schema.String,
    clientId: Schema.NullOr(Schema.String),
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })
    )
  })
);
const decodeAssistant = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("agentMessage"), text: Schema.String })
);
const decodeStatus = Schema.decodeUnknownOption(
  Schema.Struct({ writeFence: Schema.String, historyImport: Schema.Literal(true) })
);
const decodeResolution = Schema.decodeUnknownOption(
  Schema.Struct({ outcome: Schema.Literals(["new", "active", "forgotten"]) })
);
const decodeReceipt = Schema.decodeUnknownOption(
  Schema.Struct({
    lessonId: Schema.String,
    observationId: Schema.String,
    revision: Schema.Int,
    outcome: Schema.Literals(["created", "already_recorded"])
  })
);
const decodeObservationPage = Schema.decodeUnknownOption(
  Schema.Struct({
    observations: Schema.Array(
      Schema.Struct({ eventKey: Schema.String, sourceReference: Schema.NullOr(Schema.String) })
    ),
    cursor: Schema.NullOr(Schema.String)
  })
);
const supplied =
  /^\s*(# AGENTS\.md instructions|<environment_context>|<INSTRUCTIONS>|<turn_aborted>|<permissions instructions>|<user_instructions>|You are (?:Codex|an AI))/i;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const hasSecret = (text: string) =>
  Secrets.patterns.some(({ pattern }) => new RegExp(pattern.source, pattern.flags).test(text));
const safeSource = (text: string) =>
  Secrets.patterns.reduce(
    (value, { pattern }) =>
      value.replace(
        new RegExp(
          pattern.source,
          pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"
        ),
        "[REDACTED]"
      ),
    text
  );
const unsupported = () =>
  new LocalError({
    code: "brain_import_unsupported",
    message:
      "This Brain does not expose compatible history identity and forgetting controls. Preserve it; supported activation belongs to Brain upgrades."
  });

export const coverageExclusions = [
  "Only active and archived local Codex text history for this published repo; no hosted-account archive or other devices.",
  "Other repositories, subagents, imports/analysis sessions, attachments, images, supplied instructions and tool output are excluded.",
  "Records without verified native identity or patch scope are skipped. Source edits conflict; lessons are not synchronized.",
  "Analysis uses your configured Codex model/provider. Ephemeral execution avoids a saved analysis session; it does not promise provider-side deletion.",
  "Stopping ends this run. Saved lessons remain until forgotten; original conversations stay at source."
];

/** One authorized invocation. Persistent processing state remains entirely in the existing Brain. */
export const run = Effect.fn("PersonalBrainImport.run")(
  function* (options: {
    binary: string;
    repo: string;
    patchId: string;
    brainId: string;
    apiUrl: string;
    scan: boolean;
    maxEvents: number;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Cryptography.Cryptography;
    const repo = yield* fs
      .realPath(options.repo)
      .pipe(
        Effect.mapError(
          (cause) => new LocalError({ message: "Could not resolve the authorized repo.", cause })
        )
      );
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-brain-import-" });
    const session = yield* Codex.open(options.binary, temporary);
    const memory = yield* Codex.memory(session, options.brainId, options.apiUrl, temporary);
    const status = Effect.fn("PersonalBrainImport.status")(function* () {
      const current = decodeStatus(yield* memory.read("status"));
      if (Option.isNone(current)) return yield* unsupported();
      return current.value;
    });
    yield* status();
    const totals = {
      threads: 0,
      eligibleThreads: 0,
      excludedThreads: 0,
      unavailable: 0,
      reviewed: 0,
      created: 0,
      existing: 0,
      suppressed: 0,
      omitted: 0,
      unsupported: 0,
      oversized: 0,
      conflicts: 0,
      failed: 0,
      deferred: 0
    };
    const threads: Array<{ id: string; forkedFromId?: string | null }> = [];
    const seenThreads = new Set<string>();
    for (const archived of [false, true]) {
      const listed = yield* session.pages("thread/list", {
        archived,
        currentAccountOnly: true,
        modelProviders: []
      });
      for (const row of listed) {
        const thread = decodeThread(row);
        if (Option.isNone(thread)) {
          totals.unavailable++;
          continue;
        }
        const value = thread.value;
        if (seenThreads.has(value.id)) continue;
        seenThreads.add(value.id);
        totals.threads++;
        const sourceRoot = yield* fs.realPath(value.cwd).pipe(Effect.option);
        const relative = Option.isSome(sourceRoot) ? path.relative(repo, sourceRoot.value) : "..";
        if (
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative) ||
          value.parentThreadId ||
          typeof value.source === "object" ||
          value.threadSource?.startsWith("PATCHY_BRAIN_")
        ) {
          totals.excludedThreads++;
          continue;
        }
        threads.push(value);
        totals.eligibleThreads++;
      }
    }
    const result = () => ({
      ok: true as const,
      mode: options.scan ? ("coverage" as const) : ("import" as const),
      source: "codex" as const,
      brainId: options.brainId,
      patchId: options.patchId,
      ...totals,
      complete:
        !options.scan &&
        totals.unavailable === 0 &&
        totals.failed === 0 &&
        totals.conflicts === 0 &&
        totals.deferred === 0 &&
        totals.unsupported === 0 &&
        totals.oversized === 0,
      exclusions: coverageExclusions
    });
    if (options.scan) return result();
    // Only intentional owner-private source inspection supplies known manual aliases.
    const aliases = new Map<string, string[]>();
    let observationCursor: string | null = null;
    do {
      const page = decodeObservationPage(
        yield* memory.read("importSources", {
          ...(observationCursor === null ? {} : { cursor: observationCursor })
        })
      );
      if (Option.isNone(page)) return yield* unsupported();
      for (const observation of page.value.observations)
        if (observation.sourceReference !== null) {
          const keys = aliases.get(observation.sourceReference) ?? [];
          keys.push(observation.eventKey);
          aliases.set(observation.sourceReference, keys);
        }
      observationCursor = page.value.cursor;
    } while (observationCursor !== null);
    const seenEvents = new Set<string>();
    // Collect identities before any capture: a fork may be listed before its manual source.
    // Only maxEvents bounded text bodies survive discovery; no processing state is persisted.
    const candidates = new Map<
      string,
      {
        eventKey: string;
        sourceHash: string;
        sourceReference: string;
        authoredText: string;
        context: string;
        aliases: Set<string>;
        conflicting: boolean;
      }
    >();
    const items: Array<{ event: string; outcome: string }> = [];
    const receipts: Array<{ lessonId: string; revision: number }> = [];
    for (const thread of threads) {
      const fetched = yield* session.history(thread.id).pipe(Effect.result);
      if (fetched._tag === "Failure") {
        totals.unavailable++;
        continue;
      }
      let context = "";
      for (const row of fetched.success) {
        const entry = decodeEntry(row);
        if (Option.isNone(entry)) {
          totals.unsupported++;
          continue;
        }
        const assistant = decodeAssistant(entry.value.item);
        if (Option.isSome(assistant)) {
          context = safeSource(assistant.value.text).slice(-1500);
          continue;
        }
        const user = decodeUser(entry.value.item);
        if (Option.isNone(user)) continue;
        const text = user.value.content
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n");
        if (!text.trim() || supplied.test(text)) {
          totals.omitted++;
          continue;
        }
        // Canonical turn + client message identity survives replay/fork. Synthetic item-N ids do not.
        if (
          !uuid.test(entry.value.turnId) ||
          user.value.clientId === null ||
          !uuid.test(user.value.clientId)
        ) {
          totals.unsupported++;
          continue;
        }
        const eventKey = `codex:user:1:${entry.value.turnId}:${user.value.clientId}`;
        const fingerprint = yield* crypto.sha256(eventKey);
        const sourceReference = `codex://threads/${thread.id}/turns/${entry.value.turnId}/messages/${user.value.clientId}`;
        const oldReference = `codex://threads/${thread.id}/items/${user.value.id}`;
        const legacyAliases = aliases.get(oldReference) ?? [];
        const ambiguousLegacy = legacyAliases.length > 0 && !uuid.test(user.value.id);
        const knownAliases = [
          ...new Set([
            ...(aliases.get(sourceReference) ?? []),
            ...(ambiguousLegacy ? [] : legacyAliases)
          ])
        ];
        const previous = candidates.get(eventKey);
        if (previous !== undefined) {
          for (const key of knownAliases) previous.aliases.add(key);
          if (ambiguousLegacy) previous.conflicting = true;
          if ((yield* crypto.sha256(text)) !== previous.sourceHash) previous.conflicting = true;
          continue;
        }
        if (seenEvents.has(eventKey)) continue;
        seenEvents.add(eventKey);
        if (text.length > 60_000) {
          totals.oversized++;
          items.push({ event: fingerprint, outcome: "oversized" });
          continue;
        }
        if (candidates.size >= options.maxEvents) {
          totals.deferred++;
          continue;
        }
        candidates.set(eventKey, {
          eventKey,
          sourceHash: yield* crypto.sha256(text),
          sourceReference,
          authoredText: safeSource(text),
          context,
          aliases: new Set(knownAliases),
          conflicting: ambiguousLegacy
        });
      }
    }
    for (const event of candidates.values()) {
      const fingerprint = yield* crypto.sha256(event.eventKey);
      if (event.conflicting) {
        totals.conflicts++;
        items.push({ event: fingerprint, outcome: "source_conflict" });
        continue;
      }
      const identity = {
        eventKey: event.eventKey,
        aliases: [...event.aliases],
        sourceHash: event.sourceHash
      };
      const attempted = yield* Effect.gen(function* () {
        const before = yield* status();
        const resolution = decodeResolution(
          yield* memory.change("resolveEvent", { ...identity, expectedFence: before.writeFence })
        );
        if (Option.isNone(resolution)) return yield* unsupported();
        if (resolution.value.outcome === "active") {
          totals.existing++;
          return "existing";
        }
        if (resolution.value.outcome === "forgotten") {
          totals.suppressed++;
          return "suppressed";
        }
        const prepared = yield* status();
        const draft = yield* Codex.analyze(options.binary, memory.servers, {
          patchId: options.patchId,
          authoredText: event.authoredText,
          nearbyAssistantContext_not_user_evidence: event.context
        });
        totals.reviewed++;
        if (draft === null) {
          totals.omitted++;
          return "omitted";
        }
        if (hasSecret(encode(draft))) {
          totals.failed++;
          return "contains_secret";
        }
        const receipt = decodeReceipt(
          yield* memory.change("remember", {
            ...identity,
            ...draft,
            sourceReference: event.sourceReference,
            patchId: options.patchId,
            expectedFence: prepared.writeFence
          })
        );
        if (Option.isNone(receipt)) return yield* unsupported();
        if (receipt.value.outcome === "created") totals.created++;
        else totals.existing++;
        receipts.push({ lessonId: receipt.value.lessonId, revision: receipt.value.revision });
        return receipt.value.outcome;
      }).pipe(Effect.result);
      if (attempted._tag === "Failure") {
        if (attempted.failure.code === "source_forgotten") totals.suppressed++;
        else if (attempted.failure.code === "source_conflict") totals.conflicts++;
        else totals.failed++;
        items.push({ event: fingerprint, outcome: attempted.failure.code ?? "failed" });
      } else items.push({ event: fingerprint, outcome: attempted.success });
    }
    return { ...result(), receipts, items };
  },
  Effect.mapError((cause) =>
    cause._tag === "LocalError"
      ? cause
      : new LocalError({
          code: "history_import_unavailable",
          message: "Could not prepare bounded history import.",
          cause
        })
  )
);
