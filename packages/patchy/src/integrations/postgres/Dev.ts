import {
  ConnectionStore,
  ConnectionStoreDev,
  PostgresDev,
  PostgresExecution
} from "@patchy/integrations/dev";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import type { FixtureOptions } from "../../integrationDev.js";
import { checkedPath } from "../../devPaths.js";
import { FixtureMissing } from "../../devFixture.js";
import { postgresWire, type DeclarationMetadata } from "@patchy/api";
import {
  readHandlers,
  PostgresOperations,
  type DevDoor,
  type PidgeonDev
} from "@patchy/integrations/dev";
import * as Effect from "effect/Effect";
export const handlers = Effect.fn("PostgresDev.handlers")(function* (
  _instance: DevDoor.Instance,
  _connections: (typeof DeclarationMetadata.Type)["postgres"],
  _simulated: (write: PidgeonDev.Simulated) => Effect.Effect<void>
) {
  void _simulated;
  void _connections;
  void _instance;
  return yield* readHandlers(postgresWire, { fixture: yield* PostgresOperations.makeHandlers });
});

export const fixturePaths = (handle: string): readonly string[] => [
  `fixtures/postgres-${handle}.sql`
];
export const prepare = Effect.fn("PostgresDev.prepare")(function* (
  connections: (typeof DeclarationMetadata.Type)["postgres"],
  options: FixtureOptions
) {
  const fs = yield* FileSystem.FileSystem;
  // Check every declared path before opening a database, including declarations sharing a connection.
  for (const { declaration } of Object.values(connections)) {
    const relative = `fixtures/postgres-${declaration.handle}.sql`;
    const fixturePath = yield* checkedPath(options.root, relative);
    if (!(yield* fs.exists(fixturePath))) return yield* new FixtureMissing({ path: relative });
    yield* checkedPath(options.stateDir, `postgres-${declaration.id}`);
    yield* checkedPath(options.stateDir, `postgres-${declaration.id}.json`);
  }
  const locals = new Map<string, ConnectionStoreDev.DevConnection>();
  const workerInputs = new Map<string, (typeof DeclarationMetadata.Type)["postgres"][string]>();
  for (const { declaration, snapshot } of Object.values(connections)) {
    if (locals.has(declaration.id)) continue;
    locals.set(declaration.id, {
      connection: {
        id: declaration.id,
        companyId: options.companyId,
        integration: "postgres",
        handle: declaration.handle,
        description: "Local fixture",
        mode: "company",
        status: "connected",
        blockGuests: false,
        display: { host: "local", port: 5432, database: declaration.handle, role: "fixture" },
        credentialRevision: 1,
        metadataRevision: declaration.revision,
        lastTestedAt: null,
        lastDiscoveredAt: null,
        createdBy: options.userId
      } satisfies ConnectionStore.Connection,
      snapshots: [
        { revision: declaration.revision, metadata: { integration: "postgres", snapshot } }
      ]
    });
    workerInputs.set(declaration.id, { declaration, snapshot });
  }
  const postgres = Layer.effect(
    PostgresExecution.Execution,
    Effect.gen(function* () {
      const workers = yield* LayerMap.make((id: string) => {
        const { declaration, snapshot } = workerInputs.get(id)!;
        return PostgresDev.dev(snapshot, {
          connectionId: declaration.id,
          handle: declaration.handle,
          root: options.root,
          stateDir: options.stateDir
        });
      });
      const executions = new Map<string, PostgresExecution.Execution["Service"]>();
      for (const id of workerInputs.keys()) {
        const context = yield* workers.contextEffect(id);
        executions.set(id, Context.get(context, PostgresExecution.Execution));
      }
      return PostgresExecution.Execution.of({
        hold: (first, deadline, admit, use) => {
          const execution = executions.get(first.id);
          return execution === undefined
            ? Effect.fail(new PostgresExecution.AccessDenied({}))
            : execution.hold(first, deadline, admit, use);
        }
      });
    })
  );

  return { connections: [...locals.values()], layer: postgres };
});
