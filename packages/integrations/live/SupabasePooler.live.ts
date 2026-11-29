import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Source from "../src/postgres/Source.js";

/**
 * Supabase's real shared poolers, reached as production reaches a database and with no Supabase
 * account: DNS admission, an IPv4 address, TLS verified against Supabase's roots, then a startup
 * as a role in a project that doesn't exist. TLS completes, so the pooler itself answers the
 * login, and Patchy says what that answer means. Needs the internet: `pnpm test:supabase`.
 */

const poolers = [
  "aws-0-us-east-1.pooler.supabase.com",
  "aws-1-us-east-1.pooler.supabase.com",
  "aws-0-eu-central-1.pooler.supabase.com"
];
/** A project ref's shape, twenty lowercase letters, naming no project. */
const NO_PROJECT = "patchylivetestnoproj";

/** What the driver said, without the credential: its class, SQLSTATE, severity and text. */
const said = (cause: unknown) =>
  cause instanceof Error
    ? {
        name: cause.name,
        ...("code" in cause ? { code: cause.code } : {}),
        ...("severity" in cause ? { severity: cause.severity } : {}),
        message: cause.message
      }
    : cause;

for (const host of poolers) {
  it.live(`${host} passes verified TLS and refuses a project it doesn't have`, () =>
    Effect.gen(function* () {
      const source = yield* Source.Source;
      const failure = yield* source
        .test(
          Redacted.make(
            `postgres://patchy.${NO_PROJECT}:invented-password@${host}:5432/postgres?sslmode=verify-full`
          )
        )
        .pipe(Effect.flip);
      console.log(
        JSON.stringify({
          host,
          tag: failure._tag,
          code: failure.code,
          message: failure.message,
          pooler: Redacted.isRedacted(failure.cause)
            ? said(Redacted.value(failure.cause))
            : undefined
        })
      );
      assert.notStrictEqual(failure.code, "tls_required");
      assert.strictEqual(failure.code, "supabase_login_unknown");
    }).pipe(Effect.provide(Source.layer))
  );
}
