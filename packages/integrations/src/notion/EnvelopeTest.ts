import {
  CURRENT_RELEASE,
  WIRE_VERSION,
  type NotionSnapshot,
  type NotionWrite,
  type RuntimeFailure,
  notionWrites
} from "@patchy/api";
import { Binding, Runtime, WriteDispatch } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Call from "../Call.js";
import * as ConnectionStore from "../ConnectionStore.js";
import type { Send } from "./Reads.js";
import * as Source from "./Source.js";
import { integration } from "./Operations.js";

export const execute = Effect.fnUntraced(function* <P extends NotionWrite>(
  name: P,
  snapshot: NotionSnapshot,
  input: (typeof notionWrites)[P]["input"]["Type"],
  source: Source.Source["Service"],
  options: {
    readonly access?: "read" | "write";
    readonly onDispatch?: (state: WriteDispatch.State) => void;
    readonly deadline?: number;
  } = {}
): Effect.fn.Return<unknown, RuntimeFailure> {
  const dispatch: WriteDispatch.State = { state: "undispatched", uncertain: false };
  const connection: typeof ConnectionStore.NotionConnection.Type = {
    id: "conn_notion",
    companyId: "com_notion",
    handle: "tasks",
    description: "Notion contract dry run",
    mode: "company",
    status: "connected",
    blockGuests: false,
    credentialRevision: 1,
    metadataRevision: 1,
    lastTestedAt: null,
    lastDiscoveredAt: null,
    createdBy: "usr_notion",
    integration: "notion",
    display: {
      workspace: snapshot.workspace,
      botId: snapshot.botId,
      access: options.access ?? snapshot.access,
      keyHint: "test"
    }
  };
  const methods: Pick<
    ConnectionStore.ConnectionStore["Service"],
    "get" | "snapshot" | "poolCredentials"
  > = {
    get: () => Effect.succeed(connection),
    snapshot: () => Effect.succeed({ integration: "notion", snapshot }),
    poolCredentials: () =>
      Effect.succeed(Source.credentials({ key: "notion-test", workspaceId: snapshot.workspace.id }))
  };
  const store = new Proxy(methods, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : () => Effect.die(`Unexpected store call ${String(key)}`)
  }) as ConnectionStore.ConnectionStore["Service"];
  const binding = Binding.Binding.of({
    companyId: connection.companyId,
    patchId: "pat_notion",
    versionId: "ver_notion",
    wireVersion: WIRE_VERSION,
    scope: "company",
    correlationId: "notion-dry-run",
    principal: null,
    identity: null,
    reauthorize: Effect.die("not a viewer recheck"),
    integrationDispatch: dispatch,
    manifest: {
      manifestVersion: 1,
      release: CURRENT_RELEASE,
      tier: 2,
      tables: {},
      files: {},
      uses: {}
    }
  });
  const deadline = options.deadline ?? (yield* Clock.currentTimeMillis) + 15_000;
  const result = yield* Call.run(
    integration,
    name,
    {
      companyId: connection.companyId,
      connection: { id: connection.id, handle: connection.handle, revision: 1 },
      deadline,
      recheck: Effect.void
    },
    input,
    { companyId: connection.companyId, patchId: binding.patchId, door: "published", deadline }
  ).pipe(
    Effect.provideService(ConnectionStore.ConnectionStore, store),
    Effect.provideService(Source.Source, source),
    Effect.provideService(Binding.Binding, binding),
    Effect.result
  );
  options.onDispatch?.(dispatch);
  if (result._tag === "Failure") {
    const error = Runtime.toFailure(result.failure);
    return yield* Effect.fail({
      ...error,
      details: { ...error.details, applied: WriteDispatch.applied(dispatch) }
    });
  }
  return result.success;
});
export const fakeSource = (send: Send): Source.Source["Service"] =>
  Source.Source.of({
    check: () => Effect.die("no token probe"),
    inspect: () => Effect.die("no discovery"),
    withSlot: () => (effect) => effect,
    send: (_key, request, options) =>
      options?.dispatch === undefined ? send(request) : options.dispatch(send(request))
  });
const prepare =
  <P extends NotionWrite>(name: P) =>
  (snapshot: NotionSnapshot, input: (typeof notionWrites)[P]["input"]["Type"]) =>
    Effect.succeed((send: Send) => execute(name, snapshot, input, fakeSource(send)));
export const planCreate = prepare("create");
export const planUpdate = prepare("update");
export const planTrash = prepare("trash");
export const planRestore = prepare("restore");
