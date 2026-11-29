// @effect-diagnostics nodeBuiltinImport:off -- Docker, OpenSSL and the container's files are the harness's boundary.
/**
 * Supabase's own Postgres image, `supabase/postgres`, as a database an admin connects to Patchy:
 * its `postgres` role is the dashboard's (NOSUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS),
 * with its schemas, extensions and default grants. It runs in Docker on a loopback port chosen at
 * random, serving TLS with a certificate a disposable CA signed for `SUPABASE_HOST`. A global
 * setup: started once per run, removed after it, and named by `PATCHY_SUPABASE_LIVE_PREFIX` so a
 * shared machine can tell runs apart. It needs no secrets or Supabase account.
 *
 * A suite reaches it through the real `Source` and `SourceClient` with `network(live)`, which
 * resolves `SUPABASE_HOST` to a public stand-in address, dials the container instead and trusts
 * the run's CA for that host alone; `credentials` writes the connection string an admin would
 * paste, `asPostgres` runs setup SQL as the dashboard's `postgres` role, `postgresSession` holds
 * one such login open, and `clear` removes what a suite set up.
 */
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Pg from "pg";
import * as SourceNetwork from "../src/postgres/SourceNetwork.js";

const run = promisify(execFile);

/** PG17, pushed 2026-11-03. */
export const SUPABASE_IMAGE =
  "supabase/postgres:17.11.0.018@sha256:7c31363a3f7434ff14945f1b8a4880e6eca8b362e197e88b87c476c77aa3cf8c";
/** The host the certificate names, which an admin's connection string types. */
export const SUPABASE_HOST = "db.supabase-live.test";
/** Where `SUPABASE_HOST` resolves: public, so Patchy's address check admits it as production's. */
const STAND_IN = "8.8.8.8";

/** The container's loopback port, the run's CA and the `postgres` role's password. */
export interface LiveSupabase {
  readonly host: string;
  readonly port: number;
  readonly ca: string;
  readonly password: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    supabase: LiveSupabase;
  }
}

/**
 * The network Patchy's Postgres client runs on in this tier: `SUPABASE_HOST` resolves to a public
 * stand-in, every socket dials the container, and the run's CA is trusted for that host only.
 * DNS admission, TLS and the hostname check stay SourceClient's.
 */
export const network = (live: LiveSupabase) =>
  SourceNetwork.SourceNetwork.of({
    resolve: (host) =>
      host === live.host
        ? Effect.succeed([{ address: STAND_IN }])
        : Effect.fail(
            new SourceNetwork.LookupFailed({
              host,
              cause: Redacted.make(new Error("Only the harness's host resolves here."))
            })
          ),
    socket: Effect.sync(() => {
      const socket = new Socket();
      const connect = socket.connect.bind(socket);
      socket.connect = (() => connect(live.port, "127.0.0.1")) as typeof socket.connect;
      return socket;
    }),
    ca: (host) => (host === live.host ? [live.ca] : [])
  });

/** The connection string an admin pastes for `role`, as Supabase's Connect dialog writes one. */
export const credentials = (live: LiveSupabase, role: string, password: string) =>
  Redacted.make(
    `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${live.host}:5432/postgres?sslmode=verify-full`
  );

/** A login as the dashboard's `postgres` role, over the same verified TLS. */
const client = (live: LiveSupabase) =>
  new Pg.Client({
    host: "127.0.0.1",
    port: live.port,
    user: "postgres",
    password: live.password,
    database: "postgres",
    ssl: { ca: [live.ca], servername: live.host, minVersion: "TLSv1.2" },
    connectionTimeoutMillis: 5_000
  });

/**
 * One login as `postgres`, held for the scope, for statements that must share a session, such as
 * a transaction that holds a row lock while Patchy waits on it.
 */
export const postgresSession = (live: LiveSupabase) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const admin = client(live);
      await admin.connect();
      return admin;
    }),
    (admin) => Effect.promise(() => admin.end())
  ).pipe(
    Effect.map(
      (admin) =>
        (statement: string, parameters: Array<unknown> = []) =>
          Effect.promise(
            async () => (await admin.query<Record<string, unknown>>(statement, parameters)).rows
          )
    )
  );

/** Runs `statement`, which may hold several, as `postgres`, as the dashboard's SQL editor does. */
export const asPostgres = (
  live: LiveSupabase,
  statement: string,
  parameters: Array<unknown> = []
) =>
  postgresSession(live).pipe(
    Effect.flatMap((run) => run(statement, parameters)),
    Effect.scoped
  );

