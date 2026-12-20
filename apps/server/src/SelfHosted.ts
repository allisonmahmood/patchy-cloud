/**
 * What the self-hosted entrypoint (`selfhost.ts`) fills in and checks, so a compose file needs only
 * `DATABASE_URL` and `PATCHY_PUBLIC_BASE_URL`. `settings` derives the rest from the data directory,
 * the database and the container, beneath whatever the environment sets; `checkDatabase` waits for
 * Postgres and refuses one too old for tier 2.
 */
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { Receiver } from "@patchy/analytics";
import { PageRequests, Session } from "@patchy/auth";
import { Deployment } from "@patchy/core";
import { Feedback } from "@patchy/feedback";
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

// Start-up prints a failure whole, causes included, and a client failure can hold DATABASE_URL, its
// password or an option's value. So the database errors below keep a failure's code, never the
// failure itself.

export class DatabaseUnavailable extends Schema.TaggedError<DatabaseUnavailable>()(
  "DatabaseUnavailable",
  {
    waitedSeconds: Schema.Number,
    /** The last failed attempt's SQLSTATE or system error code, when it had one. */
    lastCode: Schema.optional(Schema.String)
  }
) {
  override get message() {
    const last =
      this.lastCode === undefined ? "" : `; the last attempt failed with ${this.lastCode}`;
    return `Postgres at DATABASE_URL did not answer within ${this.waitedSeconds} seconds${last}.`;
  }
}

/**
 * Postgres turned away the connection DATABASE_URL gives, which waiting never changes. By its
 * SQLSTATE: 28P01, a password it doesn't hold or a user that doesn't exist, which Postgres tells a
 * client the same way; 28000, whatever the password, a pg_hba.conf with no line that accepts the
 * user, database and address, or one that rejects them, or a user that may not log in; 42501, a
 * user that may not connect to the database. On the compose file's Postgres a user that doesn't
 * exist is a volume made before Patchy's logins, which nothing moves onto them, and one with no
 * password a volume whose first start stopped before it gave the platform login its own.
 */
export class DatabaseLoginRefused extends Schema.TaggedError<DatabaseLoginRefused>()(
  "DatabaseLoginRefused",
  { code: Schema.optional(Schema.String) }
) {
  override get message() {
    switch (this.code) {
      case "42501":
        return "Postgres at DATABASE_URL let its user sign in but not connect to its database (42501): grant the user CONNECT on it, or name a database it may use.";
      case "28000":
        return "Postgres at DATABASE_URL turned its user away (28000), whatever its password: its pg_hba.conf has no line that accepts this user on this database from the server's address, or one that rejects it, or the user may not log in. Add a line that accepts it, with sslmode=verify-full in DATABASE_URL if the line is hostssl, or give the user LOGIN.";
    }
    const code = this.code === undefined ? "" : ` (${this.code})`;
    return `Postgres at DATABASE_URL refused its login${code}: the user doesn't exist there, or its password is wrong. The compose file's Postgres makes Patchy's logins once, on a new volume, with the PATCHY_DB_PASSWORD then in .env: if that has changed, put it back. A volume whose first start stopped part-way leaves this login without a password, and one from before Patchy had logins holds none: start from a new volume; the server never signed in to the first, and no released image ever made the second, so there is nothing to carry over. docs/OPERATIONS.md › Postgres roles shows how to tell which, and makes the logins on a Postgres of your own.`;
  }
}

/**
 * Postgres let DATABASE_URL's user connect, then refused it start-up's first query (42501), which
 * reads what any user may on a Postgres as installed.
 */
export class DatabaseQueryRefused extends Schema.TaggedError<DatabaseQueryRefused>()(
  "DatabaseQueryRefused",
  {}
) {
  override get message() {
    return "Postgres at DATABASE_URL let its user connect, then refused it start-up's first query (42501), which reads the server's version with pg_catalog.current_setting and the user's own role from pg_catalog.pg_roles. Any user may read both on a Postgres as installed, so PUBLIC's access to them has been taken away in this database: give it back, or grant it to this user.";
  }
}

