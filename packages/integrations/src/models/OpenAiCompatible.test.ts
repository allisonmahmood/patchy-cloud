import { assert, describe, it } from "@effect/vitest";
import type { ModelsDecideArgs, ModelsGenerateArgs } from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as OpenAiCompatible from "./OpenAiCompatible.js";
import * as Source from "./Source.js";

/**
 * An OpenAI-compatible provider against the fake's gateway, a TLS listener on loopback under a
 * made-up name: its key check and suggestions, a text call and every way one ends, each refusal by
 * its status, an address the dial refuses, and the final request as the gateway receives it. The
 * process's HTTP client, which every other provider uses, is a tripwire here: nothing may reach it.
 */

const target = { provider: "openai-compatible", model: "juniper-notes" } as const;
const address = `https://${Fake.GATEWAY_HOST}/v1`;
const credentials = (key = "sk-gateway", at = address) =>
  Models.openAiCompatibleCredentials({ address: at, key });

/** The process's HTTP client, which an OpenAI-compatible provider must never use. */
const tripwire = (used: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => void used.push(request.url)).pipe(
        Effect.andThen(Effect.die(new Error("The process's HTTP client was used.")))
      )
    )
  );

/** The source at the fake, the gateway on loopback, the process's client a tripwire. */
const sourceOf = (fake: Fake.Fake, used: Array<string>) =>
  Source.makeAt(fake.url, () => (fake.gateway === undefined ? [] : [fake.gateway])).pipe(
    Effect.provide([tripwire(used), NodeCryptography.layer])
  );

const dispatch = (sealed: Redacted.Redacted<string>) =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    deadline: now + 20_000,
    attempt: { sent: false } as Source.Attempt,
    beforeSend: Effect.succeed(sealed)
  }));

const generateArgs = (
  input = "The printer on floor 2 is out of toner."
): typeof ModelsGenerateArgs.Type => ({
  instructions: "Summarise the request.",
  input,
  maxOutputTokens: 200
});

const failed = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (error === undefined || error._tag !== "Fail") throw new Error("expected a typed failure");
  return error.error;
};

