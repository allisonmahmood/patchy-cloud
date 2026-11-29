import { assert, it } from "@effect/vitest";
import { CURRENT_RELEASE, PostgresWritten, WIRE_VERSION } from "@patchy/api";
import {
  type Access,
  hiddenFrom,
  type Relation,
  type Snapshot
} from "@patchy/api/postgres-snapshot";
import { Binding, Runtime } from "@patchy/runtime/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { inject } from "vitest";
import * as ConnectionStore from "../src/ConnectionStore.js";
import * as ConnectionStoreDev from "../src/ConnectionStoreDev.js";
import * as Execution from "../src/postgres/Execution.js";
import * as Operations from "../src/postgres/Operations.js";
import * as Page from "../src/postgres/Page.js";
import * as Source from "../src/postgres/Source.js";
import * as SourceNetwork from "../src/postgres/SourceNetwork.js";
import { asPostgres, clear, credentials, network, postgresSession } from "./supabaseHarness.js";

/**
 * Patches writing to Supabase's own Postgres image (`supabaseHarness.ts`), set up from the connect
 * page's snippets with their write grants uncommented. Each connection is discovered through the
 * real `Source`, and its writes run through the real pool (`Execution`) and write handlers over
 * verified TLS, as a published patch's calls do; only the connection store is the dev one, holding
 * the discovered snapshot at the access an admin chose. The cases run in order on one database,
 * and each step prints what the patch saw. Needs Docker: `pnpm test:supabase`.
 */

const live = inject("supabase");
const PASSWORD = "patchy-live-role-password";
const services = Layer.effect(Source.Source, Source.make).pipe(
  Layer.provideMerge(Layer.succeed(SourceNetwork.SourceNetwork, network(live)))
);

/**
 * The connect page's tables with what Supabase projects add: `orders` under row level security
 * with a serial key and an owner from `auth.uid()`, `customers` without it and an identity key,
 * and an audit trigger that records `patchy.actor`. The trigger writes as its owner, so the role
 * Patchy connects as needs no grant on the log.
 */
const SCHEMA = `CREATE TABLE public.orders (id serial PRIMARY KEY, status text NOT NULL DEFAULT 'open',
    owner uuid DEFAULT auth.uid(), total numeric);
  ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
  CREATE TABLE public.customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);
  CREATE TABLE public.audit_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor text,
    operation text NOT NULL, order_id int);
  CREATE FUNCTION public.record_order_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = '' AS $$ BEGIN
      INSERT INTO public.audit_log (actor, operation, order_id)
        VALUES (current_setting('patchy.actor', true), TG_OP, COALESCE(NEW.id, OLD.id));
      RETURN NULL;
    END $$;
  CREATE TRIGGER audited AFTER INSERT OR UPDATE OR DELETE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.record_order_change();`;

/** The connect page's snippet labelled `label`, its password replaced and write grants uncommented. */
const writing = (label: string) => {
  const found = Page.connect.getIt?.snippets?.find((each) => each.label.startsWith(label));
  if (found === undefined) return assert.fail(`The connect page has no snippet "${label}".`);
  return found.code
    .replaceAll("a-long-random-password", PASSWORD)
    .replaceAll(/^-- grant /gmu, "grant ");
};

const viewer = {
  user: { id: "usr_supabase", email: "ada@supabase-live.example", name: "Ada" },
  company: { id: "cmp_supabase", handle: "supabase-live", name: "Supabase live" },
  admin: false
};
const declaration = { kind: "postgres" as const, id: "conn-supabase", handle: "shop", revision: 1 };
const binding = Binding.Binding.of({
  companyId: viewer.company.id,
  patchId: "suplive1",
  versionId: "ver_aaaaaaaaaaaaaaaaaaaaaaaa",
  manifest: {
    manifestVersion: 1,
    release: CURRENT_RELEASE,
    tier: 2,
    tables: {},
    files: {},
    uses: { shop: declaration }
  },
  wireVersion: WIRE_VERSION,
  scope: "company",
  correlationId: "supabase-writes",
  principal: { userId: viewer.user.id },
  identity: viewer,
  reauthorize: Effect.succeed(viewer)
});
const stored = {
  companyId: viewer.company.id,
  id: declaration.id,
  integration: "postgres",
  handle: declaration.handle,
  description: "Shop on Supabase",
  mode: "company",
  status: "connected",
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: viewer.user.id
} as const;