/** The database DATABASE_URL names does not exist on its server: SQLSTATE 3D000. */
export class DatabaseMissing extends Schema.TaggedError<DatabaseMissing>()("DatabaseMissing", {}) {
  override get message() {
    return "The database DATABASE_URL names does not exist on its Postgres server (3D000): create it, or name one that does.";
  }
}

/** The Postgres client can't use DATABASE_URL as written, before it ever connects. */
export class DatabaseUrlUnusable extends Schema.TaggedError<DatabaseUrlUnusable>()(
  "DatabaseUrlUnusable",
  {}
) {
  override get message() {
    return "The Postgres client cannot use DATABASE_URL: check its form, its port and its options' values.";
  }
}

const MiB = 1024 ** 2;
/**
 * What the server keeps for itself beside its workers, whose aggregate counts only workerd. At
 * 2 GiB it leaves them the registry's 1.5 GiB, as an execution task of that size has.
 */
const serverHeadroomBytes = 512 * MiB;
/** The registry's typical worker process: its aggregate RSS over its process count, 128 MiB. */
const typicalProcessBytes =
  registry["execution.residency.bytes"].default / registry["execution.residency.processes"].default;
/**
 * The smallest memory limit a self-hosted server supports, 768 MiB: its headroom, and room for one
 * worker at the smallest per-process RSS limit the registry allows. Below it no worker limits fit.
 */
export const minimumMemoryBytes = serverHeadroomBytes + processRssBytes.minimum;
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
 * The worker limits a memory limit gives the in-process supervisor. The server keeps 512 MiB and
 * the workers get the rest, in whole MiB, as their aggregate RSS: one process per 128 MiB of it
 * (the registry's 12 in 1.5 GiB), and each process the registry's 512 MiB RSS limit, or the whole
 * aggregate when that is smaller, so one process at its limit always fits in it. Below
 * `minimumMemoryBytes` they are the minimum's, which then overrun the limit. A 2 GiB container
 * gets exactly the registry's defaults, as an execution task of that size does.
 */
export const workerLimits = (memoryLimitBytes: number) => {
  const budget =
    Math.floor((Math.max(memoryLimitBytes, minimumMemoryBytes) - serverHeadroomBytes) / MiB) * MiB;
  return {
    "execution.residency.bytes": budget,
    "execution.residency.processes": Math.floor(budget / typicalProcessBytes),
    "execution.process.rss": Math.min(registry["execution.process.rss"].default, budget)
  };
};

/** Where the memory limit is read: the cgroup v2 mount, and the file naming the process's cgroup. */
export interface Cgroups {
  readonly root: string;
  readonly self: string;
}
const hostCgroups: Cgroups = { root: "/sys/fs/cgroup", self: "/proc/self/cgroup" };

/**
 * The memory limit the process runs under: the smallest cgroup v2 `memory.max` among its own
 * cgroup and the ancestors it can see, as a nested cgroup may say `max` under a parent with a
 * limit. None when each says `max` or there is no cgroup v2.
 */
export const memoryLimit = Effect.fn("SelfHosted.memoryLimit")(function* (cgroups: Cgroups) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // cgroup v2's line is `0::<path>`, relative to the mount; v1's lines name their controllers.
  const own = Option.flatMap(yield* Effect.option(fs.readFileString(cgroups.self)), (text) =>
    Option.fromNullishOr(text.split("\n").find((line) => line.startsWith("0::")))
  );
  const segments = Option.match(own, {
    onNone: () => [],
    onSome: (line) =>
      line
        .slice(3)
        .split("/")
        .filter((segment) => segment !== "" && segment !== "." && segment !== "..")
  });
  const levels = [
    cgroups.root,
    ...segments.map((_, depth) => path.join(cgroups.root, ...segments.slice(0, depth + 1)))
  ];
  const limits = yield* Effect.forEach(levels, (level) =>
    Effect.map(Effect.option(fs.readFileString(path.join(level, "memory.max"))), (text) =>
      Option.flatMap(text, (value) => decodeMemoryMax(value.trim()))
    )
  );
  const found = limits.flatMap((limit) => (Option.isSome(limit) ? [limit.value] : []));
  return found.length === 0 ? Option.none<number>() : Option.some(Math.min(...found));
});

