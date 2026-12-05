/**
 * What the self-hosted entrypoint (`selfhost.ts`) fills in and checks, so a compose file needs only
 * `DATABASE_URL` and `PATCHY_PUBLIC_BASE_URL`. `settings` derives the rest from the data directory,
 * the database and the container, beneath whatever the environment sets; `checkDatabase` waits for
 * Postgres and refuses one too old for tier 2.
 */
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { processRssBytes } from "@patchy/limits/deployment-config";
import { registry } from "@patchy/limits/registry";
import * as Sql from "@patchy/sql";

/** Tier 2 mutations set `transaction_timeout`, which Postgres 16 lacks. */
export const minimumPostgres = 17;

export class PostgresTooOld extends Schema.TaggedError<PostgresTooOld>()("PostgresTooOld", {
  serverVersion: Schema.String
}) {
  override get message() {
    return `Patchy needs Postgres ${minimumPostgres} or newer; the server at DATABASE_URL runs ${this.serverVersion}.`;
  }
}

export class DatabaseUnavailable extends Schema.TaggedError<DatabaseUnavailable>()(
  "DatabaseUnavailable",
  { waitedSeconds: Schema.Number, cause: Schema.Defect() }
) {
  override get message() {
    return `Postgres at DATABASE_URL did not answer within ${this.waitedSeconds} seconds.`;
  }
}

const MiB = 1024 ** 2;
/** What the server keeps for itself on a container with a memory limit; see `workerLimits`. */
const serverHeadroomBytes = 512 * MiB;
const cgroupMemoryMax = "/sys/fs/cgroup/memory.max";
const LimitsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeLimitsJson = Schema.decodeUnknownOption(LimitsJson);
const encodeLimitsJson = Schema.encodeSync(LimitsJson);
const MemoryMax = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0));
const decodeMemoryMax = Schema.decodeUnknownOption(MemoryMax);
const workerLimitIds = [
  "execution.residency.processes",
  "execution.residency.bytes",
  "execution.process.rss"
] as const;

/**
 * The worker limits a container's memory limit gives the in-process supervisor. The server keeps
 * 512 MiB, or half the limit below 1 GiB; workers get the rest as their aggregate RSS, one process
 * per 128 MiB of it (the registry's 12 in 1.5 GiB), and each process the registry's RSS limit, or
 * the whole budget when that is smaller. A 2 GiB container gets exactly the registry's defaults, as
 * an execution task of that size does.
 */
export const workerLimits = (memoryLimitBytes: number) => {
  const budget =
    Math.floor(Math.max(memoryLimitBytes - serverHeadroomBytes, memoryLimitBytes / 2) / MiB) * MiB;
  const perProcess =
    registry["execution.residency.bytes"].default /
    registry["execution.residency.processes"].default;
  return {
    "execution.residency.bytes": budget,
    "execution.residency.processes": Math.max(1, Math.floor(budget / perProcess)),
    "execution.process.rss": Math.min(
      Math.max(
        Math.min(registry["execution.process.rss"].default, budget),
        processRssBytes.minimum
      ),
      processRssBytes.maximum
    )
  };
};

/** A kept secret's file holds no secret: it is empty, or not the shape that secret has. */
export class KeptSecretMalformed extends Schema.TaggedError<KeptSecretMalformed>()(
  "KeptSecretMalformed",
  { file: Schema.String }
) {
  override get message() {
    return `The kept secret ${this.file} is empty or malformed. Restore it from a backup of the data directory.`;
  }
}

/** The server's user can't read and write the data directory, so it can't keep its secrets. */
export class DataDirectoryInaccessible extends Schema.TaggedError<DataDirectoryInaccessible>()(
  "DataDirectoryInaccessible",
  { dataDir: Schema.String, uid: Schema.optional(Schema.Number), cause: Schema.Defect() }
) {
  override get message() {
    const user =
      this.uid === undefined ? "The server's user" : `The server's user (uid ${this.uid})`;
    return `${user} cannot read and write the data directory ${this.dataDir}, where it keeps its secrets and patch files. Make that user its owner; a bind mount owned by root is the usual cause.`;
  }
}

/** A secret the instance makes from 32 random bytes, and the shape its encoding has. */
export interface KeptSecret {
  readonly file: string;
  readonly encode: (bytes: Uint8Array) => string;
  readonly shape: RegExp;
}