type Op = "postgres.insert" | "postgres.update" | "postgres.delete" | "postgres.execute";
const ORDERS = { relation: { schema: "public", name: "orders" } };
const CUSTOMERS = { relation: { schema: "public", name: "customers" } };
const OWNER = "6f1c7e0a-4b8e-4c1e-9a55-2d6f3e9b7c10";

const relation = (snapshot: Snapshot, name: string): Relation =>
  snapshot.relations.find((each) => each.schema === "public" && each.name === name) ??
  assert.fail(`Discovery didn't find public.${name}.`);
const column = (of: Relation, name: string) =>
  of.columns.find((each) => each.name === name) ?? assert.fail(`No column ${of.name}.${name}.`);
/** A relation as discovery recorded it for writes: what the role may do, and what fills each column. */
const described = (of: Relation) => ({
  relation: of.name,
  privileges: of.privileges,
  policies: of.rowSecurity?.policies ?? null,
  columns: of.columns.map((each) =>
    [
      each.name,
      each.type.sql,
      each.nullable ? null : "not null",
      each.identity === undefined ? null : `identity ${each.identity}`,
      each.hasDefault === true ? "default" : null,
      each.insertable === true ? "insertable" : null,
      each.updatable === true ? "updatable" : null
    ]
      .filter((part) => part !== null)
      .join(" ")
  )
});

const say = (step: string, value: object) => console.log(JSON.stringify({ step, ...value }));
const decodeWritten = Schema.decodeUnknownEffect(PostgresWritten);
/** A write that worked, as the patch reads it. */
const wrote = <E, R>(step: string, call: Effect.Effect<unknown, E, R>) =>
  call.pipe(
    Effect.flatMap(decodeWritten),
    Effect.tap((written) => Effect.sync(() => say(step, { written })))
  );
/** A write that was refused, as the patch reads it off the wire: its code, message and details. */
const refused = <A, R>(step: string, call: Effect.Effect<A, Runtime.RuntimeError, R>) =>
  call.pipe(
    Effect.flip,
    Effect.map((error) => {
      const { code, error: message, details } = Runtime.toFailure(error);
      return { code, message, details };
    }),
    Effect.tap((refusal) => Effect.sync(() => say(step, { refusal })))
  );
/** The database's own refusal, which changed nothing, and where in the SQL it points. */
const rejected = (sqlstate: string, message: string, position?: string) =>
  ({
    code: "invalid_query",
    message: "The database rejected the query.",
    details: { sqlstate, message, ...(position === undefined ? {} : { position }), applied: false }
  }) as const;
const readOnly = {
  code: "access_denied",
  message:
    "The Postgres connection shop only reads, so nothing was changed. A company admin can allow writes at /settings/integrations.",
  details: { reason: "read_only_connection", applied: false }
} as const;
/** The key of the row a write returned. */
const idOf = (written: typeof PostgresWritten.Type) =>
  written.rows[0]?.id ?? assert.fail("The write returned no row.");

/**
 * Connects the `patchy` role at `access`, as an admin does on the connect page: discovery through
 * the real `Source`, kept at that access as the store keeps it, then the pool and the write
 * handlers a published patch calls. `lower` changes the access afterwards, as Change access does,
 * keeping the published snapshot; `dials` counts the backends the pool opened.
 */