/** A kept file holds no value: it is empty, or not the shape its value has. */
export class KeptFileMalformed extends Schema.TaggedError<KeptFileMalformed>()(
  "KeptFileMalformed",
  { file: Schema.String }
) {
  override get message() {
    return `The kept file ${this.file} is empty or malformed. Restore it from a backup of the data directory.`;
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

/** A value the instance makes from 32 random bytes and keeps, and the shape its encoding has. */
export interface Kept {
  readonly file: string;
  /**
   * A secret is kept in `secrets/`, mode 0600 in a 0700 directory. Anything else is kept in the
   * data directory itself, beside `secrets/`, readable by anyone who can read the directory.
   */
  readonly secret: boolean;
  readonly encode: (bytes: Uint8Array) => string;
  readonly shape: RegExp;
}

/** A UUID v4 from the first 16 of `bytes`. */
const uuid = (bytes: Uint8Array) => {
  const hex = Buffer.from([
    ...bytes.subarray(0, 6),
    (bytes[6]! & 0x0f) | 0x40,
    bytes[7]!,
    (bytes[8]! & 0x3f) | 0x80,
    ...bytes.subarray(9, 16)
  ]).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * What a self-hosted instance makes and keeps: the two secrets its settings fill in; the first-run
 * code, a secret kept only until first-run setup is done (`SetupPage.ts`); and the install id,
 * which is no secret. It is the sender of what the instance tells Patchy, so instances can be
 * counted (`receiver`); losing it only makes the instance count as a new one.
 */
export const kept = {
  credentialKeys: {
    file: "credential-keys",
    secret: true,
    encode: (bytes) => `k1:${Buffer.from(bytes).toString("base64")}`,
    shape: /^k1:[A-Za-z0-9+/]{43}=$/
  },
  sessionSecret: {
    file: "session-secret",
    secret: true,
    encode: (bytes) => Buffer.from(bytes).toString("base64url"),
    shape: /^[A-Za-z0-9_-]{43}$/
  },
  firstRunCode: {
    file: "first-run-code",
    secret: true,
    encode: (bytes) => Buffer.from(bytes).toString("base64url"),
    shape: /^[A-Za-z0-9_-]{43}$/
  },
  installId: {
    file: "install-id",
    secret: false,
    encode: uuid,
    shape: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  }
} satisfies Record<string, Kept>;

const systemError =
  (tag: PlatformError.SystemErrorTag) =>
  (error: unknown): error is PlatformError.PlatformError =>
    PlatformError.isPlatformError(error) && error.reason._tag === tag;

/**
 * A value made once and kept as `<data dir>/secrets/<file>` when it is a secret, mode 0600 in a
 * 0700 directory, and as `<data dir>/<file>` when it isn't. It is written whole and synced under a
 * temporary name of its own, then hard-linked to the kept name, which a link never replaces: the
 * kept name only ever holds a complete value, and when two starts race the first to link wins and
 * both read its value. A kept file that is empty or not the value's shape is refused by name, never
 * used. Losing a secret makes saved integration credentials unreadable and ends every session.
 */
export const keep = Effect.fn("SelfHosted.keep")(function* (dataDir: string, value: Kept) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const directory = value.secret ? path.join(dataDir, "secrets") : dataDir;
  const keptAt = path.join(directory, value.file);
  const read = Effect.flatMap(fs.readFileString(keptAt), (text) =>
    value.shape.test(text.trim())
      ? Effect.succeed(text.trim())
      : Effect.fail(new KeptFileMalformed({ file: keptAt }))
  );
  const synced = (folder: string) =>
    Effect.scoped(Effect.flatMap(fs.open(folder), (opened) => opened.sync));
  const make = Effect.gen(function* () {
    yield* fs.makeDirectory(
      directory,
      value.secret ? { recursive: true, mode: 0o700 } : { recursive: true }
    );
    yield* synced(dataDir);
    const suffix = Buffer.from(yield* random.randomBytes(8)).toString("hex");
    const temporary = path.join(directory, `.${value.file}.${suffix}`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs.open(temporary, { flag: "wx", mode: value.secret ? 0o600 : 0o644 });
        const made = value.encode(yield* random.randomBytes(32));
        yield* file.writeAll(new TextEncoder().encode(`${made}\n`));
        yield* file.sync;
      })
    ).pipe(
      Effect.andThen(
        fs.link(temporary, keptAt).pipe(
          // Another start linked first: its value is the one kept.
          Effect.catchIf(systemError("AlreadyExists"), () => Effect.void)
        )
      ),
      Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore))
    );
    return yield* read;
  });
  return yield* read.pipe(
    Effect.catchIf(systemError("NotFound"), () => make),
    // So the kept name, not only its bytes, survives a crash. Every start syncs it before using
    // the value, since the start that linked the name may have stopped before syncing it.
    Effect.tap(() => synced(directory)),
    Effect.catchIf(systemError("PermissionDenied"), (cause) =>
      Effect.fail(new DataDirectoryInaccessible({ dataDir, uid: process.getuid?.(), cause }))
    )
  );
});