/** The secrets the self-hosted settings make and keep. */
export const keptSecrets = {
  credentialKeys: {
    file: "credential-keys",
    encode: (bytes) => `k1:${Buffer.from(bytes).toString("base64")}`,
    shape: /^k1:[A-Za-z0-9+/]{43}=$/
  },
  sessionSecret: {
    file: "session-secret",
    encode: (bytes) => Buffer.from(bytes).toString("base64url"),
    shape: /^[A-Za-z0-9_-]{43}$/
  }
} satisfies Record<string, KeptSecret>;

const systemError =
  (tag: PlatformError.SystemErrorTag) =>
  (error: unknown): error is PlatformError.PlatformError =>
    PlatformError.isPlatformError(error) && error.reason._tag === tag;

/**
 * A secret made once and kept as `<data dir>/secrets/<file>`, mode 0600 in a 0700 directory. It is
 * written whole and synced under a temporary name of its own, then hard-linked to the kept name,
 * which a link never replaces: the kept name only ever holds a complete value, and when two starts
 * race the first to link wins and both read its value. A kept file that is empty or not the
 * secret's shape is refused by name, never used. Losing the file makes saved integration
 * credentials unreadable and ends every session.
 */
export const keptSecret = Effect.fn("SelfHosted.keptSecret")(function* (
  dataDir: string,
  secret: KeptSecret
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.join(dataDir, "secrets");
  const kept = path.join(directory, secret.file);
  const read = Effect.flatMap(fs.readFileString(kept), (text) =>
    secret.shape.test(text.trim())
      ? Effect.succeed(text.trim())
      : Effect.fail(new KeptSecretMalformed({ file: kept }))
  );
  const make = Effect.gen(function* () {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    const suffix = Buffer.from(yield* random.randomBytes(8)).toString("hex");
    const temporary = path.join(directory, `.${secret.file}.${suffix}`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(temporary, { flag: "wx", mode: 0o600 });
        const value = secret.encode(yield* random.randomBytes(32));
        yield* file.writeAll(new TextEncoder().encode(`${value}\n`));
        yield* file.sync;
      })
    ).pipe(
      Effect.andThen(
        fs.link(temporary, kept).pipe(
          // Another start linked first: its value is the one kept.
          Effect.catchIf(systemError("AlreadyExists"), () => Effect.void)
        )
      ),
      Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore))
    );
    // So the kept name, not only its bytes, survives a crash.
    yield* Effect.scoped(Effect.flatMap(fs.open(directory), (opened) => opened.sync));
    return yield* read;
  });
  return yield* read.pipe(
    Effect.catchIf(systemError("NotFound"), () => make),
    Effect.catchIf(systemError("PermissionDenied"), (cause) =>
      Effect.fail(new DataDirectoryInaccessible({ dataDir, uid: process.getuid?.(), cause }))
    )
  );
});

/**
 * The instance's own settings, as a config provider over the environment's. Whatever the
 * environment sets wins, except that `PATCHY_LIMITS_JSON`'s entries go over the worker limits the
 * container's memory limit gives rather than replacing them:
 *
 * - `PATCHY_DATA_DIR` (default `/data`) holds patch files (`PATCHY_STORAGE_DIR`, `patches/`) and
 *   the secrets: `PATCHY_CREDENTIAL_KEYS`, which seals saved integration credentials, and
 *   `PATCHY_SESSION_SECRET`, for sign-in (#1739), each made on first start and kept.
 * - `PATCHY_COMPANY_DB_ADMIN_URL` and `PATCHY_COMPANY_DB_URL` default to `DATABASE_URL`, its own
 *   login, until the bundled Postgres makes ADR-0009's roles.
 * - The worker limits follow the container's cgroup v2 memory limit (`workerLimits`); with none,
 *   the registry's defaults apply. `memoryMax` is where the limit is read, for tests.
 */