/**
 * Removes what a suite set up from the connect page's snippets: its tables, and the `patchy` role
 * with its grants. Suites share one container, so each starts from Supabase's own state. The
 * dashboard's `postgres` can't `DROP OWNED BY` a role it created, so the tables go first.
 */
export const clear = (live: LiveSupabase) =>
  asPostgres(
    live,
    `DROP TABLE IF EXISTS public.orders, public.customers, public.audit_log CASCADE;
    DROP FUNCTION IF EXISTS public.record_order_change();
    DO $$ BEGIN
      IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'patchy') THEN
        REVOKE ALL ON SCHEMA public FROM patchy;
        DROP ROLE patchy;
      END IF;
    END $$;`
  );

const docker = async (...args: string[]) => (await run("docker", args)).stdout.trim();
/** The loopback port Docker published for the container's 5432. */
const published = async (name: string) => {
  const mapping = await docker("port", name, "5432/tcp");
  const found = /:(\d+)\s*$/m.exec(mapping.split("\n")[0] ?? "");
  if (found === null) throw new Error(`Docker published no port for ${name}:5432.`);
  return Number(found[1]);
};
/**
 * Waits for a login as `postgres` over TLS: the image initialises on a socket-only server first,
 * and Docker's proxy accepts and closes while it does. Gives up after two minutes.
 */
const ready = async (live: LiveSupabase) => {
  let last: unknown;
  for (const deadline = Date.now() + 120_000; Date.now() < deadline;) {
    const admin = client(live);
    admin.on("error", () => {});
    try {
      await admin.connect();
      await admin.query("SELECT 1");
      await admin.end();
      return;
    } catch (cause) {
      last = cause;
      await admin.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  throw new Error(`Supabase's Postgres didn't take a TLS login within two minutes.`, {
    cause: last
  });
};

const certificates = async (directory: string) => {
  const at = (name: string) => join(directory, name);
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Patchy Supabase live CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    at("ca.key"),
    "-out",
    at("ca.pem")
  ]);
  await run("openssl", [
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    `/CN=${SUPABASE_HOST}`,
    "-keyout",
    at("tls.key"),
    "-out",
    at("tls.csr")
  ]);
  await writeFile(
    at("tls.ext"),
    [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=DNS:${SUPABASE_HOST}`
    ].join("\n")
  );
  await run("openssl", [
    "x509",
    "-req",
    "-in",
    at("tls.csr"),
    "-CA",
    at("ca.pem"),
    "-CAkey",
    at("ca.key"),
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    at("tls.ext"),
    "-out",
    at("tls.crt")
  ]);
  // The container copies them for its postgres user, which owns its key at 0600.
  for (const file of ["tls.crt", "tls.key"]) await chmod(at(file), 0o644);
  return readFile(at("ca.pem"), "utf8");
};

export default async function setup({
  provide
}: {
  provide: (key: "supabase", value: LiveSupabase) => void;
}) {
  await docker("version", "--format", "{{.Server.Version}}").catch((cause: unknown) => {
    throw new Error(
      "The Supabase live tier runs Supabase's Postgres image in Docker, and Docker isn't answering here.",
      { cause }
    );
  });
  const name = `${process.env.PATCHY_SUPABASE_LIVE_PREFIX ?? `patchy-supabase-live-${process.pid}`}-postgres`;
  const directory = await mkdtemp(join(tmpdir(), "patchy-supabase-live-"));
  const teardown = async () => {
    await docker("rm", "-f", name).catch(() => "");
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const ca = await certificates(directory);
    const password = "supabase-live-password";
    await docker(
      "run",
      "-d",
      "--name",
      name,
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "-v",
      `${join(directory, "tls.crt")}:/certs/tls.crt:ro`,
      "-v",
      `${join(directory, "tls.key")}:/certs/tls.key:ro`,
      "-p",
      "127.0.0.1::5432",
      "--entrypoint",
      "sh",
      SUPABASE_IMAGE,
      "-c",
      [
        "install -o postgres -g postgres -m 600 /certs/tls.key /etc/postgresql/tls.key",
        "install -o postgres -g postgres -m 644 /certs/tls.crt /etc/postgresql/tls.crt",
        // The image's own entrypoint and command, with TLS on.
        "exec docker-entrypoint.sh postgres -D /etc/postgresql -c ssl=on -c ssl_cert_file=/etc/postgresql/tls.crt -c ssl_key_file=/etc/postgresql/tls.key"
      ].join(" && ")
    );
    const live: LiveSupabase = { host: SUPABASE_HOST, port: await published(name), ca, password };
    await ready(live);
    provide("supabase", live);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
