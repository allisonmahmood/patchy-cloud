/**
 * The state dir: everything the CLI remembers between runs, filed per
 * instance. `credentials.json` holds one token per instance, `device-login.json`
 * its pending login, `patches.json` one cache entry per instance and file,
 * `config.json` the saved instance URL, and `look-preview.html` the latest `patchy look preview`,
 * replaced by each one.
 *
 * Host-keyed files are read without interpreting the other instances'
 * entries, so a write is a real merge — an entry this command neither reads
 * nor understands is carried across untouched — and corruption over there can
 * neither block publishing here nor be mistaken for a reason to discard it.
 * Only whole-document problems are errors, because only those say nothing
 * survives. A file in the retired single-instance format fails closed
 * everywhere: the token it holds is the only key to the pages it created.
 */
// @effect-diagnostics nodeBuiltinImport:off -- homedir is OS-owned; FileSystem.remove cannot remove only an empty directory.
import { homedir } from "node:os";
import { rmdir } from "node:fs/promises";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { PublishRequest } from "@patchy/api";
import { Cryptography } from "@patchy/core";
import { LocalError } from "./CliError.js";

const Machine = Schema.Struct({ id: Schema.String, name: Schema.String });
export const HostCredential = Schema.Union([
  Schema.Struct({
    token: Schema.NonEmptyString,
    updatedAt: Schema.optionalKey(Schema.String),
    source: Schema.Literal("login"),
    machine: Machine
  }),
  Schema.Struct({
    token: Schema.NonEmptyString,
    updatedAt: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(Schema.Literal("auth-set"))
  })
]);
export type HostCredential = typeof HostCredential.Type;

export class PendingLogin extends Schema.Class<PendingLogin>("PendingLogin")({
  deviceCode: Schema.NonEmptyString,
  userCode: Schema.NonEmptyString,
  verificationUrl: Schema.String,
  verificationUrlBare: Schema.String,
  interval: Schema.Number.check(Schema.isGreaterThan(0)),
  expiresAt: Schema.String,
  /** The setup line this login was started from, so a rerun with another line starts afresh. */
  setupLink: Schema.optionalKey(Schema.String)
}) {}
const decodePendingLogin = Schema.decodeUnknownEffect(PendingLogin);

/** One entry of `patches.json`, keyed per instance then per absolute file path. */
export class CachedPatch extends Schema.Class<CachedPatch>("CachedPatch")({
  patchId: Schema.NonEmptyString,
  publicUrl: Schema.String,
  latestVersionNumber: Schema.Number,
  updatedAt: Schema.String
}) {}

/** Everything needed to replay and apply a publish, never the credential used to send it. */
export class PendingPublish extends Schema.Class<PendingPublish>("PendingPublish")({
  request: PublishRequest,
  ownerUserId: Schema.NonEmptyString,
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
  target: Schema.Union([
    Schema.Struct({ mode: Schema.Literal("repo") }),
    Schema.Struct({
      mode: Schema.Literal("file"),
      file: Schema.String,
      explicitPatch: Schema.Boolean
    })
  ])
}) {}
const decodePendingPublish = Schema.decodeUnknownEffect(PendingPublish);
const encodePendingPublish = Schema.encodeUnknownEffect(PendingPublish);
/** An attempt an older patchy saved for a tier 0 page, which no manifest can carry now. */
const isTierZeroAttempt = Schema.is(
  Schema.Struct({
    request: Schema.Struct({ manifest: Schema.Struct({ tier: Schema.Literal(0) }) })
  })
);
// Effect exposes ENOTEMPTY through its Node cause today. An unfamiliar wrapper fails closed
// instead of treating an unknown filesystem failure as a harmless occupied-slot race.
const isOccupiedDirectory = Schema.is(
  Schema.Struct({
    reason: Schema.Struct({
      cause: Schema.Struct({ code: Schema.Literals(["ENOTEMPTY", "EEXIST"]) })
    })
  })
);
const isEmptySlotRace = Schema.is(
  Schema.Struct({ code: Schema.Literals(["ENOENT", "ENOTEMPTY", "EEXIST"]) })
);

/**
 * An entry written before the wire renamed `draftId` to `patchId` is the same
 * page: read as-is, rewritten under the new key on the next publish.
 */
