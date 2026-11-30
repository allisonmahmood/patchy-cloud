// @effect-diagnostics nodeBuiltinImport:off -- Runs a provider defined only here in a copy of the workspace.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { integrations } from "./integration-manifest.mjs";
import { loadWires, renderCatalogs } from "./generate-integration-catalogs.mjs";
import { tree, typecheck } from "./integrationTree.js";

// The provider exists only in this test: one manifest entry and its own files, written with the
// catalogs generated for it into a copy of the workspace. `fake-integration/run.ts` drives it there
// end to end, once the copy typechecks.
const fake = { name: "fake", symbol: "Fake", simple: true } as const;

const sources: Record<string, string> = {
  "packages/api/src/fakeSnapshot.ts": `
    import * as Schema from "effect/Schema";
    export const FakeSnapshot = Schema.Struct({ label: Schema.String, access: Schema.Literals(["read", "write"]) });
    export type FakeSnapshot = typeof FakeSnapshot.Type;
  `,
  "packages/api/src/fake.ts": `
    import * as Schema from "effect/Schema";
    import { integrationWire } from "./integrationWire.js";
    const input = Schema.Struct({ value: Schema.String });
    const guest = Schema.Struct({ connection: Schema.String, value: Schema.String });
    const output = Schema.Struct({ value: Schema.String });
    export const fakeWire = integrationWire({
      name: "fake",
      label: "Fake",
      operations: {
        read: { op: "fake.read", access: "read", liveDev: true, input, guest, output, argsLimitId: "runtime.postgres.bytes" },
        write: { op: "fake.write", access: "write", input, guest, output, argsLimitId: "runtime.postgres.bytes" }
      }
    });
  `,
  "packages/integrations/src/fake/index.ts": `export { callDefinition as fake } from "./Operations.js";`,
  "packages/integrations/src/fake/Source.ts": `
    import * as Context from "effect/Context";
    import * as Effect from "effect/Effect";
    import * as Layer from "effect/Layer";
    export const state = { sends: 0 };
    const display = { label: "Fake workspace", access: "write" as const };
    export class Source extends Context.Service<Source, {
      readonly send: (input: { readonly value: string }) => Effect.Effect<{ readonly value: string }>;
      readonly test: () => Effect.Effect<typeof display>;
      readonly inspect: () => Effect.Effect<{ readonly display: typeof display; readonly snapshot: typeof display }>;
    }>()("@patchy/integrations/fake/Source") {}
    export const layer = Layer.succeed(Source, Source.of({
      send: (input) => Effect.sync(() => { state.sends++; return { value: input.value }; }),
      test: () => Effect.succeed(display),
      inspect: () => Effect.succeed({ display, snapshot: display })
    }));
  `,
  "packages/integrations/src/fake/Registration.ts": `
    import * as Schema from "effect/Schema";
    import { FakeSnapshot as Snapshot } from "@patchy/api";
    import { stored } from "../ConnectionFields.js";
    export const Display = Schema.Struct({ label: Schema.String, access: Schema.Literals(["read", "write"]) });
    export type ConnectionError = never;
    export const target = (display: typeof Display.Type) => display.label;
    export const registration = stored({ name: "fake", Display, Snapshot, target });
  `,
  "packages/integrations/src/fake/Operations.ts": `
    import * as Effect from "effect/Effect";
    import * as Option from "effect/Option";
    import { fakeWire, type DeclarationMetadata, type FakeSnapshot } from "@patchy/api";
    import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
    import * as Call from "../Call.js";
    import * as ConnectionStore from "../ConnectionStore.js";
    import type * as DevDoor from "../DevDoor.js";
    import * as DevHandlers from "../DevHandlers.js";
    import { target } from "./Registration.js";
    import { Source } from "./Source.js";
    export { state } from "./Source.js";
    type Connection = typeof ConnectionStore.FakeConnection.Type;
    const recent = { parts: () => ["fake"], rows: () => 1 };
    const failure = (error: Runtime.RuntimeError) => error;
    export const callDefinition: Call.Integration<
      typeof fakeWire, Connection, string, null, Runtime.RuntimeError, Source, never, FakeSnapshot
    > = {
      wire: fakeWire,
      target,
      writable: (connection) => connection.display.access === "write",
      parseCredentials: () => Effect.succeed("fake"),
      hold: (_first, _deadline, admit, use) => Effect.flatMap(admit, (admitted) => use({ ...admitted, session: null })),
      operations: {
        read: Call.read({
          output: fakeWire.operations.read.output,
          run: (_held, input) => Effect.succeed({ value: input.value }),
          failure,
          recent
        }),
        write: Call.write({
          output: fakeWire.operations.write.output,
          run: (_held, input) =>
            Effect.gen(function* () {
              const source = yield* Source;
              // Only published calls carry a binding, which marks the dispatch; dev simulates.
              const binding = yield* Effect.serviceOption(Binding.Binding);
              return yield* Option.isSome(binding)
                ? WriteDispatch.once(source.send(input), { decided: () => true }).pipe(
                    Effect.provideService(Binding.Binding, binding.value)
                  )
                : source.send(input);
            }),
          simulate: (_snapshot: FakeSnapshot, input) => Effect.succeed({ value: "simulated:" + input.value }),
          failure,
          recent
        })
      }
    };
    export const devReads = Call.devReads(callDefinition);
    export const makeHandlers = Effect.gen(function* () {
      const store = yield* ConnectionStore.ConnectionStore;
      const source = yield* Source;
      return Call.handlers(
        callDefinition,
        (effect) => effect.pipe(
          Effect.provideService(ConnectionStore.ConnectionStore, store),
          Effect.provideService(Source, source)
        ),
        () => new Runtime.InvalidRequest({})
      );
    });
    export const devHandlers = (
      instance: DevDoor.Instance,
      connections: (typeof DeclarationMetadata.Type)["fake"],
      simulated: (write: DevHandlers.Simulated) => Effect.Effect<void>
    ) =>
      DevHandlers.handlers(callDefinition, {
        instance,
        connections,
        simulated,
        writable: (snapshot) => snapshot.access === "write",
        notDeclared: () => new Runtime.InvalidRequest({})
      });
  `,
  "packages/integrations/src/fake/Generate.ts": `
    import type { FakeDeclaration, FakeSnapshot } from "@patchy/api";
    export const generate = (declaration: typeof FakeDeclaration.Type, snapshot: FakeSnapshot) => ({
      client: "export const fake = " + JSON.stringify(declaration.handle) + ";\\n",
      context: "Fake context: " + snapshot.label + "\\n"
    });
  `,
  "packages/integrations/src/fake/Capability.ts": `
    import type { SdkCapability } from "../Capability.js";
    export const capability: SdkCapability = {
      id: "integrations.fake", group: "Integrations", name: "Fake",
      entrypoints: ["patchy/_generated/server.ts"], runs: "Tier 2", limits: "Test"
    };
  `,
  "packages/integrations/src/fake/Page.ts": `
    import * as Redacted from "effect/Redacted";
    import type { FakeSnapshot } from "@patchy/api";
    import type { About } from "../ConnectionPage.js";
    import type * as ConnectionStore from "../ConnectionStore.js";
    import type * as ConnectFrame from "../ConnectFrame.js";
    import type * as View from "../ConnectionsView.js";
    type Connection = Extract<ConnectionStore.Connection, { readonly integration: "fake" }>;
    export const integration = { key: "fake", label: "Fake", mark: "F" } as const;
    export const offer = { integration, line: "Test provider" };
    export const actions: View.Actions = { refresh: "Refresh fake", rotate: "Replace fake" };
    export const connect: ConnectFrame.ConnectSpec = {
      getIt: { title: "Connect fake", steps: ["Use the fake"] },
      paste: { title: "Paste the fake", fields: [] },
      once: { reads: "the fake", devReads: true, cannot: [] }
    };
    export const credentialRefusals: ReadonlyMap<string, View.Field> = new Map();
    export const credentials = () => Redacted.make("fake");
    export const logged = "Fake operation names";
    export const connectionAbout = (
      connection: Connection,
      _people: ReadonlyMap<string, string>,
      _now: number
    ): About => ({
      source: connection.display.label,
      facts: [["Provider", connection.display.label]],
      credential: { label: "Fake credential", detail: "Stored" }
    });
    export const reads = (snapshot: FakeSnapshot) => ({ heading: "Fake records", summary: snapshot.label, items: [], more: 0 });
  `,
  "packages/patchy/src/fakeCli.ts": `
    import type { ConnectionDetail } from "@patchy/api";
    export const detailLines = (
      _connection: Extract<typeof ConnectionDetail.Type, { readonly integration: "fake" }>,
      lines: string[]
    ) => [...lines, "Fake details"];
  `,
  "packages/patchy/src/fake.ts": `
    type Call = (op: string, args: Readonly<Record<string, unknown>>) => Promise<unknown>;
    export const createFakeClient = (connection: string, call: Call) => ({
      write: (value: string) => call("fake.write", { connection, value })
    });
  `,
  "packages/patchy/src/fakeDetails.ts": `
    import type { ErrorCode } from "./clientError.js";
    export type Details<C extends ErrorCode> = C extends "invalid_request"
      ? { readonly value?: "empty" }
      : never;
  `,
  "scripts/dev/src/providers/fake.ts": `export const saved = () => { throw new Error("Not used by this test"); };`,
  "packages/sdk/skills/patchy-fake/SKILL.md": "# Fake\n"
};

it.effect(
  "a provider defined only here crosses real declaration, generation, publication, calls, dev and pages",
  () =>
    Effect.gen(function* () {
      // The fake's wire table isn't in the repo, so its rows join the real tables' by hand.
      const wires = loadWires(integrations);
      const catalogs = renderCatalogs([...integrations, fake], {
        ...wires,
        rows: [
          ...wires.rows,
          { op: "fake.read", access: "read" },
          { op: "fake.write", access: "write" }
        ],
        labels: { ...wires.labels, fake: "Fake" }
      });
      const copy = yield* tree({
        files: [...catalogs, ...Object.entries(sources)],
        copy: ["scripts/fake-integration"]
      });
      expect(
        yield* typecheck(copy, [
          "packages/api",
          "packages/integrations",
          "packages/patchy",
          "scripts/fake-integration"
        ])
      ).toBe("");
      const runner: { readonly run: Effect.Effect<void, unknown> } = yield* Effect.promise(
        () =>
          import(
            /* @vite-ignore */ pathToFileURL(path.join(copy, "scripts/fake-integration/run.ts"))
              .href
          )
      );
      yield* runner.run;
    }).pipe(Effect.scoped),
  { timeout: 120_000 }
);