export const settings = (memoryMax: string = cgroupMemoryMax) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const environment = yield* ConfigProvider.ConfigProvider;
      const set = yield* Config.all({
        dataDir: Config.String("PATCHY_DATA_DIR").pipe(Config.withDefault("/data")),
        databaseUrl: Config.option(Config.String("DATABASE_URL")),
        credentialKeys: Config.option(Config.String("PATCHY_CREDENTIAL_KEYS")),
        sessionSecret: Config.option(Config.String("PATCHY_SESSION_SECRET")),
        limits: Config.option(Config.String("PATCHY_LIMITS_JSON"))
      });
      const defaults: Record<string, string> = {
        PATCHY_STORAGE_DIR: path.join(set.dataDir, "patches")
      };
      if (Option.isNone(set.credentialKeys))
        defaults.PATCHY_CREDENTIAL_KEYS = yield* keptSecret(
          set.dataDir,
          keptSecrets.credentialKeys
        );
      if (Option.isNone(set.sessionSecret))
        defaults.PATCHY_SESSION_SECRET = yield* keptSecret(set.dataDir, keptSecrets.sessionSecret);
      if (Option.isSome(set.databaseUrl)) {
        defaults.PATCHY_COMPANY_DB_ADMIN_URL = set.databaseUrl.value;
        defaults.PATCHY_COMPANY_DB_URL = set.databaseUrl.value;
      }

      const memoryLimit = Option.flatMap(
        yield* Effect.option(fs.readFileString(memoryMax)),
        (text) =>
          // `max`, or no cgroup v2 file: the container has no limit.
          decodeMemoryMax(text.trim())
      );
      const configured = Option.flatMap(set.limits, decodeLimitsJson);
      const overridden = Option.isSome(configured)
        ? ", with PATCHY_LIMITS_JSON's entries over them"
        : "";
      // A setting that doesn't parse is left as it is, for the limits to refuse by name.
      const limits =
        Option.isNone(memoryLimit) || (Option.isSome(set.limits) && Option.isNone(configured))
          ? undefined
          : { ...workerLimits(memoryLimit.value), ...Option.getOrElse(configured, () => ({})) };
      if (Option.isNone(memoryLimit))
        yield* Console.log(
          `Worker limits: the registry's defaults, as the container has no memory limit${overridden}.`
        );
      else if (limits !== undefined)
        yield* Console.log(
          `Worker limits from the container's ${Math.floor(memoryLimit.value / MiB)} MiB memory limit${overridden}: ${encodeLimitsJson(
            Object.fromEntries(workerLimitIds.map((id) => [id, limits[id]]))
          )}`
        );

      return ConfigProvider.layer(
        ConfigProvider.orElse(
          ConfigProvider.fromUnknown(
            limits === undefined ? {} : { PATCHY_LIMITS_JSON: encodeLimitsJson(limits) }
          ),
          ConfigProvider.orElse(environment, ConfigProvider.fromUnknown(defaults))
        )
      );
    })
  );

/** Refuses a server older than `minimumPostgres`, by the version it reports. */
export const requirePostgres = Effect.fn("SelfHosted.requirePostgres")(function* (server: {
  readonly versionNumber: number;
  readonly version: string;
}) {
  if (server.versionNumber < minimumPostgres * 10_000)
    return yield* new PostgresTooOld({ serverVersion: server.version });
});

const ServerVersion = Schema.Struct({
  versionNumber: Schema.NumberFromString,
  version: Schema.String
});
const decodeServerVersion = Schema.decodeUnknownEffect(ServerVersion);

/**
 * Whether waiting may get an answer: a refused login or grant never passes by waiting, but a
 * refused connection or a server still starting does.
 */
const mayPass = (error: unknown) =>
  SqlError.isSqlError(error) &&
  error.reason._tag !== "AuthenticationError" &&
  error.reason._tag !== "AuthorizationError";
const waitedSeconds = 60;

/**
 * Waits up to a minute for Postgres at `DATABASE_URL` to answer, as a new volume's Postgres takes a
 * while to start listening, then refuses one older than `minimumPostgres`. It asks on a pool of its
 * own, closed before the server opens its own.
 */
export const checkDatabase = Effect.gen(function* () {
  const url = yield* Config.Redacted("DATABASE_URL");
  const ask = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql`SELECT current_setting('server_version_num') AS "versionNumber",
      current_setting('server_version') AS version`;
    return yield* decodeServerVersion(row);
  }).pipe(Effect.provide(Sql.layerFromUrl(url)));
  const server = yield* ask.pipe(
    Effect.catchIf(mayPass, () =>
      Console.log(
        `Waiting up to ${waitedSeconds} seconds for Postgres at DATABASE_URL to answer.`
      ).pipe(
        Effect.andThen(
          Effect.retry(ask, {
            // Elapsed time, attempts included: each connect may take its own five seconds.
            schedule: Schedule.spaced("1 second").pipe(
              Schedule.upTo({ duration: `${waitedSeconds} seconds` })
            ),
            while: mayPass
          })
        )
      )
    ),
    Effect.catchIf(mayPass, (cause) =>
      Effect.fail(new DatabaseUnavailable({ waitedSeconds, cause }))
    )
  );
  yield* requirePostgres(server);
});
