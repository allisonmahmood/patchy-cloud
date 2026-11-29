import * as Notion from "./notion/Operations.js";
import * as NotionSource from "./notion/Source.js";
import { assert, it } from "@effect/vitest";
import { Cryptography, NodeCryptography } from "@patchy/core";
import { Binding, Runtime } from "@patchy/runtime/core";
import { CURRENT_RELEASE, WIRE_VERSION } from "@patchy/api";
import * as Testing from "@patchy/sql/testing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as Access from "./Access.js";
import * as Call from "./Call.js";
import * as ConnectionStore from "./ConnectionStore.js";
import * as ConnectionStoreDev from "./ConnectionStoreDev.js";
import * as CredentialKeys from "./CredentialKeys.js";
import type { Target } from "./definition.js";
import * as Attio from "./attio/Operations.js";
import * as AttioSource from "./attio/Source.js";
import * as PostHog from "./posthog/Operations.js";
import * as PostHogSource from "./posthog/Source.js";
import * as Github from "./github/Operations.js";
import * as GithubSource from "./github/Source.js";
import * as GithubAccess from "./github/Access.js";

let sends = 0;
const services = Layer.mergeAll(
  NotionSource.layer,
  AttioSource.layer,
  PostHogSource.layer,
  GithubAccess.layer.pipe(Layer.provideMerge(GithubSource.layer))
).pipe(
  Layer.provideMerge(
    CredentialKeys.layerFromKeys(Redacted.make(`test:${Buffer.alloc(32, 6).toString("base64")}`))
  ),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(NodeCryptography.layer),
  Layer.provide(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() =>
        Effect.sync(() => {
          sends++;
        }).pipe(Effect.andThen(Effect.die("No provider request may leave admission")))
      )
    )
  )
);
const fields = {
  id: "conn_admission",
  companyId: "cmp_admission",
  handle: "admission",
  description: "Admission test",
  mode: "company",
  status: "connected",
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: "usr_admission"
} as const;
type Requirements =
  | NotionSource.Source
  | AttioSource.Source
  | PostHogSource.Source
  | GithubSource.Source
  | GithubAccess.Access
  | Cryptography.Cryptography;
