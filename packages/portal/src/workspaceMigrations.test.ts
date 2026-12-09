import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { migrations as companies } from "@patchy/companies";
import { migrate } from "@patchy/sql";
import * as Testing from "@patchy/sql/testing";
import { migrations } from "./migrations.js";

it.layer(Testing.emptyLayer(companies))("personal workspace migration", (it) => {
  it.effect(
    "keeps existing accounts and workspace bytes through an older migration record and forward again",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO companies (id, handle, name) VALUES ('cmp_upgrade', 'workspace-upgrade', 'Retained company')`;
        yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role)
      VALUES ('usr_upgrade', 'clerk_upgrade', 'cmp_upgrade', 'retained@workspace.test', 'Retained person', 'member')`;
        assert.deepStrictEqual(yield* migrate({ ...companies, ...migrations }), [
          [52, "personal_workspaces"]
        ]);
        assert.deepStrictEqual(yield* sql`SELECT id, name, single_key_shortcuts FROM users`, [
          { id: "usr_upgrade", name: "Retained person", single_key_shortcuts: true }
        ]);
        yield* sql`INSERT INTO workspace_designs (company_id, user_id, revision, design)
      VALUES ('cmp_upgrade', 'usr_upgrade', 7, '{"version":99,"keep":"future saved bytes"}'::jsonb)`;
        yield* sql`INSERT INTO workspace_proposals (id, company_id, user_id, request_id, base_revision, design)
      VALUES ('wsp_retained', 'cmp_upgrade', 'usr_upgrade', 'retained-request', 7, '{"version":99,"keep":"future proposal bytes"}'::jsonb)`;
        // An older build ignores records beyond its highest migration. Its ordinary user write
        // still works, and starting the newer build again leaves both stored snapshots untouched.
        assert.deepStrictEqual(yield* migrate(companies), []);
        yield* sql`UPDATE users SET single_key_shortcuts = false WHERE id = 'usr_upgrade'`;
        assert.deepStrictEqual(yield* migrate({ ...companies, ...migrations }), []);
        assert.deepStrictEqual(yield* sql`SELECT revision, design FROM workspace_designs`, [
          { revision: "7", design: { version: 99, keep: "future saved bytes" } }
        ]);
        assert.deepStrictEqual(yield* sql`SELECT design, status FROM workspace_proposals`, [
          { design: { version: 99, keep: "future proposal bytes" }, status: "open" }
        ]);
        assert.deepStrictEqual(yield* sql`SELECT single_key_shortcuts FROM users`, [
          { single_key_shortcuts: false }
        ]);
      })
  );
});
