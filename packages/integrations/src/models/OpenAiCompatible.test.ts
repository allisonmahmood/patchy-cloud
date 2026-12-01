import { assert, describe, it } from "@effect/vitest";
import type {
  ModelUsage,
  ModelsDecideArgs,
  ModelsGenerateArgs,
  ModelsGenerated
} from "@patchy/api";
import { NodeCryptography } from "@patchy/core";
import { registry } from "@patchy/limits/registry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import type { ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import * as Check from "./Check.js";
import * as Errors from "./Errors.js";
import * as Fake from "./Fake.js";
import * as Models from "./Models.js";
import * as Network from "./Network.js";
import * as OpenAiCompatible from "./OpenAiCompatible.js";
import * as Source from "./Source.js";
import * as Wire from "./Wire.js";

/**
 * An OpenAI-compatible provider against the fake's gateway, a TLS listener on loopback under a
 * made-up name: its key check and suggestions, a text call and every way one ends, each refusal by
 * its status, a redirect and a compressed answer, an address the dial refuses, where the final
 * check falls, and the final request as the gateway receives it. A gateway of the test's own then
 * answers in every way a hostile or broken one might. The process's HTTP client, which every other
 * provider uses, is a tripwire here: nothing may reach it.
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

/**
 * A call's dispatch for `sealed`: where it goes, read as the store reads a stored address, and a
 * final check that answers it.
 */
const dispatch = (sealed: Redacted.Redacted<string>) =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    deadline: now + 20_000,
    attempt: { sent: false } as Source.Attempt,
    destination: Effect.succeed(Models.destinationOf("openai-compatible", sealed)?.name),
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

/** The adapter alone, over a network as given. */
const adapterOver = (network: Network.Network["Service"]) =>
  OpenAiCompatible.make().pipe(Effect.provide(Layer.succeed(Network.Network, network)));

const ANSWER_BYTES = registry["models.answer.bytes"].default;

/**
 * A gateway of the test's own on loopback, under the gateway's name, answering every request as
 * `state.respond` says, and the adapter dialling it; `state.closed` counts the connections closed.
 */
const scripted = Effect.gen(function* () {
  const tls = yield* Fake.certificates(Fake.GATEWAY_HOST);
  const state: { respond: (response: ServerResponse) => void; closed: number } = {
    respond: () => {},
    closed: 0
  };
  const server = createTlsServer(tls, (request, response) => {
    request.resume();
    request.on("end", () => state.respond(response));
  });
  server.on("secureConnection", (socket) => void socket.on("close", () => void state.closed++));
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () =>
        resume(Effect.succeed((server.address() as AddressInfo).port))
      );
    }),
    () =>
      Effect.callback<void>((resume) => {
        if ("closeAllConnections" in server) server.closeAllConnections();
        server.close(() => resume(Effect.void));
      })
  );
  const adapter = yield* adapterOver(
    Network.Network.of({
      resolve: () => Effect.succeed(["127.0.0.1"]),
      admits: () => true,
      destination: ({ address: dialled }) => ({ address: dialled, port }),
      ca: () => [tls.ca]
    })
  );
  return { state, adapter };
});

/** A Chat Completions answer that says `text`, with `extra` beside its own fields. */
const said = (text: string, extra: Readonly<Record<string, unknown>> = {}) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1_767_225_600,
  model: "juniper-notes",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
  ...extra
});

/** Answers 200 with `body` as it is, in one piece, its length declared. */
const sends = (body: string) => (response: ServerResponse) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(body);
};

/** `said(text)` padded with a field Patchy discards to exactly `bytes` bytes. */
const padded = (text: string, bytes: number) => {
  const bare = JSON.stringify(said(text, { pad: "" }));
  return JSON.stringify(said(text, { pad: "x".repeat(bytes - Buffer.byteLength(bare)) }));
};