/** Where the instance keeps patch files, its secrets and the rest of what it keeps. */
export const dataDir = Config.String("PATCHY_DATA_DIR").pipe(Config.withDefault("/data"));

/**
 * The receiver (`Receiver.layer`), sending under the install id kept in `install-id` in the data
 * directory, made the first time it is needed. Nothing in the environment replaces it, so what
 * Patchy is sent always comes from a UUID of the shape `kept.installId` has.
 */
export const receiver = Layer.unwrap(
  Effect.map(
    Effect.flatMap(dataDir, (directory) => keep(directory, kept.installId)),
    Receiver.layer
  )
);

/**
 * How much the instance tells Patchy about itself: `on`, the daily heartbeat (`Heartbeat.ts`);
 * `full`, for Patchy's own test instances, the heartbeat and everything Patchy Cloud's own
 * reporting sends, wide events and business events with their ids; or `off`, and what turned it
 * off. It switches the heartbeat and Patchy Cloud's reporting client (`settings`), never
 * `Receiver.send` itself, whose other callers have switches of their own.
 */
export type Telemetry =
  | { readonly mode: "on" | "full" }
  | { readonly mode: "off"; readonly by: "DO_NOT_TRACK" | "PATCHY_TELEMETRY" | "image" };

/**
 * The switches, in the order they win: `DO_NOT_TRACK` set to anything but empty, `0` or `false`
 * turns telemetry off whatever else is set; then `PATCHY_TELEMETRY`, `on` unless it says `off` or
 * `full`; and an instance without a receiver key (`Receiver.key`) has no way to send any.
 */
export const telemetry = Effect.gen(function* () {
  const doNotTrack = yield* Config.option(Config.String("DO_NOT_TRACK"));
  if (
    Option.isSome(doNotTrack) &&
    !["", "0", "false"].includes(doNotTrack.value.trim().toLowerCase())
  )
    return { mode: "off", by: "DO_NOT_TRACK" } satisfies Telemetry;
  const setting = yield* Config.schema(
    Schema.Literals(["on", "off", "full"]),
    "PATCHY_TELEMETRY"
  ).pipe(Config.withDefault("on" as const));
  if (setting === "off") return { mode: "off", by: "PATCHY_TELEMETRY" } satisfies Telemetry;
  if (Option.isNone(yield* Receiver.configuredKey))
    return { mode: "off", by: "image" } satisfies Telemetry;
  return { mode: setting } satisfies Telemetry;
});

