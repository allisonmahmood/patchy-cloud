/** The Brain's tests' database, and companies with people on teams. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { NodeCryptography } from "@patchy/core";
import { Limits, OperatingLimits } from "@patchy/limits";
import * as Testing from "@patchy/sql/testing";
import * as Brain from "../Brain.js";

/** The Brain over a migrated database. */
export const database = Brain.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Limits.layer, OperatingLimits.layer)),
  Layer.provideMerge(Testing.layer()),
  Layer.provideMerge(Layer.mergeAll(NodeCryptography.layer, NodeCrypto.layer))
);

/** A company whose people are on the teams they name; `left` is deactivated and still recorded on theirs. */
export const company = Effect.fn("company")(function* (
  handle: string,
  people: Readonly<Record<string, ReadonlyArray<string>>>,
  left: ReadonlyArray<string> = []
) {
  const sql = yield* SqlClient.SqlClient;
  const companyId = `cmp_${handle}`;
  yield* sql`INSERT INTO companies (id, handle, name) VALUES (${companyId}, ${handle}, ${handle})`;
  for (const team of new Set(Object.values(people).flat()))
    yield* sql`INSERT INTO company_teams (id, company_id, name)
      VALUES (${`team_${handle}_${team}`}, ${companyId}, ${team})`;
  for (const [key, teams] of Object.entries(people)) {
    const userId = `usr_${handle}_${key}`;
    yield* sql`INSERT INTO users (id, clerk_user_id, company_id, email, name, role, deactivated_at)
      VALUES (${userId}, ${`clerk_${userId}`}, ${companyId}, ${`${key}@${handle}.example`}, ${key},
        'member', ${left.includes(key) ? new Date(0) : null})`;
    for (const team of teams)
      yield* sql`INSERT INTO company_team_members (company_id, team_id, user_id)
        VALUES (${companyId}, ${`team_${handle}_${team}`}, ${userId})`;
  }
  return (key: string): Brain.Person => ({ userId: `usr_${handle}_${key}`, companyId });
});