describe("an OpenAI-compatible provider", () => {
  it.live(
    "answers a text call through the pinned dial, with the key as a bearer token, asking it uncompressed, and nothing else of Patchy's",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const used: Array<string> = [];
        const source = yield* sourceOf(fake, used);
        // The gateway takes the connected key and refuses any other, so the key it got is this one.
        fake.acceptGatewayKeys(["sk-gateway"]);
        const sending = yield* dispatch(credentials());
        const answer = yield* source.generate(target, generateArgs(), sending);
        assert.isTrue("text" in answer && answer.text.startsWith("Read "));
        assert.isNumber(answer.usage.inputTokens);
        assert.isTrue(sending.attempt.sent);
        const entry = fake.entries[0]!;
        assert.strictEqual(entry.path, "/v1/chat/completions");
        assert.strictEqual(entry.status, 200);
        assert.strictEqual(entry.model, "juniper-notes");
        assert.strictEqual(entry.encoding, "identity");
        // The model, the conversation and the cap: no storage directive, user, tool, stream or
        // structured output.
        assert.deepStrictEqual(entry.bodyKeys, ["max_tokens", "messages", "model"]);
        assert.include(entry.headers, "authorization");
        for (const header of ["traceparent", "b3", "openai-organization", "openai-project"])
          assert.notInclude(entry.headers, header);
        // Any other key is refused at the gateway.
        const other = failed(
          yield* Effect.exit(
            source.generate(target, generateArgs(), yield* dispatch(credentials("sk-other")))
          )
        );
        assert.deepStrictEqual(other.details, { sent: true, reason: "key", upstreamStatus: 401 });
        assert.deepStrictEqual(used, []);
      }).pipe(Effect.scoped)
  );

  it.live(
    "asks for a typed output in its instructions, never as structured output, and checks it on the host",
    () =>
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
        assert.deepStrictEqual(fake.entries[0]!.bodyKeys, ["max_tokens", "messages", "model"]);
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
    "ends as the answer's first choice says, and reads one of no other shape, or compressed, as unreadable, never the key",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const source = yield* sourceOf(fake, []);
        for (const [marker, code, reason] of [
          ["refuse", "model_refused", undefined],
          ["filter", "model_refused", undefined],
          ["truncate", "output_truncated", undefined],
          ["stop", "source_unavailable", "stopped"],
          ["shapeless", "source_unavailable", "answer"],
          // Compressed whatever it was asked: no answer Patchy reads.
          ["gzip", "source_unavailable", "answer"]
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

  it.live(
    "reads each refusal by its status, as its key check does, and never follows a redirect",
    () =>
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
          ],
          // A redirect to a private address, answered as its status and never followed.
          [
            "redirect",
            "source_unavailable",
            { sent: true, reason: "provider", upstreamStatus: 302 },
            undefined
          ]
        ] as const) {
          const before = fake.entries.length;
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
          assert.lengthOf(fake.entries, before + 1, marker);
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
          ["mismatch", "unavailable"],
          ["bare", "unavailable"],
          ["gzip", "unavailable"],
          ["redirect", "unavailable"]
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
        assert.isTrue(fake.entries.every((entry) => entry.encoding === "identity"));
        assert.deepStrictEqual(used, []);
      }).pipe(Effect.scoped)
  );

  it.live(
    "learns and admits where a call goes, then asks the final check, whose credentials go only to the address admitted",
    () =>
      Effect.gen(function* () {
        const fake = yield* Fake.start({ gateway: true });
        const gateway = fake.gateway!;
        const order: Array<string> = [];
        const adapter = yield* adapterOver(
          Network.Network.of({
            resolve: (host) =>
              Effect.sync(() => void order.push("resolve")).pipe(
                Effect.as(host === gateway.host ? ["127.0.0.1"] : [])
              ),
            admits: (host) => host === gateway.host,
            destination: ({ address: dialled }) => ({ address: dialled, port: gateway.port }),
            ca: () => [gateway.ca]
          })
        );
        const sending = (sealed: Redacted.Redacted<string>) =>
          Effect.map(Clock.currentTimeMillis, (now) => ({
            deadline: now + 20_000,
            attempt: { sent: false } as Source.Attempt,
            destination: Effect.sync(() => void order.push("destination")).pipe(Effect.as(address)),
            beforeSend: Effect.sync(() => void order.push("final check")).pipe(Effect.as(sealed))
          }));
        yield* adapter.generate(target, generateArgs(), undefined, yield* sending(credentials()));
        assert.deepStrictEqual(order, ["destination", "resolve", "final check"]);
        assert.lengthOf(fake.entries, 1);
        // Credentials the final check answers for another address than the one admitted go
        // nowhere: it changed while the name resolved.
        const moved = yield* sending(credentials("sk-gateway", `https://${gateway.host}/v2`));
        const refused = failed(
          yield* Effect.exit(adapter.generate(target, generateArgs(), undefined, moved))
        );
        assert.deepStrictEqual(
          refused,
          new Errors.Unavailable({ reason: "connection_changed", sent: false })
        );
        assert.isFalse(moved.attempt.sent);
        assert.lengthOf(fake.entries, 1);
      }).pipe(Effect.scoped)
  );

  it.live("sends nothing to an address the dial refuses, and says why", () =>
    Effect.gen(function* () {
      const fake = yield* Fake.start({ gateway: true });
      // A network whose one name resolves to a private network's address.
      const adapter = yield* adapterOver(
        Network.Network.of({
          resolve: (host) =>
            host === "intranet.example"
              ? Effect.succeed(["10.0.0.5"])
              : Effect.fail(new Network.LookupFailed({ host, reason: "ENOTFOUND" })),
          admits: () => false,
          destination: ({ address: dialled, port }) => ({ address: dialled, port }),
          ca: () => undefined
        })
      );
      const intranet = credentials("sk-gateway", "https://intranet.example/v1");
      const sending = yield* dispatch(intranet);
      const refused = failed(
        yield* Effect.exit(adapter.generate(target, generateArgs(), undefined, sending))
      );
      assert.deepStrictEqual(
        refused,
        new Errors.Unavailable({ reason: "unreachable", sent: false, refusedAddress: "private" })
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
      // A stored address that isn't one Patchy keeps is the address's to change, as Change
      // address can and Replace key can't, never a bad key.
      const stored = Redacted.make('{"address":"http://10.0.0.5","key":"sk"}');
      const unreadable = failed(
        yield* Effect.exit(
          adapter.generate(target, generateArgs(), undefined, yield* dispatch(stored))
        )
      );
      assert.deepStrictEqual(
        unreadable,
        new Errors.Unavailable({ reason: "unreachable", sent: false, refusedAddress: "unreadable" })
      );
      for (const sealed of [intranet, stored])
        assert.strictEqual(
          (failed(yield* Effect.exit(adapter.check(sealed))) as Check.KeyCheckRefused).reason,
          "address"
        );
      assert.deepStrictEqual(yield* adapter.models(intranet), []);
      assert.lengthOf(fake.entries, 0);
    }).pipe(Effect.scoped)
  );

  it.effect(
    "bounds a check and a role's suggestions by their own time, a resolver that never answers included",
    () =>
      Effect.gen(function* () {
        const adapter = yield* adapterOver(
          Network.Network.of({
            resolve: () => Effect.never,
            admits: () => true,
            destination: ({ address: dialled, port }) => ({ address: dialled, port }),
            ca: () => undefined
          })
        );
        const checking = yield* Effect.forkChild(Effect.exit(adapter.check(credentials())));
        const suggesting = yield* Effect.forkChild(adapter.models(credentials()));
        yield* TestClock.adjust(Check.SUGGEST_MS);
        // Suggestions give up at their three seconds, the check at its own.
        assert.deepStrictEqual(yield* Fiber.join(suggesting), []);
        yield* TestClock.adjust(Check.CHECK_MS);
        assert.strictEqual(
          (failed(yield* Fiber.join(checking)) as Check.KeyCheckRefused).reason,
          "unavailable"
        );
      })
  );

  it.live(
    "reads a Chat Completions answer by the rule OpenRouter's adapter keeps: what no plain answer holds fails, what only says nothing is nothing",
    () =>
      Effect.gen(function* () {
        const { state, adapter } = yield* scripted;
        const generate = () =>
          Effect.gen(function* () {
            return yield* Effect.exit(
              adapter.generate(target, generateArgs(), undefined, yield* dispatch(credentials()))
            );
          });
        const answer = said("Order toner for floor 2.");
        const choice = answer.choices[0]!;
        const usage = { inputTokens: 12, outputTokens: 4 };
        for (const [name, body] of [
          [
            "a refusal that isn't text",
            {
              ...answer,
              choices: [{ ...choice, message: { ...choice.message, refusal: { reason: "no" } } }]
            }
          ],
          [
            "a tool call",
            {
              ...answer,
              choices: [
                {
                  ...choice,
                  message: { ...choice.message, tool_calls: [{ id: "t", type: "function" }] }
                }
              ]
            }
          ],
          [
            "a message that isn't the assistant's",
            { ...answer, choices: [{ ...choice, message: { ...choice.message, role: "user" } }] }
          ],
          ["two choices", { ...answer, choices: [choice, { ...choice, index: 1 }] }]
        ] as const) {
          state.respond = sends(JSON.stringify(body));
          assert.deepStrictEqual(
            failed(yield* generate()),
            new Errors.Unavailable({ reason: "answer", sent: true, usage }),
            name
          );
        }
        // An error the body reports reads as the provider's failure, after a refusal and before
        // whatever finish reason is beside it, as OpenRouter's does.
        const errorBeside = (finish: string) => ({
          ...answer,
          error: { message: "upstream failed" },
          choices: [{ ...choice, finish_reason: finish }]
        });
        const errorOn = (finish: string) => ({
          ...answer,
          choices: [{ ...choice, finish_reason: finish, error: { message: "cut" } }]
        });
        for (const [name, body, expected] of [
          ...["stop", "length", "content_filter", "tool_calls"].flatMap((finish) => [
            [
              `an error beside a choice that finished ${finish}`,
              errorBeside(finish),
              new Errors.Unavailable({ reason: "provider", sent: true, usage })
            ] as const,
            [
              `an error on a choice that finished ${finish}`,
              errorOn(finish),
              new Errors.Unavailable({ reason: "provider", sent: true, usage })
            ] as const
          ]),
          [
            "a refusal beside an error",
            {
              ...errorBeside("stop"),
              choices: [{ ...choice, message: { ...choice.message, refusal: "No." } }]
            },
            new Errors.Refused({ usage })
          ] as const
        ]) {
          state.respond = sends(JSON.stringify(body));
          assert.deepStrictEqual(failed(yield* generate()), expected, name);
        }
        for (const [name, body] of [
          [
            "a refusal, tool calls and an error left null",
            {
              ...answer,
              error: null,
              choices: [
                { ...choice, message: { ...choice.message, refusal: null, tool_calls: null } }
              ]
            }
          ],
          [
            "an empty refusal and no tool calls",
            {
              ...answer,
              choices: [{ ...choice, message: { ...choice.message, refusal: "", tool_calls: [] } }]
            }
          ],
          // An error that says nothing, however a serializer spells it, at the top or on the choice.
          ...[null, false, "", [], {}].flatMap((nothing) => [
            [
              `an error of ${JSON.stringify(nothing)} beside it`,
              { ...answer, error: nothing }
            ] as const,
            [
              `an error of ${JSON.stringify(nothing)} on its choice`,
              { ...answer, choices: [{ ...choice, error: nothing }] }
            ] as const
          ]),
          // A whole number of seconds no date reaches: Effect's client throws building one from it.
          ["a creation time past any date", { ...answer, created: 9_000_000_000_000_000 }],
          ["no id, creation time or model", { choices: answer.choices, usage: answer.usage }]
        ] as const) {
          state.respond = sends(JSON.stringify(body));
          assert.deepStrictEqual(
            yield* generate(),
            Exit.succeed({ text: "Order toner for floor 2.", usage }),
            name
          );
        }
      }).pipe(Effect.scoped)
  );

  it.live(
    "reads a hostile or broken gateway's answer as one, never as an outcome it can't name",
    () =>
      Effect.gen(function* () {
        const { state, adapter } = yield* scripted;
        const generate = () =>
          Effect.gen(function* () {
            const sending = yield* dispatch(credentials());
            const exit = yield* Effect.exit(
              adapter.generate(target, generateArgs(), undefined, sending)
            );
            return { exit, sent: sending.attempt.sent };
          });
        const unread = (usage: ModelUsage = { inputTokens: null, outputTokens: null }) =>
          new Errors.Unavailable({ reason: "answer", sent: true, usage });
        const tooLarge = new Errors.TooLarge({ limitId: "models.answer.bytes" });
        const answer = said("Order toner for floor 2.");
        const counted = (counts: Readonly<Record<string, unknown>>) =>
          JSON.stringify({ ...answer, usage: counts });
        const failures: ReadonlyArray<
          readonly [string, (response: ServerResponse) => void, unknown]
        > = [
          ["a 200 that isn't JSON", sends("<html>Gateway error</html>"), unread()],
          // The provider's failure, as an error beside a choice reads.
          [
            "a 200 in an error's shape",
            sends('{"error":{"message":"overloaded","code":503}}'),
            new Errors.Unavailable({
              reason: "provider",
              sent: true,
              usage: { inputTokens: null, outputTokens: null }
            })
          ],
          [
            "no choices",
            sends(JSON.stringify({ usage: answer.usage })),
            unread({ inputTokens: 12, outputTokens: 4 })
          ],
          [
            "an empty list of choices",
            sends(JSON.stringify({ ...answer, choices: [] })),
            unread({ inputTokens: 12, outputTokens: 4 })
          ],
          [
            "an answer one byte past the bound",
            sends(padded("Order toner.", ANSWER_BYTES + 1)),
            tooLarge
          ],
          [
            "an answer past the bound, its length undeclared",
            (response) => {
              response.writeHead(200, { "content-type": "application/json" });
              response.write(padded("Order toner.", ANSWER_BYTES).slice(0, -1));
              response.end("}}");
            },
            tooLarge
          ]
        ];
        for (const [name, respond, expected] of failures) {
          state.respond = respond;
          const { exit, sent } = yield* generate();
          assert.deepStrictEqual(failed(exit), expected, name);
          assert.isTrue(sent, name);
        }
        const answers: ReadonlyArray<readonly [string, string, ModelsGenerated]> = [
          [
            "an answer at the bound exactly",
            padded("Order toner.", ANSWER_BYTES),
            { text: "Order toner.", usage: { inputTokens: 12, outputTokens: 4 } }
          ],
          [
            "no usage",
            JSON.stringify({ ...answer, usage: undefined }),
            { text: "Order toner for floor 2.", usage: { inputTokens: null, outputTokens: null } }
          ],
          [
            "counts negative, fractional and enormous",
            counted({ prompt_tokens: -3, completion_tokens: 2.5, total_tokens: 1e300 }),
            { text: "Order toner for floor 2.", usage: { inputTokens: null, outputTokens: null } }
          ],
          [
            "counts past the largest a token count can be",
            counted({ prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: "4" }),
            { text: "Order toner for floor 2.", usage: { inputTokens: null, outputTokens: null } }
          ]
        ];
        for (const [name, body, expected] of answers) {
          state.respond = sends(body);
          assert.deepStrictEqual((yield* generate()).exit, Exit.succeed(expected), name);
        }
      }).pipe(Effect.scoped)
  );

  it.live(
    "ends a call whose answer hangs or trickles past its time, closing the connection",
    () =>
      Effect.gen(function* () {
        const { state, adapter } = yield* scripted;
        for (const [name, respond] of [
          [
            "hangs",
            (response: ServerResponse) => {
              response.writeHead(200, { "content-type": "application/json" });
              response.write('{"choices":');
            }
          ],
          [
            "trickles",
            (response: ServerResponse) => {
              response.writeHead(200, { "content-type": "application/json" });
              const dripping = setInterval(() => response.write(" "), 100);
              response.on("close", () => clearInterval(dripping));
            }
          ]
        ] as const) {
          state.respond = respond;
          const closed = state.closed;
          const now = yield* Clock.currentTimeMillis;
          // Room past the send floor and the cut-off for a short window.
          const sending = {
            deadline: now + Wire.CUTOFF_MS + 2_500,
            attempt: { sent: false } as Source.Attempt,
            destination: Effect.succeed(address),
            beforeSend: Effect.succeed(credentials())
          };
          const error = failed(
            yield* Effect.exit(adapter.generate(target, generateArgs(), undefined, sending))
          );
          assert.strictEqual(error.code, "timeout", name);
          assert.deepStrictEqual(error.details, { sent: true }, name);
          for (let waited = 0; state.closed === closed && waited < 50; waited++)
            yield* Effect.sleep(20);
          assert.strictEqual(state.closed, closed + 1, name);
        }
      }).pipe(Effect.scoped),
    20_000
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