const turnOff = "Set PATCHY_TELEMETRY=off or DO_NOT_TRACK=1 to turn it off.";

/**
 * The settings Patchy Cloud's own reporting client reads (`PostHogClient.apiKey` and `host`). On a
 * self-hosted instance telemetry alone decides them; the environment's are never read.
 */
const reportingSettings: ReadonlyArray<string> = ["PATCHY_POSTHOG_API_KEY", "PATCHY_POSTHOG_HOST"];

/** The one line start-up logs about telemetry: whether the heartbeat is on, and how to turn it off. */
export const telemetryLine = (state: Telemetry) => {
  switch (state.mode) {
    case "on":
      return `Telemetry is on: once a day this instance tells Patchy its release and how much it is used, never who uses it. ${turnOff}`;
    case "full":
      return `Telemetry is full: besides the daily heartbeat, this instance sends Patchy everything Patchy Cloud's own reporting sends, wide events and business events, with the ids of people, the company, patches and more. ${turnOff}`;
    case "off":
      switch (state.by) {
        case "DO_NOT_TRACK":
          return "Telemetry is off, as DO_NOT_TRACK is set: this instance sends Patchy no heartbeat.";
        case "PATCHY_TELEMETRY":
          return "Telemetry is off, as PATCHY_TELEMETRY=off: this instance sends Patchy no heartbeat.";
        case "image":
          return "Telemetry is off, as this instance has no receiver key: it sends Patchy nothing.";
      }
  }
};

/**
 * What start-up says about `PATCHY_PUBLIC_BASE_URL`, the one address people and agents use: the
 * address, where Patchy MCP alone holds requests to (anywhere else it answers 421, so a proxy must
 * pass `Host` through), and, when it is plain HTTP on an address other than this computer's, the
 * warning about what that costs. Browsers count only HTTPS and this computer's own addresses as
 * secure; anywhere else they give a page no clipboard and a patch's code none of the features
 * reserved for secure pages, such as `crypto.randomUUID` and `crypto.subtle`. They send it no
 * Fetch Metadata either, which Patchy's own pages make up for (`PageRequests` in Auth).
 */
export const addressLines = (publicUrl: URL) => ({
  address: `This Patchy's address is ${publicUrl.origin}, as PATCHY_PUBLIC_BASE_URL says. Patchy MCP answers only there, so a proxy in front must pass the Host header through.`,
  warning:
    publicUrl.protocol === "http:" && !PageRequests.isOwnComputer(publicUrl)
      ? Option.some(
          `PATCHY_PUBLIC_BASE_URL is plain HTTP on an address other than this computer's. Passwords and sessions cross the network unencrypted, nothing copies to the clipboard, a patch that uses a browser feature reserved for HTTPS fails, and some MCP clients refuse to connect. Put an HTTPS proxy in front and set PATCHY_PUBLIC_BASE_URL to its https:// address.`
        )
      : Option.none()
});

/**
 * Whether what people and their agents send with Tell Patchy, `patchy request`, `patchy feedback`
 * and `tell_patchy` reaches Patchy's team, or what turned that off. Nothing else connects an
 * instance to Patchy, so it is on by default. Telemetry's switches leave it alone. A person or their
 * agent chooses to send each one.
 */
export type RequestsAndFeedback =
  { readonly on: true } | { readonly on: false; readonly by: "PATCHY_FEEDBACK" | "image" };

/**
 * On unless `PATCHY_FEEDBACK=off`, or the instance has no receiver key
 * (`Receiver.configuredKey`), with no way to send any. A value other than `on` or `off` stops the
 * start, naming the setting.
 */
