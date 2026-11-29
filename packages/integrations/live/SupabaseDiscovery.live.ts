import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { inject } from "vitest";
import { hiddenFrom, type Snapshot } from "@patchy/api/postgres-snapshot";
import * as Page from "../src/postgres/Page.js";
import * as Source from "../src/postgres/Source.js";
import * as SourceClient from "../src/postgres/SourceClient.js";
import * as SourceNetwork from "../src/postgres/SourceNetwork.js";
import { asPostgres, clear, credentials, network } from "./supabaseHarness.js";

/**
 * Supabase's own Postgres image (`supabaseHarness.ts`), set up as the connect page tells an admin
 * to, then connected and discovered through Patchy's real `Source` over verified TLS. The tables
 * are the page's own, `orders` with row level security on and a serial id, `customers` with it
 * off and an identity id, and each setup is the page's snippet as written. Discovery reads the
 * catalog only, so each case also counts rows as the role, the way a patch would see them.
 * Needs Docker: `pnpm test:supabase`.
 */

const live = inject("supabase");
const PASSWORD = "patchy-live-role-password";
const services = Layer.effect(Source.Source, Source.make).pipe(
  Layer.provideMerge(Layer.succeed(SourceNetwork.SourceNetwork, network(live)))
);

/** The connect page's snippet labelled `label`, with its placeholder password replaced. */
const snippet = (label: string) => {
  const found = Page.connect.getIt?.snippets?.find((each) => each.label.startsWith(label));
  if (found === undefined) return assert.fail(`The connect page has no snippet "${label}".`);
  return found.code.replaceAll("a-long-random-password", PASSWORD);
};

/** What discovery found, as the connections page and a reader say it. */
const seen = (snapshot: typeof Snapshot.Type) => ({
  page: Page.reads(snapshot).summary,
  rowSecurity: Page.reads(snapshot).caveats?.flatMap((caveat) => caveat.lines) ?? [],
  relations: snapshot.relations.map((relation) => ({
    relation: `${relation.schema}.${relation.name}`,
    kind: relation.kind,
    columns: relation.columns.map(
      (column) => `${column.name} ${column.type.sql}${column.nullable ? "" : " not null"}`
    ),
    primaryKey: relation.primaryKey?.columns ?? null
  })),
  exclusions: snapshot.exclusions
});

const Count = Schema.Array(Schema.Struct({ rows: Schema.Int }));
const decodeCount = Schema.decodeUnknownEffect(Count);
/** Rows `role` reads from each table, over the same client discovery uses. */
const rowsAs = (role: string) =>
  Effect.gen(function* () {
    const settings = yield* Source.parseCredentials(credentials(live, role, PASSWORD));
    const client = yield* SourceClient.make(settings);
    const count = (table: string) =>
      client.query(`SELECT count(*)::int AS rows FROM ${table}`).pipe(
        Effect.flatMap(decodeCount),
        Effect.map((rows) => rows[0]!.rows)
      );
    return { orders: yield* count("public.orders"), customers: yield* count("public.customers") };
  }).pipe(Effect.scoped);

/** Discovery as `role`, and what it reads, printed as this tier's evidence. */
const connectAs = (step: string, role: string) =>
  Effect.gen(function* () {
    const source = yield* Source.Source;
    const { display, snapshot } = yield* source.inspect(credentials(live, role, PASSWORD));
    const rows = yield* rowsAs(role);
    console.log(JSON.stringify({ step, display, ...seen(snapshot), rows }, null, 2));
    return { snapshot, rows };
  });

const publicTables = (snapshot: typeof Snapshot.Type) =>
  snapshot.relations
    .filter((relation) => relation.schema === "public")
    .map((relation) => relation.name);
/** Whether discovery says row security hides every row of `public.orders` from the role. */
const ordersHidden = (snapshot: typeof Snapshot.Type) => {
  const orders = snapshot.relations.find(
    (relation) => relation.schema === "public" && relation.name === "orders"
  );
  if (orders === undefined) return assert.fail("Discovery didn't find public.orders.");
  return hiddenFrom(snapshot, orders, "select");
};

it.layer(services, { excludeTestServices: true, timeout: 120_000 })(
  "Supabase's Postgres, set up from the connect page",
  (it) => {
    it.effect("connects the safer role, the same role without a policy, then the open role", () =>
      Effect.gen(function* () {
        yield* clear(live);
        yield* asPostgres(
          live,
          `CREATE TABLE public.orders (id serial PRIMARY KEY, item text NOT NULL, total numeric(10, 2));
          ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
          CREATE TABLE public.customers (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL);
          INSERT INTO public.orders (item, total) VALUES ('Desk', 420.00), ('Lamp', 35.50);
          INSERT INTO public.customers (name) VALUES ('Ada'), ('Grace');`
        );

        // The run's CA is trusted through the network's seam alone: without it, TLS is refused.
        const trusted = network(live);
        const untrusted = SourceNetwork.SourceNetwork.of({
          resolve: trusted.resolve,
          socket: trusted.socket
        });
        const refused = yield* Source.make.pipe(
          Effect.provideService(SourceNetwork.SourceNetwork, untrusted),
          Effect.flatMap((plain) => plain.test(credentials(live, "postgres", live.password))),
          Effect.flip
        );
        assert.strictEqual(refused.code, "tls_required");

        // The dashboard's own role is the one an admin has, and Patchy refuses it.
        const source = yield* Source.Source;
        const own = yield* source
          .test(credentials(live, "postgres", live.password))
          .pipe(Effect.flip);
        console.log(JSON.stringify({ step: "postgres", code: own.code, message: own.message }));
        assert.strictEqual(own.code, "createdb_refused");

        yield* asPostgres(live, snippet("Supabase, safer"));
        const safer = yield* connectAs("safer", "patchy");
        assert.deepStrictEqual(publicTables(safer.snapshot), ["customers", "orders"]);
        assert.deepStrictEqual(safer.rows, { orders: 2, customers: 2 });
        assert.isFalse(ordersHidden(safer.snapshot));
        assert.deepStrictEqual(Page.reads(safer.snapshot).caveats, [
          { title: "Row security", lines: ["orders: rows filtered by its policies"] }
        ]);

        // Without its policy, row level security hides every row, and discovery says so.
        yield* asPostgres(live, "DROP POLICY patchy ON public.orders");
        const hidden = yield* connectAs("safer without the orders policy", "patchy");
        assert.isTrue(ordersHidden(hidden.snapshot));
        const page = Page.reads(hidden.snapshot);
        assert.include(page.summary, "1 table hides every row from this role.");
        assert.deepStrictEqual(page.caveats, [
          {
            title: "Row security",
            lines: ["orders: every row hidden; no policy lets this role read"]
          }
        ]);
        assert.deepStrictEqual(hidden.rows, { orders: 0, customers: 2 });

        yield* asPostgres(
          live,
          `DROP POLICY patchy ON public.customers;
          REVOKE ALL ON ALL TABLES IN SCHEMA public FROM patchy;
          REVOKE ALL ON SCHEMA public FROM patchy;
          DROP ROLE patchy;`
        );
        yield* asPostgres(live, snippet("Supabase, open"));
        const open = yield* connectAs("open", "patchy");
        assert.includeMembers(publicTables(open.snapshot), ["customers", "orders"]);
        assert.isTrue(open.snapshot.bypassRowSecurity);
        assert.isFalse(ordersHidden(open.snapshot));
        assert.deepStrictEqual(open.rows, { orders: 2, customers: 2 });
      })
    );
  }
);
