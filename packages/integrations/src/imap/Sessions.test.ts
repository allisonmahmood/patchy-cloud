import { assert, it } from "@effect/vitest";
import { ContractLimits } from "@patchy/limits";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Sessions from "./Sessions.js";
import * as Source from "./Source.js";
import { ImapFlow } from "imapflow";

for (const stalled of ["credentials", "login pause", "retry admission"] as const) {
  it.effect(`releases the gates at the deadline during stalled ${stalled}`, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const refused = new Source.LoginRefused({ host: "mail.example.test", reply: null });
        const sessions = yield* Sessions.make.pipe(
          Effect.provideService(Source.Source, {
            inspect: () => Effect.die("No discovery in a call"),
            open: () =>
              stalled === "retry admission"
                ? Effect.sync(
                    () =>
                      new ImapFlow({
                        host: "mail.example.test",
                        port: 993,
                        auth: { user: "reader", pass: "fixture" },
                        logger: false
                      })
                  )
                : Effect.fail(refused)
          }),
          Effect.provideService(ContractLimits.overrides, {
            "imap.calls.concurrent": 1,
            "imap.server.concurrent": 1,
            "imap.host.concurrent": 1
          })
        );
        const entered = yield* Deferred.make<void>();
        const unblock = yield* Deferred.make<void>();
        const finished = yield* Ref.make(false);
        const delayed = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(unblock)),
          Effect.andThen(Effect.fail(refused))
        );
        const settings = Source.settings(
          yield* Source.parseCredentials(
            Source.credentials({
              host: "mail.example.test",
              port: 993,
              security: "tls",
              username: "reader",
              password: "fixture"
            })
          )
        );
        const now = yield* Clock.currentTimeMillis;
        let admissions = 0;
        const lease: Sessions.Lease<Source.OpenError> = {
          companyId: "company",
          connectionId: "mailbox",
          host: "mail.example.test",
          username: "reader",
          deadline: now + 5_000,
          admit: Effect.suspend(() => {
            admissions++;
            return stalled === "retry admission" && admissions > 1
              ? delayed
              : Effect.succeed({
                  credentialRevision: 1,
                  settings: stalled === "credentials" ? delayed : Effect.succeed(settings)
                });
          }),
          opened: Effect.void,
          reusable: () => false,
          openError: (error) => (stalled === "login pause" ? delayed : Effect.fail(error))
        };
        const running = yield* Effect.forkChild(
          sessions
            .lease(lease, () =>
              stalled === "retry admission"
                ? Effect.fail(new Sessions.SessionLost({ host: "mail.example.test" }))
                : Effect.void
            )
            .pipe(Effect.flip, Effect.ensuring(Ref.set(finished, true)))
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust("5 seconds");
        const settledAtDeadline = yield* Ref.get(finished);
        yield* Deferred.succeed(unblock, undefined);
        const result = yield* Fiber.join(running);
        assert.strictEqual(result.code, "timeout");
        assert.isTrue(
          settledAtDeadline,
          "The deadline must interrupt the stalled operation and release every gate"
        );
        const next = yield* Effect.flip(
          sessions.lease(
            { ...lease, deadline: now + 15_000, admit: Effect.fail(refused) },
            () => Effect.void
          )
        );
        assert.strictEqual(next.code, "auth_failed");
      })
    )
  );
}