export const requestsAndFeedback = Effect.gen(function* () {
  const setting = yield* Config.schema(Schema.Literals(["on", "off"]), "PATCHY_FEEDBACK").pipe(
    Config.withDefault("on" as const)
  );
  if (setting === "off") return { on: false, by: "PATCHY_FEEDBACK" } satisfies RequestsAndFeedback;
  if (Option.isNone(yield* Receiver.configuredKey))
    return { on: false, by: "image" } satisfies RequestsAndFeedback;
  return { on: true } satisfies RequestsAndFeedback;
});

/** The one line start-up logs about requests and feedback, and how to turn them off. */
export const requestsAndFeedbackLine = (state: RequestsAndFeedback) => {
  if (state.on)
    return "Requests and feedback are on: what people and their agents send to Patchy goes to Patchy's team. Set PATCHY_FEEDBACK=off to turn them off.";
  switch (state.by) {
    case "PATCHY_FEEDBACK":
      return "Requests and feedback are off, as PATCHY_FEEDBACK=off.";
    case "image":
      return "Requests and feedback are off, as this instance has no receiver key.";
  }
};

/**
 * The self-hosted deployment, reaching Patchy's team as `requestsAndFeedback` decides once at
 * start, said in its line.
 */
export const deployment = Layer.unwrap(
  Effect.gen(function* () {
    const state = yield* requestsAndFeedback;
    yield* Console.log(requestsAndFeedbackLine(state));
    return Deployment.layerSelfHosted({ reachesPatchysTeam: state.on });
  })
);

/**
 * The relay each request, feedback and withdrawal goes to Patchy's team through: the receiver
 * (`receiver`), under the instance's install id, where the deployment reaches Patchy's team.
 * Elsewhere there is none, as every way in refuses first anyway.
 */
export const relay = Layer.unwrap(
  Effect.map(Deployment.Deployment, ({ reachesPatchysTeam }) =>
    reachesPatchysTeam
      ? Layer.effect(Feedback.Relay, Effect.map(Receiver.Receiver, Option.some)).pipe(
          Layer.provide(receiver)
        )
      : Layer.empty
  )
);

/**
 * The instance's own settings, as a config provider over the environment's. Whatever the
 * environment sets wins, except that `PATCHY_LIMITS_JSON`'s entries go over the worker limits the
 * container's memory limit gives rather than replacing them, and telemetry decides Patchy Cloud's
 * reporting settings:
 *
 * - Start-up first names the address in `PATCHY_PUBLIC_BASE_URL`, and warns when it is plain HTTP
 *   away from this computer (`addressLines`).
 * - `PATCHY_DATA_DIR` (default `/data`) holds patch files (`PATCHY_STORAGE_DIR`, `patches/`) and
 *   the secrets: `PATCHY_CREDENTIAL_KEYS`, which seals saved integration credentials, and
 *   `PATCHY_SESSION_SECRET`, which signs session cookies, each made on first start and kept.
 * - `PATCHY_COMPANY_DB_ADMIN_URL` and `PATCHY_COMPANY_DB_URL` default to `DATABASE_URL`, its own
 *   login, for a Postgres given only that. The compose file sets both, to the logins its Postgres
 *   makes on its first start with `self-hosted/roles.sql`, which makes them on a Postgres of one's
 *   own too.
 * - Start-up logs whether telemetry is on (`telemetry`). `PATCHY_POSTHOG_API_KEY` and
 *   `PATCHY_POSTHOG_HOST`, which Patchy Cloud's reporting client reads, are never the environment's:
 *   under `full` they are the receiver's key and address, so that reporting goes there; otherwise
 *   they are unset, so it sends nothing.
 * - The worker limits follow the process's cgroup v2 memory limit (`memoryLimit`, `workerLimits`);
 *   with none, the registry's defaults apply. Below `minimumMemoryBytes` start-up says so.
 *   `cgroups` is where the limit is read, for tests.
 */