interface Case {
  readonly name: string;
  readonly connection: ConnectionStore.Connection;
  readonly changed: ConnectionStore.Connection;
  readonly run: (
    target: Target<Runtime.AccessDenied | Access.OwnerCannotUse>
  ) => Effect.Effect<unknown, Runtime.RuntimeError, Requirements | ConnectionStore.ConnectionStore>;
  readonly slot: Effect.Effect<
    (effect: Effect.Effect<void>) => Effect.Effect<void, Runtime.RuntimeError>,
    never,
    Requirements
  >;
  readonly published: Effect.Effect<
    unknown,
    Runtime.RuntimeError,
    Requirements | ConnectionStore.ConnectionStore | Binding.Binding
  >;
  readonly slots: number;
}
const attio = {
  ...fields,
  integration: "attio",
  display: {
    workspace: { id: "workspace", name: "Workspace", slug: "workspace" },
    keyHint: "hint",
    scopes: []
  }
} satisfies ConnectionStore.Connection;
const posthog = {
  ...fields,
  integration: "posthog",
  display: { region: "us", projectId: 1, keyHint: "hint" }
} satisfies ConnectionStore.Connection;
const github = {
  ...fields,
  integration: "github",
  display: {
    installationId: 1,
    account: { id: 1, login: "account", type: "Organization" },
    repositories: []
  },
  suspendedAt: null
} satisfies ConnectionStore.Connection;
const notion = {
  ...fields,
  integration: "notion",
  display: {
    workspace: { id: "workspace", name: "Workspace" },
    botId: "bot",
    access: "write",
    keyHint: "hint"
  }
} satisfies ConnectionStore.Connection;
const cases: ReadonlyArray<Case> = [
  {
    name: "Notion",
    connection: notion,
    changed: { ...notion, display: { ...notion.display, botId: "replacement" } },
    published: Call.published(
      Notion.callDefinition,
      "listPeople",
      { connection: "connection" },
      () => new Runtime.InvalidRequest({})
    ),
    slots: 3,
    run: (target) =>
      Call.run(
        Notion.callDefinition,
        "listPeople",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(
      NotionSource.Source,
      (source) => (effect) =>
        source.withSlot("bot", 60_000)(effect).pipe(Effect.mapError(Notion.failure))
    )
  },
  {
    name: "Attio",
    published: Call.published(
      Attio.callDefinition,
      "listMembers",
      { connection: "connection" },
      () => new Runtime.InvalidRequest({})
    ),
    connection: attio,
    changed: {
      ...attio,
      display: { ...attio.display, workspace: { ...attio.display.workspace, id: "other" } }
    },
    slots: 4,
    run: (target) =>
      Call.run(
        Attio.callDefinition,
        "listMembers",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(AttioSource.Source, (source) => source.withSlot("workspace", 60_000))
  },
  {
    name: "PostHog",
    published: Call.published(
      PostHog.callDefinition,
      "query",
      { connection: "connection", name: "count", query: "SELECT 1", shape: {} },
      () => new Runtime.InvalidRequest({})
    ),
    connection: posthog,
    changed: { ...posthog, display: { ...posthog.display, region: "eu" } },
    slots: 3,
    run: (target) =>
      Call.run(
        PostHog.callDefinition,
        "query",
        target,
        { name: "count", query: "SELECT 1", shape: {} },
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(PostHogSource.Source, (source) => source.withSlot("us:1", 60_000))
  },
  {
    name: "GitHub",
    published: Call.published(
      Github.callDefinition,
      "listRepos",
      { connection: "connection" },
      () => new Runtime.InvalidRequest({})
    ),
    connection: github,
    changed: { ...github, display: { ...github.display, installationId: 2 } },
    slots: 4,
    run: (target) =>
      Call.run(
        Github.callDefinition,
        "listRepos",
        target,
        {},
        {
          companyId: fields.companyId,
          patchId: null,
          deadline: target.deadline,
          door: "dev",
          alias: fields.handle
        }
      ),
    slot: Effect.map(GithubSource.Source, (source) => source.withSlot("1", 60_000))
  }
];
it.layer(services)("shared read admission", (it) => {
  it.effect("GitHub checks cooldown before taking a slot and again after waiting", () =>
    Effect.gen(function* () {
      const source = yield* GithubSource.Source;
      const queued = yield* Deferred.make<void>();
      let slotAttempts = 0;
      let bodies = 0;
      const access = yield* GithubAccess.make.pipe(
        Effect.provideService(
          GithubSource.Source,
          GithubSource.Source.of({
            ...source,
            withSlot:
              (place, deadline) =>
              <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                Effect.gen(function* () {
                  slotAttempts++;
                  yield* Deferred.succeed(queued, undefined);
                  return yield* source.withSlot(place, deadline)(effect);
                })
          })
        )
      );
      const body = Effect.sync(() => {
        bodies++;
      });
      yield* access.cooldown(991, 60_000);
      assert.instanceOf(
        yield* access.withSlot("991", 60_000)(body).pipe(Effect.flip),
        GithubSource.RateLimited
      );
      assert.strictEqual(slotAttempts, 0);
      const release = yield* Deferred.make<void>();
      const holding = [];
      for (let index = 0; index < 4; index++) {
        const entered = yield* Deferred.make<void>();
        holding.push(
          yield* source
            .withSlot(
              "992",
              60_000
            )(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
            .pipe(Effect.forkChild)
        );
        yield* Deferred.await(entered);
      }
      const waiting = yield* access
        .withSlot(
          "992",
          60_000
        )(body)
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(queued);
      yield* access.cooldown(992, 60_000);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(holding, Fiber.join);
      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.instanceOf(result.failure, GithubSource.RateLimited);
      assert.strictEqual(bodies, 0);
      assert.strictEqual(slotAttempts, 1);
    })
  );

  for (const provider of cases) {
    for (const door of ["dev", "published"] as const) {
      it.effect(
        `${provider.name} ${door}: queued refusals send nothing and open no credentials`,
        () =>
          Effect.gen(function* () {
            for (const changed of [
              "paused",
              "removed",
              "owner",
              "viewer",
              "target",
              "handle"
            ] as const) {
              let current: ConnectionStore.Connection = provider.connection;
              let decrypts = 0;
              const beforeSends = sends;
              let removed = false;
              let owner = true;
              let viewer = true;
              const loaded = yield* Deferred.make<void>();
              const base = yield* ConnectionStore.ConnectionStore.pipe(
                Effect.provide(ConnectionStoreDev.layer())
              );
              const store = ConnectionStore.ConnectionStore.of({
                ...base,
                ownerCanUse: () => Effect.suspend(() => Effect.succeed(owner)),
                get: () =>
                  Effect.suspend(() =>
                    removed
                      ? Effect.fail(
                          new ConnectionStore.ConnectionNotFound({
                            companyId: fields.companyId,
                            lookup: { id: fields.id }
                          })
                        )
                      : Deferred.succeed(loaded, undefined).pipe(Effect.as(current))
                  ),
                snapshot: () =>
                  provider.name === "Notion"
                    ? Effect.succeed({
                        integration: "notion" as const,
                        snapshot: {
                          workspace: notion.display.workspace,
                          botId: "bot",
                          access: "write" as const,
                          dataSources: [],
                          exclusions: []
                        }
                      })
                    : Effect.succeed({
                        integration: "attio",
                        snapshot: {
                          version: 1,
                          workspace: { id: "workspace", name: "Workspace", slug: "workspace" },
                          objects: [],
                          lists: [],
                          scopes: [],
                          excluded: []
                        }
                      }),
                poolCredentials: () =>
                  Effect.suspend(() => {
                    decrypts++;
                    return Effect.fail(new ConnectionStore.ConnectionNotConnected({}));
                  })
              });
              const slot = yield* provider.slot;
              const release = yield* Deferred.make<void>();
              const full = yield* Deferred.make<void>();
              let count = 0;
              const holding = yield* Effect.forEach(Array.from({ length: provider.slots }), () =>
                slot(
                  Effect.gen(function* () {
                    count++;
                    if (count === provider.slots) yield* Deferred.succeed(full, undefined);
                    yield* Deferred.await(release);
                  })
                ).pipe(Effect.forkChild)
              );
              yield* Deferred.await(full);
              const viewerIdentity = {
                user: { id: "usr_admission", email: "member@example.test", name: "Member" },
                company: { id: fields.companyId, handle: "admission", name: "Admission" },
                admin: false
              };
              const publishedBinding = Binding.Binding.of({
                companyId: fields.companyId,
                patchId: "admissionpatch",
                versionId: "ver_admission",
                wireVersion: WIRE_VERSION,
                scope: "company",
                correlationId: "admission",
                identity: viewerIdentity,
                principal: { userId: "usr_admission" },
                deadline: 60_000,
                reauthorize: Effect.suspend(() =>
                  viewer
                    ? Effect.succeed(viewerIdentity)
                    : Effect.fail(new Runtime.AccessDenied({}))
                ),
                manifest: {
                  manifestVersion: 1,
                  release: CURRENT_RELEASE,
                  tier: 2,
                  tables: {},
                  files: {},
                  uses: {
                    connection: {
                      kind: provider.connection.integration as
                        "attio" | "posthog" | "github" | "notion",
                      id: fields.id,
                      handle: fields.handle,
                      revision: 1
                    }
                  }
                }
              });
              const run = provider.run({
                companyId: fields.companyId,
                connection: { id: fields.id, handle: fields.handle, revision: 1 },
                deadline: 60_000,
                recheck: Effect.suspend<void, Runtime.AccessDenied | Access.OwnerCannotUse, never>(
                  () =>
                    !viewer
                      ? Effect.fail(new Runtime.AccessDenied({}))
                      : !owner
                        ? Effect.fail(
                            new Access.OwnerCannotUse({
                              label: provider.name,
                              alias: fields.handle,
                              door: "dev"
                            })
                          )
                        : Effect.void
                )
              });
              const waiting = yield* (
                door === "dev"
                  ? run
                  : provider.published.pipe(
                      Effect.provideService(Binding.Binding, publishedBinding)
                    )
              ).pipe(
                Effect.provideService(ConnectionStore.ConnectionStore, store),
                Effect.result,
                Effect.forkChild
              );
              yield* Deferred.await(loaded);
              assert.strictEqual(decrypts, 0);
              if (changed === "paused") current = { ...current, status: "disconnected" };
              if (changed === "removed") removed = true;
              if (changed === "owner") owner = false;
              if (changed === "viewer") viewer = false;
              if (changed === "target") current = provider.changed;
              if (changed === "handle") current = { ...current, handle: "replacement" };
              yield* Deferred.succeed(release, undefined);
              yield* Effect.forEach(holding, Fiber.join);
              const result = yield* Fiber.join(waiting);
              assert.strictEqual(result._tag, "Failure", changed);
              if (result._tag !== "Failure") return;
              const failure = Runtime.toFailure(result.failure);
              assert.strictEqual(
                failure.code,
                changed === "target" ? "source_unavailable" : "access_denied",
                changed
              );
              if (changed !== "viewer")
                assert.deepInclude(failure.details, {
                  reason:
                    changed === "paused"
                      ? "connection_paused"
                      : changed === "owner"
                        ? "owner_cannot_use"
                        : changed === "target"
                          ? "connection_changed"
                          : "connection_removed"
                });
              assert.strictEqual(decrypts, 0, changed);
              assert.strictEqual(sends, beforeSends, changed);
            }
          })
      );
    }
  }
});