const connect = Effect.fn("live.supabaseWrites.connect")(function* (step: string, access: Access) {
  const secret = credentials(live, "patchy", PASSWORD);
  const inspected = yield* (yield* Source.Source).inspect(secret);
  const snapshot: Snapshot = { ...inspected.snapshot, version: 2, access };
  let now = access;
  const dev = yield* ConnectionStore.ConnectionStore.pipe(
    Effect.provide(
      ConnectionStoreDev.layer([
        {
          connection: { ...stored, display: inspected.display },
          snapshots: [{ revision: 1, metadata: { integration: "postgres", snapshot } }]
        }
      ])
    )
  );
  const store = ConnectionStore.ConnectionStore.of({
    ...dev,
    // The connection as it is now, at the access an admin last chose.
    get: (companyId, id) =>
      dev
        .get(companyId, id)
        .pipe(
          Effect.map((found) =>
            found.integration === "postgres"
              ? { ...found, display: { ...found.display, access: now } }
              : found
          )
        ),
    // What the platform store would decrypt: the connection string discovery used.
    poolCredentials: () => Effect.succeed(secret)
  });
  let dials = 0;
  const harness = network(live);
  const pool = yield* Execution.make().pipe(
    Effect.provideService(ConnectionStore.ConnectionStore, store),
    Effect.provideService(
      SourceNetwork.SourceNetwork,
      SourceNetwork.SourceNetwork.of({
        ...harness,
        socket: harness.socket.pipe(Effect.tap(() => Effect.sync(() => void dials++)))
      })
    )
  );
  const handlers = yield* Operations.makeHandlers.pipe(
    Effect.provideService(Execution.Execution, pool),
    Effect.provideService(ConnectionStore.ConnectionStore, store)
  );
  const page = Page.reads(snapshot);
  say(step, {
    access,
    page: page.summary,
    rowSecurity: page.caveats?.flatMap((caveat) => caveat.lines) ?? [],
    relations: snapshot.relations.filter((each) => each.schema === "public").map(described)
  });
  return {
    snapshot,
    call: (op: Op, args: object) =>
      handlers[op]
        .run({ connection: declaration.handle, ...args })
        .pipe(Effect.provideService(Binding.Binding, binding)),
    lower: (to: Access) =>
      Effect.sync(() => {
        now = to;
      }),
    dials: () => dials
  };
});

const audit = asPostgres(
  live,
  `SELECT actor, operation, order_id AS "order" FROM public.audit_log ORDER BY id`
);
const counts = asPostgres(
  live,
  `SELECT (SELECT count(*)::int FROM public.orders) AS orders,
    (SELECT count(*)::int FROM public.audit_log) AS audit`
);