export const settings = (cgroups: Cgroups = hostCgroups) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const environment = yield* ConfigProvider.ConfigProvider;
      const set = yield* Config.all({
        dataDir,
        publicUrl: Config.option(Session.publicUrlConfig),
        databaseUrl: Config.option(Config.String("DATABASE_URL")),
        credentialKeys: Config.option(Config.String("PATCHY_CREDENTIAL_KEYS")),
        sessionSecret: Config.option(Config.String("PATCHY_SESSION_SECRET")),
        limits: Config.option(Config.String("PATCHY_LIMITS_JSON"))
      });
      // Without the setting the server refuses to start, naming it, once these settings are built.
      if (Option.isSome(set.publicUrl)) {
        const said = addressLines(set.publicUrl.value);
        yield* Console.log(said.address);
        if (Option.isSome(said.warning)) yield* Console.warn(said.warning.value);
      }
      const defaults: Record<string, string> = {
        PATCHY_STORAGE_DIR: path.join(set.dataDir, "patches")
      };
      if (Option.isNone(set.credentialKeys))
        defaults.PATCHY_CREDENTIAL_KEYS = yield* keep(set.dataDir, kept.credentialKeys);
      if (Option.isNone(set.sessionSecret))
        defaults.PATCHY_SESSION_SECRET = yield* keep(set.dataDir, kept.sessionSecret);
      if (Option.isSome(set.databaseUrl)) {
        defaults.PATCHY_COMPANY_DB_ADMIN_URL = set.databaseUrl.value;
        defaults.PATCHY_COMPANY_DB_URL = set.databaseUrl.value;
      }
      const told = yield* telemetry;
      yield* Console.log(telemetryLine(told));
      const reporting = ConfigProvider.fromUnknown(
        told.mode === "full"
          ? {
              PATCHY_POSTHOG_API_KEY: Redacted.value(yield* Receiver.key),
              PATCHY_POSTHOG_HOST: yield* Receiver.host
            }
          : {}
      );

      const limited = yield* memoryLimit(cgroups);
      if (Option.isSome(limited) && limited.value < minimumMemoryBytes)
        yield* Console.log(
          `The container's ${Math.floor(limited.value / MiB)} MiB memory limit is below the ${minimumMemoryBytes / MiB} MiB a self-hosted Patchy supports; its workers get the limits ${minimumMemoryBytes / MiB} MiB would give, and can take it past its limit.`
        );
      const configured = Option.flatMap(set.limits, decodeLimitsJson);
      const overridden = Option.isSome(configured)
        ? ", with PATCHY_LIMITS_JSON's entries over them"
        : "";
      // A setting that doesn't parse is left as it is, for the limits to refuse by name.
      const limits =
        Option.isNone(limited) || (Option.isSome(set.limits) && Option.isNone(configured))
          ? undefined
          : { ...workerLimits(limited.value), ...Option.getOrElse(configured, () => ({})) };
      if (Option.isNone(limited))
        yield* Console.log(
          `Worker limits: the registry's defaults, as the container has no memory limit${overridden}.`
        );
      else if (limits !== undefined)
        yield* Console.log(
          `Worker limits from the container's ${Math.floor(limited.value / MiB)} MiB memory limit${overridden}: ${encodeLimitsJson(
            Object.fromEntries(workerLimitIds.map((id) => [id, limits[id]]))
          )}`
        );

      const instance = ConfigProvider.orElse(
        ConfigProvider.fromUnknown(
          limits === undefined ? {} : { PATCHY_LIMITS_JSON: encodeLimitsJson(limits) }
        ),
        ConfigProvider.orElse(environment, ConfigProvider.fromUnknown(defaults))
      );
      return ConfigProvider.layer(
        ConfigProvider.make((path) =>
          path.length === 1 && typeof path[0] === "string" && reportingSettings.includes(path[0])
            ? reporting.load(path)
            : instance.load(path)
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
  version: Schema.String,
  superuser: Schema.Boolean
});
const decodeServerVersion = Schema.decodeUnknownEffect(ServerVersion);