const StoredPatch = Schema.Struct({
  patchId: Schema.optionalKey(Schema.NonEmptyString),
  draftId: Schema.optionalKey(Schema.NonEmptyString),
  publicUrl: Schema.String,
  latestVersionNumber: Schema.Number,
  updatedAt: Schema.String
});

const Hosts = Schema.Record(Schema.String, Schema.Unknown);
const HostKeyed = Schema.Struct({ hosts: Hosts });
const Files = Schema.Struct({
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
});
const SavedConfig = Schema.Struct({ apiUrl: Schema.optionalKey(Schema.String) });
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeSync(Json);
const isRecord = Schema.is(Hosts);
const decodeHostKeyed = Schema.decodeUnknownEffect(HostKeyed);
const decodeSavedConfig = Schema.decodeUnknownEffect(SavedConfig);
const decodeHostCredential = Schema.decodeUnknownEffect(HostCredential);
const decodeFiles = Schema.decodeUnknownEffect(Files);
const decodeStoredPatch = Schema.decodeUnknownEffect(StoredPatch);
const decodeStoredPatchOption = Schema.decodeUnknownOption(StoredPatch);
const encodeCachedPatch = Schema.encodeSync(CachedPatch);

/** The moment an entry was written, as the ISO string the files have always held. */
export const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** Errors for a host-keyed state file, all at the level of the whole document. */
interface HostKeyedErrors {
  readonly unreadable: string;
  readonly invalid: string;
  readonly legacy: string;
}

export class State extends Context.Service<
  State,
  {
    readonly dir: string;
    readonly credentialsPath: string;
    /** Replaces `look-preview.html` with this page and returns its path. */
    readonly writeLookPreview: (html: string) => Effect.Effect<string, LocalError>;
    readonly readConfigUrl: Effect.Effect<Option.Option<string>>;
    readonly saveConfigUrl: (apiUrl: string) => Effect.Effect<void, LocalError>;
    /** The token stored for one instance; a neighbouring instance's entry is never parsed. */
    readonly readCredential: (
      apiUrl: string
    ) => Effect.Effect<Option.Option<HostCredential>, LocalError>;
    /**
     * Saves a key from `login` or `auth set`. A file with no salvageable host
     * map is overwritten — `auth set` is the documented way to replace
     * credentials that cannot be read — but a retired flat file still fails
     * closed, and every other instance's entry is kept verbatim.
     */
    readonly saveCredential: (
      apiUrl: string,
      token: Redacted.Redacted,
      metadata:
        | { readonly source: "auth-set" }
        | {
            readonly source: "login";
            readonly machine: typeof Machine.Type;
          }
    ) => Effect.Effect<void, LocalError>;
    readonly forgetCredential: (apiUrl: string) => Effect.Effect<void, LocalError>;
    readonly readPendingLogin: (
      apiUrl: string
    ) => Effect.Effect<Option.Option<PendingLogin>, LocalError>;
    readonly savePendingLogin: (
      apiUrl: string,
      login: PendingLogin
    ) => Effect.Effect<void, LocalError>;
    readonly forgetPendingLogin: (apiUrl: string) => Effect.Effect<void, LocalError>;
    /** Exclusively persists a candidate or returns the attempt another invocation already saved. */
    readonly lockPublish: (
      apiUrl: string,
      attempt: PendingPublish,
      repo?: string
    ) => Effect.Effect<PendingPublish, LocalError>;
    readonly readPendingPublish: (
      apiUrl: string,
      repo?: string,
      /** Specialized callers must not discard an unrelated obsolete attempt. */
      preserveObsolete?: boolean
    ) => Effect.Effect<Option.Option<PendingPublish>, LocalError>;
    /** Whether a publish is pending, looked at without the read that clears what can't be sent. */
    readonly hasPendingPublish: (
      apiUrl: string,
      repo?: string
    ) => Effect.Effect<boolean, LocalError>;
    readonly forgetPendingPublish: (
      apiUrl: string,
      publishKey: string,
      repo?: string
    ) => Effect.Effect<void, LocalError>;
    readonly readCachedPatch: (
      apiUrl: string,
      file: string
    ) => Effect.Effect<Option.Option<CachedPatch>, LocalError>;
    /** Rewrites this instance's entry for `file`; every other instance's cache is carried across as stored. */
    readonly cachePatch: (
      apiUrl: string,
      file: string,
      patch: CachedPatch
    ) => Effect.Effect<void, LocalError>;
    /**
     * Drops every entry on this instance that points at `patchId` — a patch
     * the instance no longer has is not one a later publish should try to
     * update. Entries for other patches, and ones the cache cannot read, are
     * carried across as stored; other instances are never touched.
     */
    readonly forgetPatch: (apiUrl: string, patchId: string) => Effect.Effect<void, LocalError>;
  }