it.layer(services, { excludeTestServices: true, timeout: 120_000 })(
  "Patches writing to Supabase's Postgres, set up from the connect page",
  (it) => {
    it.effect("writes as the safer role, its write grants uncommented", () =>
      Effect.gen(function* () {
        yield* clear(live);
        yield* asPostgres(live, SCHEMA);
        yield* asPostgres(live, writing("Supabase, safer"));
        const shop = yield* connect("safer, writing", "write");
        const orders = relation(shop.snapshot, "orders");
        const customers = relation(shop.snapshot, "customers");
        const all = { insert: true, update: true, delete: true };
        assert.deepStrictEqual(orders.privileges, all);
        assert.deepStrictEqual(customers.privileges, all);
        // A serial key is a default the role may also give; an always-identity key is neither.
        assert.deepInclude(column(orders, "id"), { hasDefault: true, insertable: true });
        assert.isUndefined(column(orders, "id").identity);
        assert.deepInclude(column(orders, "status"), { nullable: false, hasDefault: true });
        assert.deepInclude(column(orders, "owner"), { nullable: true, hasDefault: true });
        assert.deepInclude(column(customers, "id"), {
          identity: "always",
          insertable: false,
          updatable: false
        });
        assert.include(
          Page.reads(shop.snapshot).summary,
          "Patches may write rows in 2 tables by primary key."
        );

        // auth.uid() reads the request's JWT, which a direct connection has none of.
        const inserted = yield* wrote(
          "insert an order",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "42.50" } })
        );
        assert.deepStrictEqual(inserted, {
          ok: true,
          affected: 1,
          rows: [{ id: 1, status: "open", owner: null, total: "42.50" }]
        });
        const updated = yield* wrote(
          "update it",
          shop.call("postgres.update", {
            ...ORDERS,
            key: { id: 1 },
            changes: { status: "shipped" }
          })
        );
        assert.deepStrictEqual(updated.rows, [
          { id: 1, status: "shipped", owner: null, total: "42.50" }
        ]);
        const deleted = yield* wrote(
          "delete it",
          shop.call("postgres.delete", { ...ORDERS, key: { id: 1 } })
        );
        assert.deepStrictEqual(deleted, { ok: true, affected: 1, rows: [] });
        const log = yield* audit;
        say("audit log", { log });
        assert.deepStrictEqual(
          log,
          ["INSERT", "UPDATE", "DELETE"].map((operation) => ({
            actor: viewer.user.email,
            operation,
            order: 1
          }))
        );

        // An identity key draws from its sequence without a grant on it; a serial key needs one.
        yield* asPostgres(live, "REVOKE USAGE ON ALL SEQUENCES IN SCHEMA public FROM patchy");
        const customer = yield* wrote(
          "insert a customer, no sequence grant",
          shop.call("postgres.insert", { ...CUSTOMERS, row: { name: "Ada" } })
        );
        assert.deepStrictEqual(customer.rows, [{ id: "1", name: "Ada" }]);
        const serial = yield* refused(
          "insert an order, no sequence grant",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "1" } })
        );
        assert.deepStrictEqual(
          serial,
          rejected("42501", "permission denied for sequence orders_id_seq")
        );
        yield* asPostgres(live, "GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO patchy");
      })
    );

    it.effect("finds no row to update and refuses an insert once orders has no policy", () =>
      Effect.gen(function* () {
        yield* asPostgres(live, "DROP POLICY patchy ON public.orders");
        const [kept] = yield* asPostgres(
          live,
          "INSERT INTO public.orders (total) VALUES (10) RETURNING id"
        );
        const shop = yield* connect("safer without the orders policy", "write");
        assert.isTrue(hiddenFrom(shop.snapshot, relation(shop.snapshot, "orders"), "select"));
        assert.include(
          Page.reads(shop.snapshot).summary,
          "1 table hides every row from this role."
        );
        // The client's update() reads this as null: no row the role may see matched.
        const missed = yield* wrote(
          "update a hidden order",
          shop.call("postgres.update", {
            ...ORDERS,
            key: { id: kept!.id },
            changes: { status: "shipped" }
          })
        );
        assert.deepStrictEqual(missed, { ok: true, affected: 0, rows: [] });
        const refusal = yield* refused(
          "insert an order, no policy",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "5" } })
        );
        assert.deepStrictEqual(
          refusal,
          rejected("42501", 'new row violates row-level security policy for table "orders"')
        );
        assert.deepStrictEqual(yield* asPostgres(live, "SELECT id, status FROM public.orders"), [
          { id: kept!.id, status: "open" }
        ]);
        yield* asPostgres(
          live,
          "CREATE POLICY patchy ON public.orders TO patchy USING (true) WITH CHECK (true)"
        );
      })
    );

    it.effect("refuses an insert that leaves a NOT NULL owner to auth.uid()", () =>
      Effect.gen(function* () {
        yield* asPostgres(
          live,
          "DELETE FROM public.orders; ALTER TABLE public.orders ALTER COLUMN owner SET NOT NULL"
        );
        const shop = yield* connect("owner not null", "write");
        // Its default leaves it out of what the insert type requires.
        assert.deepInclude(column(relation(shop.snapshot, "orders"), "owner"), {
          nullable: false,
          hasDefault: true
        });
        const refusal = yield* refused(
          "insert an order, owner left to auth.uid()",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "7" } })
        );
        assert.deepStrictEqual(
          refusal,
          rejected(
            "23502",
            'null value in column "owner" of relation "orders" violates not-null constraint'
          )
        );
        const given = yield* wrote(
          "insert an order naming its owner",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "7", owner: OWNER } })
        );
        assert.deepInclude(given.rows[0], { owner: OWNER, status: "open" });
        yield* asPostgres(
          live,
          "DELETE FROM public.orders; ALTER TABLE public.orders ALTER COLUMN owner DROP NOT NULL"
        );
      })
    );

    it.effect("writes as the open role, with no policies at all", () =>
      Effect.gen(function* () {
        yield* asPostgres(
          live,
          `DROP POLICY patchy ON public.orders;
          DROP POLICY patchy ON public.customers;
          REVOKE ALL ON ALL TABLES IN SCHEMA public FROM patchy;
          REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM patchy;
          REVOKE ALL ON SCHEMA public FROM patchy;
          DROP ROLE patchy;`
        );
        yield* asPostgres(live, writing("Supabase, open"));
        assert.deepStrictEqual(
          yield* asPostgres(
            live,
            "SELECT count(*)::int AS policies FROM pg_catalog.pg_policies WHERE schemaname = 'public'"
          ),
          [{ policies: 0 }]
        );
        const shop = yield* connect("open, writing", "write");
        assert.isTrue(shop.snapshot.bypassRowSecurity);
        assert.include(Page.reads(shop.snapshot).summary, "Row security: ignored by this role.");
        const inserted = yield* wrote(
          "insert an order",
          shop.call("postgres.insert", { ...ORDERS, row: { total: "9.99" } })
        );
        const id = idOf(inserted);
        assert.deepInclude(inserted.rows[0], { status: "open", owner: null, total: "9.99" });
        const updated = yield* wrote(
          "update it",
          shop.call("postgres.update", { ...ORDERS, key: { id }, changes: { status: "shipped" } })
        );
        assert.deepInclude(updated.rows[0], { id, status: "shipped" });
        const deleted = yield* wrote(
          "delete it",
          shop.call("postgres.delete", { ...ORDERS, key: { id } })
        );
        assert.strictEqual(deleted.affected, 1);
        const customer = yield* wrote(
          "insert a customer",
          shop.call("postgres.insert", { ...CUSTOMERS, row: { name: "Grace" } })
        );
        assert.deepInclude(customer.rows[0], { name: "Grace" });
      })
    );

    it.effect("refuses typed writes at read access before anything is sent", () =>
      Effect.gen(function* () {
        const before = yield* counts;
        const shop = yield* connect("open, read only", "read");
        const writes: ReadonlyArray<readonly [string, Op, object]> = [
          ["insert at read", "postgres.insert", { ...ORDERS, row: { total: "1" } }],
          [
            "update at read",
            "postgres.update",
            { ...ORDERS, key: { id: 1 }, changes: { status: "x" } }
          ],
          ["delete at read", "postgres.delete", { ...ORDERS, key: { id: 1 } }]
        ];
        for (const [step, op, args] of writes)
          assert.deepStrictEqual(yield* refused(step, shop.call(op, args)), readOnly);
        // Published at write, then lowered: the pool's recheck refuses it before it dials.
        const published = yield* connect("open, writing, to be lowered", "write");
        yield* published.lower("read");
        assert.deepStrictEqual(
          yield* refused(
            "insert after access was lowered to read",
            published.call("postgres.insert", { ...ORDERS, row: { total: "1" } })
          ),
          readOnly
        );
        say("backends opened", { read: shop.dials(), lowered: published.dials() });
        assert.strictEqual(shop.dials() + published.dials(), 0);
        assert.deepStrictEqual(yield* counts, before);
      })
    );

    it.effect("runs a patch's own SQL at sql access only, naming no actor", () =>
      Effect.gen(function* () {
        const statement = {
          sql: "UPDATE public.orders SET status = $1 WHERE id = $2 RETURNING id, status, current_setting('patchy.actor', true) AS actor",
          shape: {
            id: { kind: "integer" },
            status: { kind: "text" },
            actor: { kind: "text", optional: true }
          }
        };
        const typed = yield* connect("open, writing", "write");
        const id = idOf(
          yield* wrote(
            "insert an order",
            typed.call("postgres.insert", { ...ORDERS, row: { total: "12" } })
          )
        );
        assert.deepStrictEqual(
          yield* refused(
            "execute at write",
            typed.call("postgres.execute", { ...statement, params: ["packed", id] })
          ),
          {
            code: "access_denied",
            message:
              "The Postgres connection shop doesn't allow SQL writes, so nothing was changed. A company admin can allow them at /settings/integrations.",
            details: { reason: "read_only_connection", applied: false }
          } as const
        );

        // A typed write first, so the SQL runs on a backend that has carried patchy.actor.
        const sql = yield* connect("open, sql", "sql");
        yield* wrote(
          "typed update at sql",
          sql.call("postgres.update", { ...ORDERS, key: { id }, changes: { status: "picked" } })
        );
        const executed = yield* wrote(
          "execute at sql",
          sql.call("postgres.execute", { ...statement, params: ["packed", id] })
        );
        assert.strictEqual(sql.dials(), 1);
        const [last] = (yield* audit).slice(-1);
        say("last audit row", { last });
        // No viewer's email carries over, but once a session has set patchy.actor it reads as
        // empty, not null: a fresh backend would say null.
        assert.deepStrictEqual(executed, {
          ok: true,
          affected: 1,
          rows: [{ id, status: "packed", actor: "" }]
        });
        assert.deepStrictEqual(last, { actor: "", operation: "UPDATE", order: id });
        // A default may call auth.uid(), but SQL that names it needs USAGE on Supabase's auth
        // schema, which the dashboard's postgres can't grant.
        assert.deepStrictEqual(
          yield* refused(
            "execute naming auth.uid()",
            sql.call("postgres.execute", {
              sql: "UPDATE public.orders SET owner = auth.uid() WHERE id = $1",
              params: [id]
            })
          ),
          rejected("42501", "permission denied for schema auth", "34")
        );
      })
    );

    it.effect("gives up on a row another session holds after the 2 second lock timeout", () =>
      Effect.gen(function* () {
        const shop = yield* connect("open, writing", "write");
        const id = idOf(
          yield* wrote(
            "insert an order",
            shop.call("postgres.insert", { ...ORDERS, row: { total: "3" } })
          )
        );
        const held = yield* postgresSession(live);
        yield* held("BEGIN");
        yield* held("SELECT id FROM public.orders WHERE id = $1 FOR UPDATE", [id]);
        const started = yield* Clock.currentTimeMillis;
        const refusal = yield* refused(
          "update a row postgres holds",
          shop.call("postgres.update", {
            ...ORDERS,
            key: { id },
            changes: { status: "late" }
          })
        );
        const waited = (yield* Clock.currentTimeMillis) - started;
        yield* held("ROLLBACK");
        say("lock wait", { milliseconds: waited });
        assert.deepStrictEqual(
          refusal,
          rejected("55P03", "canceling statement due to lock timeout")
        );
        assert.isAtLeast(waited, 2_000);
        assert.isBelow(waited, 4_000);
        assert.deepStrictEqual(
          yield* asPostgres(live, "SELECT status FROM public.orders WHERE id = $1", [id]),
          [{ status: "open" }]
        );
      })
    );
  }
);