const FailureCode = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[0-9A-Z_]{1,32}$/))
});
const decodeFailureCode = Schema.decodeUnknownOption(FailureCode);
/** A client failure's SQLSTATE (`3D000`) or system error code (`ECONNREFUSED`), if it has one. */
const failureCode = (error: SqlError.SqlError) =>
  Option.getOrUndefined(Option.map(decodeFailureCode(error.reason.cause), ({ code }) => code));
const waitedSeconds = 60;

/**
 * The line start-up logs when `DATABASE_URL` signs in as a superuser, as when a Postgres of a
 * person's own is given only that: it still starts, and the line says where the logins Patchy needs
 * instead are set up. The compose file never gives the server a superuser.
 */
export const superuserLine =
  "DATABASE_URL signs in as a Postgres superuser. Patchy needs none, and patch code runs in this container beside the server: docs/OPERATIONS.md › Self-hosted instances › Postgres roles sets up the logins it needs instead.";

/**
 * Waits up to a minute for Postgres at `DATABASE_URL` to answer, as a new volume's Postgres takes a
 * while to start listening, then refuses one older than `minimumPostgres`, and logs `superuserLine`
 * when the login it signed in as is a superuser, whatever role it may then act as. The minute
 * bounds the first attempt and every retry together, so an attempt that never answers (a connect
 * under `connect_timeout=0`, or a server that accepts and stays silent) ends there too. What
 * waiting can't fix fails at once: a URL the client can't use, a connection Postgres turns away,
 * its first query refused, a database that doesn't exist. It asks on a pool of its own, closed on
 * every path before the server opens its own.
 */
export const checkDatabase = Effect.gen(function* () {
  const url = yield* Config.Redacted("DATABASE_URL");
  let lastCode: string | undefined;
  const ask = Effect.scoped(
    Effect.gen(function* () {
      // The client reads the URL as it is made, before it connects: a failure here is the URL's.
      const client = yield* Layer.build(Sql.layerFromUrl(url)).pipe(
        Effect.catchTags({ SqlError: () => Effect.fail(new DatabaseUrlUnusable()) })
      );
      const sql = Context.get(client, SqlClient.SqlClient);
      // Qualified, so a table or function a user's search_path puts first can't answer instead.
      const asked = sql`SELECT pg_catalog.current_setting('server_version_num') AS "versionNumber",
        pg_catalog.current_setting('server_version') AS version,
        (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user) AS superuser`;
      const [row] = yield* asked.pipe(
        Effect.catchTags({
          SqlError: (error) => {
            const code = failureCode(error);
            if (error.reason._tag === "AuthenticationError")
              return Effect.fail(new DatabaseLoginRefused({ code }));
            // The client names the phase: refused while connecting, it is the database's CONNECT.
            if (error.reason._tag === "AuthorizationError")
              return Effect.fail(
                error.reason.operation === "query"
                  ? new DatabaseQueryRefused()
                  : new DatabaseLoginRefused({ code })
              );
            if (code === "3D000") return Effect.fail(new DatabaseMissing());
            lastCode = code;
            return Effect.fail(error);
          }
        })
      );
      return yield* decodeServerVersion(row);
    })
  );
  const unavailable = () => Effect.fail(new DatabaseUnavailable({ waitedSeconds, lastCode }));
  const server = yield* ask.pipe(
    Effect.catchTags({
      SqlError: () =>
        Console.log(
          `Waiting up to ${waitedSeconds} seconds for Postgres at DATABASE_URL to answer.`
        ).pipe(
          Effect.andThen(
            Effect.retry(ask, {
              schedule: Schedule.spaced("1 second"),
              while: SqlError.isSqlError
            })
          )
        )
    }),
    Effect.timeoutOrElse({ duration: `${waitedSeconds} seconds`, orElse: unavailable }),
    // Retries end only at the deadline; this types what they leave.
    Effect.catchTags({ SqlError: unavailable })
  );
  yield* requirePostgres(server);
  if (server.superuser) yield* Console.log(superuserLine);
});