>()("patchy/State") {}

export const make = Effect.gen(function* () {
  const cryptography = yield* Cryptography.Cryptography;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* Config.String("PATCHY_STATE_DIR").pipe(Config.option, Effect.orDie);
  const dir = path.resolve(
    Option.getOrElse(
      Option.filter(configured, (value) => value !== ""),
      () => path.join(homedir(), ".patchy")
    )
  );
  const configPath = path.join(dir, "config.json");
  const credentialsPath = path.join(dir, "credentials.json");
  const deviceLoginPath = path.join(dir, "device-login.json");
  const patchesPath = path.join(dir, "patches.json");
  // The cache under its old name. Never read: forgetting it would create a
  // new patch at a new URL instead of updating the one it remembers.
  const retiredPatchesPath = path.join(dir, "drafts.json");
  const lookPreviewPath = path.join(dir, "look-preview.html");
  const publishPath = (apiUrl: string, repo?: string) =>
    Effect.map(cryptography.sha256(apiUrl), (hash) =>
      path.join(repo === undefined ? dir : path.join(repo, ".patchy"), "publish", hash, "attempt")
    );

  const credentialErrors: HostKeyedErrors = {
    unreadable:
      "Stored credentials could not be read. Check permissions or run: patchy auth set to replace them.",
    invalid: "Stored credentials are invalid. Run: patchy auth set to replace them.",
    legacy:
      `Stored credentials use the retired single-instance format: ${credentialsPath}\n` +
      "Patchy Cloud now stores one token per instance and does not migrate the old file.\n" +
      "Copy the token out of that file if you still need it, delete the file, then run: patchy auth set"
  };
  const patchErrors: HostKeyedErrors = {
    unreadable: `The stored patch cache could not be read: ${patchesPath}\nCheck permissions, or delete that file to start a fresh cache.`,
    invalid: `The stored patch cache is invalid: ${patchesPath}\nDelete that file to start a fresh cache. Patches already published are unaffected.`,
    legacy:
      `The stored patch cache uses the retired single-instance format: ${patchesPath}\n` +
      "Patchy Cloud now caches patches per instance and does not migrate the old file.\n" +
      "Delete that file to start a fresh cache. Patches already published are unaffected."
  };
  const cacheMoved =
    `The patch cache is now ${patchesPath} but the old file is still here: ${retiredPatchesPath}\n` +
    "Rename it to patches.json to keep updating the patches it remembers, or delete it to start a fresh cache.";

  /** `None` when the file does not exist; the caller's errors for anything else. */
  const readDocument = (file: string, errors: { unreadable: string; invalid: string }) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(file).pipe(
        Effect.map(Option.some),
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : Effect.fail(new LocalError({ message: errors.unreadable, cause }))
        })
      );
      if (Option.isNone(text)) return Option.none<unknown>();
      return Option.some(
        yield* decodeJson(text.value).pipe(
          Effect.mapError((cause) => new LocalError({ message: errors.invalid, cause }))
        )
      );
    });

  /** The retired flat file, by shape: the one document nothing may overwrite. */
  const isRetired = (root: unknown, legacyKey: string) => isRecord(root) && legacyKey in root;

  const readHostKeyed = (file: string, legacyKey: string, errors: HostKeyedErrors) =>
    Effect.gen(function* () {
      const document = yield* readDocument(file, errors);
      if (Option.isNone(document)) return { hosts: {} as Record<string, unknown> };
      if (isRetired(document.value, legacyKey)) {
        return yield* new LocalError({ message: errors.legacy });
      }
      return yield* decodeHostKeyed(document.value).pipe(
        Effect.mapError((cause) => new LocalError({ message: errors.invalid, cause }))
      );
    });

  const readCredentialFile = readHostKeyed(credentialsPath, "apiToken", credentialErrors);
  const loginErrors = {
    unreadable: `Pending logins could not be read: ${deviceLoginPath}. Check permissions.`,
    invalid: `Pending logins are invalid: ${deviceLoginPath}. Remove that file and run: patchy login`,
    legacy: `Pending logins use an invalid format: ${deviceLoginPath}. Remove that file and run: patchy login`
  };
  const readLoginFile = readHostKeyed(deviceLoginPath, "deviceCode", loginErrors);
  const readPatchFile = Effect.gen(function* () {
    if (yield* fs.exists(retiredPatchesPath).pipe(Effect.orElseSucceed(() => true))) {
      return yield* new LocalError({ message: cacheMoved });
    }
    return yield* readHostKeyed(patchesPath, "files", patchErrors);
  });

  /**
   * Written whole, to a sibling temp file first, and owner-only from the first
   * byte: a token never sits on disk with wider permissions, even briefly. The
   * rename replaces whatever sits at `file`, a link included, never its target.
   */
  const writeText = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
      const tempFile = path.join(
        path.dirname(file),
        `.${path.basename(file)}.${yield* cryptography.internalId("tmp")}.tmp`
      );
      yield* fs.writeFileString(tempFile, text, {
        flag: "wx",
        mode: 0o600
      });
      yield* fs.chmod(tempFile, 0o600).pipe(Effect.ignore);
      yield* fs
        .rename(tempFile, file)
        .pipe(Effect.tapError(() => fs.remove(tempFile, { force: true }).pipe(Effect.ignore)));
    }).pipe(
      Effect.mapError(
        (cause) => new LocalError({ message: `Could not write ${file}. Check permissions.`, cause })
      )
    );
  const writeJson = (file: string, value: unknown) => writeText(file, `${encodeJson(value)}\n`);

  const empty: typeof SavedConfig.Type = {};
  // Unreadable or invalid config is not a reason to stop: it only holds a preference.
  const readConfig = readDocument(configPath, { unreadable: "", invalid: "" }).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(empty),
        onSome: (root) => decodeSavedConfig(root)
      })
    ),
    Effect.orElseSucceed(() => empty)
  );

  /** A per-instance entry read through its schema; the caller's message when it does not fit. */
  const entry = <A>(decoded: Effect.Effect<A, Schema.SchemaError>, message: string) =>
    decoded.pipe(Effect.mapError((cause) => new LocalError({ message, cause })));

  const forgetHost = Effect.fn("State.forgetHost")(function* (
    file: string,
    document: Effect.Effect<typeof HostKeyed.Type, LocalError>,
    apiUrl: string
  ) {
    const { hosts } = yield* document;
    if (!(apiUrl in hosts)) return;
    const remaining = { ...hosts };
    delete remaining[apiUrl];
    yield* writeJson(file, { hosts: remaining });
  });

  // Never recursively remove the slot: a newer attempt may already occupy it.
  const removeEmptySlot = (directory: string) =>
    Effect.tryPromise({
      try: async () => {
        try {
          await rmdir(directory);
        } catch (cause) {
          if (!isEmptySlotRace(cause)) throw cause;
        }
      },
      catch: (cause) =>
        new LocalError({ message: "Could not clear the empty publish slot.", cause })
    });

  /** The files in a publish slot; none when it doesn't exist. */
  const slotFiles = (directory: string) =>
    fs.readDirectory(directory).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(cause)
      }),
      Effect.mapError(
        (cause) =>
          new LocalError({ message: `Could not read ${directory}. Check permissions.`, cause })
      )
    );

  const readPendingPublish = Effect.fn("State.readPendingPublish")(function* (
    apiUrl: string,
    repo?: string,
    preserveObsolete = false
  ) {
    const directory = yield* publishPath(apiUrl, repo);
    const invalid = `Pending publish is invalid: ${directory}. Keep the directory until the publish outcome is resolved.`;
    const files = yield* slotFiles(directory);
    if (files.length === 0) return Option.none<PendingPublish>();
    if (files.length !== 1) return yield* new LocalError({ message: invalid });
    const file = path.join(directory, files[0]!);
    const document = yield* readDocument(file, {
      unreadable: `Pending publish could not be read: ${file}. Check permissions.`,
      invalid
    });
    if (Option.isNone(document)) return Option.none<PendingPublish>();
    // It can't be sent again, so it would hold the slot for good: clear it, and say what to check.
    if (isTierZeroAttempt(document.value)) {
      if (preserveObsolete)
        return yield* new LocalError({
          message: `${invalid} This obsolete attempt was kept; resolve it with patchy publish in its original repo before continuing Brain setup.`
        });
      yield* fs
        .remove(file, { force: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new LocalError({ message: `Could not clear ${file}. Check permissions.`, cause })
          )
        );
      yield* removeEmptySlot(directory);
      return yield* new LocalError({
        message:
          "An older patchy started a tier 0 publish that was never confirmed. Tier 0 is now tier 1, so it can't be sent again and was cleared. Run `patchy list` to see whether the page was published, and publish it again if it's missing."
      });
    }
    const attempt = yield* entry(decodePendingPublish(document.value), invalid);
    if (files[0] !== `${yield* cryptography.sha256(attempt.request.publishKey)}.json`)
      return yield* new LocalError({ message: invalid });
    return Option.some(attempt);
  });

  const lockPublish = Effect.fn("State.lockPublish")(function* (
    apiUrl: string,
    attempt: PendingPublish,
    repo?: string
  ) {
    // Constructors do not validate: never persist a request recovery cannot decode.
    const encoded = yield* entry(
      encodePendingPublish(attempt),
      "Publish request is invalid. Check the patch ID and publish options."
    );
    const directory = yield* publishPath(apiUrl, repo);
    const created = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(directory), { recursive: true, mode: 0o700 });
        const staged = yield* Effect.acquireRelease(
          fs.makeTempDirectory({
            directory: path.dirname(directory),
            prefix: ".attempt-"
          }),
          (temporary) => fs.remove(temporary, { recursive: true, force: true }).pipe(Effect.orDie)
        );
        yield* fs.writeFileString(
          path.join(staged, `${yield* cryptography.sha256(attempt.request.publishKey)}.json`),
          `${encodeJson(encoded)}\n`,
          { flag: "wx", mode: 0o600 }
        );
        yield* removeEmptySlot(directory);
        // A fully written, nonempty directory atomically claims the one active slot.
        return yield* fs.rename(staged, directory).pipe(
          Effect.as(true),
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "AlreadyExists" || isOccupiedDirectory(cause)
                ? Effect.succeed(false)
                : Effect.fail(cause)
          })
        );
      })
    ).pipe(
      Effect.mapError(
        (cause) =>
          new LocalError({ message: `Could not write ${directory}. Check permissions.`, cause })
      )
    );
    if (created) return attempt;
    const pending = yield* readPendingPublish(
      apiUrl,
      repo,
      attempt.request.personalBrain !== undefined
    );
    if (Option.isSome(pending)) return pending.value;
    return yield* new LocalError({
      message:
        "The concurrent publish finished before its attempt could be read. Run publish again."
    });
  });

  return State.of({
    dir,
    credentialsPath,
    writeLookPreview: (html) => writeText(lookPreviewPath, html).pipe(Effect.as(lookPreviewPath)),
    readConfigUrl: readConfig.pipe(
      Effect.map((config) =>
        Option.fromUndefinedOr(config.apiUrl).pipe(Option.filter((url) => url !== ""))
      )
    ),
    saveConfigUrl: (apiUrl) =>
      readConfig.pipe(Effect.flatMap((config) => writeJson(configPath, { ...config, apiUrl }))),
    readCredential: (apiUrl) =>
      Effect.gen(function* () {
        const { hosts } = yield* readCredentialFile;
        if (!(apiUrl in hosts)) return Option.none<HostCredential>();
        return Option.some(
          yield* entry(
            decodeHostCredential(hosts[apiUrl]),
            `Stored credentials for ${apiUrl} are invalid. Run: patchy auth set --api-url ${apiUrl} to replace them.`
          )
        );
      }),
    saveCredential: (apiUrl, token, metadata) =>
      Effect.gen(function* () {
        // Read in two steps so the retired file is refused by its shape, and a
        // document with no salvageable host map is replaced rather than fatal.
        const document = yield* readDocument(credentialsPath, credentialErrors).pipe(
          Effect.orElseSucceed(() => Option.none<unknown>())
        );
        if (Option.isSome(document) && isRetired(document.value, "apiToken")) {
          return yield* new LocalError({ message: credentialErrors.legacy });
        }
        const { hosts } = yield* Option.match(document, {
          onNone: () => Effect.succeed({ hosts: {} as Record<string, unknown> }),
          onSome: (root) =>
            decodeHostKeyed(root).pipe(
              Effect.orElseSucceed(() => ({ hosts: {} as Record<string, unknown> }))
            )
        });
        const entry = { token: Redacted.value(token), updatedAt: yield* now, ...metadata };
        yield* writeJson(credentialsPath, { hosts: { ...hosts, [apiUrl]: entry } });
      }),
    forgetCredential: (apiUrl) => forgetHost(credentialsPath, readCredentialFile, apiUrl),
    readPendingLogin: (apiUrl) =>
      Effect.gen(function* () {
        const { hosts } = yield* readLoginFile;
        if (!(apiUrl in hosts)) return Option.none<PendingLogin>();
        return Option.some(yield* entry(decodePendingLogin(hosts[apiUrl]), loginErrors.invalid));
      }),
    savePendingLogin: (apiUrl, login) =>
      Effect.gen(function* () {
        const { hosts } = yield* readLoginFile;
        yield* writeJson(deviceLoginPath, { hosts: { ...hosts, [apiUrl]: login } });
      }),
    forgetPendingLogin: (apiUrl) => forgetHost(deviceLoginPath, readLoginFile, apiUrl),
    lockPublish,
    readPendingPublish,
    hasPendingPublish: (apiUrl, repo) =>
      Effect.map(Effect.flatMap(publishPath(apiUrl, repo), slotFiles), (files) => files.length > 0),
    forgetPendingPublish: (apiUrl, publishKey, repo) =>
      Effect.gen(function* () {
        const directory = yield* publishPath(apiUrl, repo);
        // The key is part of the filename: a late K1 reply cannot unlink K2's payload.
        yield* fs
          .remove(path.join(directory, `${yield* cryptography.sha256(publishKey)}.json`), {
            force: true
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new LocalError({
                  message: `Could not clear the pending publish for ${apiUrl}. Run publish again to recover it.`,
                  cause
                })
            )
          );
        yield* removeEmptySlot(directory);
      }),
    readCachedPatch: (apiUrl, file) =>
      Effect.gen(function* () {
        const { hosts } = yield* readPatchFile;
        if (!(apiUrl in hosts)) return Option.none<CachedPatch>();
        const files = (yield* entry(decodeFiles(hosts[apiUrl]), patchErrors.invalid)).files ?? {};
        if (!(file in files)) return Option.none<CachedPatch>();
        const stored = yield* entry(decodeStoredPatch(files[file]), patchErrors.invalid);
        const patchId = stored.patchId ?? stored.draftId;
        if (patchId === undefined) return yield* new LocalError({ message: patchErrors.invalid });
        return Option.some(new CachedPatch({ ...stored, patchId }));
      }),
    cachePatch: (apiUrl, file, patch) =>
      Effect.gen(function* () {
        const { hosts } = yield* readPatchFile;
        const existing =
          apiUrl in hosts ? yield* entry(decodeFiles(hosts[apiUrl]), patchErrors.invalid) : {};
        const files = { ...existing.files, [file]: encodeCachedPatch(patch) };
        yield* writeJson(patchesPath, { hosts: { ...hosts, [apiUrl]: { files } } });
      }),
    forgetPatch: (apiUrl, patchId) =>
      Effect.gen(function* () {
        const { hosts } = yield* readPatchFile;
        if (!(apiUrl in hosts)) return;
        const existing = yield* entry(decodeFiles(hosts[apiUrl]), patchErrors.invalid);
        // An entry that does not decode is not this command's to judge; only
        // one that names the patch, under either key, is dropped.
        const pointsAt = (stored: unknown) =>
          decodeStoredPatchOption(stored).pipe(
            Option.exists((patch) => (patch.patchId ?? patch.draftId) === patchId)
          );
        const files = Object.fromEntries(
          Object.entries(existing.files ?? {}).filter(([, stored]) => !pointsAt(stored))
        );
        yield* writeJson(patchesPath, { hosts: { ...hosts, [apiUrl]: { files } } });
      })
  });
});

export const layer = Layer.effect(State, make);