describe("an OpenAI-compatible provider", () => {
  it.live(
    "answers a text call through the pinned dial, with the key as a bearer token and nothing else of Patchy's",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const used: Array<string> = [];
        const source = yield* sourceOf(fake, used);
        const sending = yield* dispatch(credentials());
        const answer = yield* source.generate(target, generateArgs(), sending);
        assert.isTrue("text" in answer && answer.text.startsWith("Read "));
        assert.isNumber(answer.usage.inputTokens);
        assert.isTrue(sending.attempt.sent);
        const entry = fake.entries[0]!;
        assert.strictEqual(entry.path, "/v1/chat/completions");
        assert.strictEqual(entry.model, "juniper-notes");
        // The model, the conversation and the cap: no storage directive, user, tool or stream.
        assert.deepStrictEqual(entry.bodyKeys, ["max_tokens", "messages", "model"]);
        assert.include(entry.headers, "authorization");
        for (const header of ["traceparent", "b3", "openai-organization", "openai-project"])
          assert.notInclude(entry.headers, header);
        assert.deepStrictEqual(used, []);
      }).pipe(Effect.scoped)
  );

  it.live("sends a typed output as structured output, and checks it on the host", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      const source = yield* sourceOf(fake, []);
      const output = {
        kind: "object",
        fields: { team: { kind: "enum", values: ["billing", "technical"] } }
      } as const;
      const answer = yield* source.generate(
        target,
        { ...generateArgs(), output },
        yield* dispatch(credentials())
      );
      assert.isTrue("value" in answer);
      assert.include(fake.entries[0]!.bodyKeys, "response_format");
      const mismatched = failed(
        yield* Effect.exit(
          source.generate(
            target,
            { ...generateArgs("[fake:mismatch]"), output },
            yield* dispatch(credentials())
          )
        )
      );
      assert.strictEqual(mismatched.code, "shape_mismatch");
    }).pipe(Effect.scoped)
  );

  it.live(
    "ends as the answer's first choice says, and reads one of no other shape as unreadable, never the key",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const source = yield* sourceOf(fake, []);
        for (const [marker, code, reason] of [
          ["refuse", "model_refused", undefined],
          ["filter", "model_refused", undefined],
          ["truncate", "output_truncated", undefined],
          ["stop", "source_unavailable", "stopped"],
          ["shapeless", "source_unavailable", "answer"]
        ] as const) {
          const error = failed(
            yield* Effect.exit(
              source.generate(
                target,
                generateArgs(`[fake:${marker}]`),
                yield* dispatch(credentials())
              )
            )
          );
          assert.strictEqual(error.code, code, marker);
          assert.strictEqual("reason" in error ? error.reason : undefined, reason, marker);
        }
      }).pipe(Effect.scoped)
  );

  it.live("reads each refusal by its status, as its key check does", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      const source = yield* sourceOf(fake, []);
      for (const [marker, code, details, permission] of [
        [
          "key",
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 401 },
          undefined
        ],
        // A 403 is a permission the key lacks, the key's to change, marked for the admin's page.
        [
          "forbidden",
          "source_unavailable",
          { sent: true, reason: "key", upstreamStatus: 403 },
          true
        ],
        ["rate", "source_rate_limited", { sent: true, limit: "requests" }, undefined],
        ["quota", "source_rate_limited", { sent: true, limit: "quota" }, undefined],
        [
          "invalid",
          "invalid_request",
          { sent: true, reason: "provider", upstreamStatus: 400 },
          undefined
        ],
        [
          "overloaded",
          "source_unavailable",
          { sent: true, reason: "provider", upstreamStatus: 503 },
          undefined
        ]
      ] as const) {
        const error = failed(
          yield* Effect.exit(
            source.generate(
              target,
              generateArgs(),
              yield* dispatch(credentials(`sk-[fake:${marker}]`))
            )
          )
        );
        assert.strictEqual(error.code, code, marker);
        assert.deepStrictEqual(error.details, details, marker);
        assert.strictEqual(
          "permission" in error ? error.permission : undefined,
          permission,
          marker
        );
      }
    }).pipe(Effect.scoped)
  );

  it.live(
    "checks a key by its free model list through the pinned dial, and suggests its models",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const used: Array<string> = [];
        const source = yield* sourceOf(fake, used);
        yield* source.check("openai-compatible", credentials());
        assert.deepStrictEqual(yield* source.models("openai-compatible", credentials(), "text"), [
          "juniper-notes",
          "juniper-notes-mini"
        ]);
        for (const [marker, reason] of [
          ["key", "key"],
          ["forbidden", "permission"],
          ["mismatch", "unavailable"]
        ] as const)
          assert.strictEqual(
            (
              failed(
                yield* Effect.exit(
                  source.check("openai-compatible", credentials(`sk-[fake:${marker}]`))
                )
              ) as Check.KeyCheckRefused
            ).reason,
            reason,
            marker
          );
        assert.isTrue(fake.entries.every((entry) => entry.path === "/v1/models"));
        assert.deepStrictEqual(used, []);
      }).pipe(Effect.scoped)
  );

  it.live("sends nothing to an address the dial refuses, and says why", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      // The adapter alone, over a network whose one name resolves to a private network's address.
      const adapter = yield* OpenAiCompatible.make().pipe(
        Effect.provide(
          Layer.succeed(
            Network.Network,
            Network.Network.of({
              resolve: (host) =>
                host === "intranet.example"
                  ? Effect.succeed(["10.0.0.5"])
                  : Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" })),
              admits: () => false,
              destination: ({ address: dialled, port }) => ({ address: dialled, port }),
              ca: () => undefined
            })
          )
        )
      );
      const intranet = credentials("sk-gateway", "https://intranet.example/v1");
      const sending = yield* dispatch(intranet);
      const refused = failed(
        yield* Effect.exit(adapter.generate(target, generateArgs(), undefined, sending))
      );
      assert.deepStrictEqual(
        refused,
        new Errors.Unavailable({ reason: "unreachable", sent: false, privateAddress: true })
      );
      assert.isFalse(sending.attempt.sent);
      const unresolved = failed(
        yield* Effect.exit(
          adapter.generate(
            target,
            generateArgs(),
            undefined,
            yield* dispatch(credentials("sk-gateway", "https://nowhere.example/v1"))
          )
        )
      );
      assert.deepStrictEqual(
        unresolved,
        new Errors.Unavailable({ reason: "unreachable", sent: false })
      );
      // Credentials whose address isn't one Patchy keeps are refused as an unusable key.
      const unreadable = failed(
        yield* Effect.exit(
          adapter.generate(
            target,
            generateArgs(),
            undefined,
            yield* dispatch(Redacted.make('{"address":"http://10.0.0.5","key":"sk"}'))
          )
        )
      );
      assert.deepStrictEqual(unreadable, new Errors.Unavailable({ reason: "key", sent: false }));
      assert.strictEqual(
        (failed(yield* Effect.exit(adapter.check(intranet))) as Check.KeyCheckRefused).reason,
        "address"
      );
      assert.deepStrictEqual(yield* adapter.models(intranet), []);
      assert.lengthOf(fake.entries, 0);
    }).pipe(Effect.scoped)
  );

  it.live("serves no decision, sending nothing", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      const source = yield* sourceOf(fake, []);
      const args: typeof ModelsDecideArgs.Type = {
        input: "The printer is out of toner.",
        questions: { urgent: { type: "yesNo", instructions: "Is it urgent?" } }
      };
      const error = failed(
        yield* Effect.exit(source.decide(target, args, yield* dispatch(credentials())))
      );
      assert.deepStrictEqual(error, new Errors.Unavailable({ reason: "model", sent: false }));
      assert.lengthOf(fake.entries, 0);
    }).pipe(Effect.scoped)
  );
});
