import * as StoreCatalog from "../StoreCatalog.js";

import { type GithubAccount, type GithubRepository } from "@patchy/api";

import { Cryptography } from "@patchy/core";
import { Users } from "@patchy/companies";

import { ContractLimits } from "@patchy/limits";

import * as Clock from "effect/Clock";

import * as Effect from "effect/Effect";

import * as Fiber from "effect/Fiber";

import * as Option from "effect/Option";

import * as SqlClient from "effect/sql/SqlClient";

import * as ConnectionStore from "../ConnectionStore.js";

import {
  Connection,
  ConnectionChanged,
  ConnectionNotConnected,
  ConnectionRetargetUnavailable,
  Metadata,
  type ConnectInput,
  type CredentialsInput,
  type Identity
} from "../ConnectionStore.js";
import * as CredentialKeys from "../CredentialKeys.js";

import * as GithubAccess from "../github/Access.js";
import * as GithubClaims from "../github/Claims.js";
import * as GithubConnection from "../github/Connection.js";
import * as GithubFlows from "../github/Flows.js";

import * as Lifecycle from "../Lifecycle.js";
import type * as Facets from "../IntegrationFacets.js";

type StoredGithub = Extract<Lifecycle.StoredConnection, { readonly integration: "github" }>;
const encodeDisplay = StoreCatalog.encodeDisplay;
const detached = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.forkDetach(effect), Fiber.join);

export const make: Effect.Effect<
  Lifecycle.Lifecycle,
  never,
  | Lifecycle.Persistence
  | SqlClient.SqlClient
  | CredentialKeys.CredentialKeys
  | Cryptography.Cryptography
  | GithubAccess.Access
  | GithubFlows.Flows
> = Effect.gen(function* () {
  const storage = yield* Lifecycle.Persistence;
  const {
    get,
    lock,
    snapshot,
    writeSnapshot,
    insert,
    claimed,
    reportedTransaction,
    audited,
    connectionRow
  } = storage;
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* CredentialKeys.CredentialKeys;
  const cryptography = yield* Cryptography.Cryptography;
  const githubAccess = yield* GithubAccess.Access;
  const githubFlows = yield* GithubFlows.Flows;
  // ---------- GitHub: repositories on one account's installation of the App ----------

  const githubSeal = (identity: Identity, value: GithubConnection.Credentials) =>
    keys.encrypt(
      { companyId: identity.companyId, id: identity.id, integration: "github" },
      GithubConnection.credentials(value)
    );
  const githubSet = (repositories: ReadonlyArray<GithubRepository>) =>
    repositories.map(({ id, name, private: hidden, left }): GithubConnection.Repository => ({
      id,
      name,
      private: hidden,
      ...(left === true ? { left } : {})
    }));
  const githubMetadata = (
    account: GithubAccount,
    repositories: ReadonlyArray<GithubRepository>
  ): Metadata => ({ integration: "github", snapshot: { version: 1, account, repositories } });
  /**
   * A GitHub display as written: what's given, with the count of successes the row keeps plus
   * `bump`, so a write never moves it back under a mint that raced it.
   */
  const githubDisplay = (display: Omit<GithubConnection.Display, "successes">, bump: 0 | 1) =>
    sql`(${encodeDisplay({ integration: "github", display: { ...display, successes: 0 } })}::jsonb
        || jsonb_build_object('successes', COALESCE((display->>'successes')::int, 0) + ${bump}))`;
  /** A display without what Patchy paused it for: what a passing check leaves. */
  const githubCleared = (
    display: GithubConnection.Display
  ): Omit<GithubConnection.Display, "successes"> => ({
    installationId: display.installationId,
    account: display.account,
    repositories: display.repositories
  });
  /** The admin's live sign-in for this purpose and connection, or the refusal that asks again. */
  const githubSignedIn = (
    input: { readonly companyId: string; readonly userId: string },
    purpose: GithubFlows.Purpose,
    connectionId: string | null
  ) =>
    Effect.gen(function* () {
      const flow = yield* githubFlows.current(input);
      if (
        Option.isNone(flow) ||
        Option.isNone(flow.value.signedIn) ||
        flow.value.purpose !== purpose ||
        flow.value.connectionId !== connectionId
      )
        return yield* new GithubConnection.SignInRequired({});
      return { flow: flow.value, who: flow.value.signedIn.value };
    });
  /** The admin check, which locks the company first, as every change that consumes a flow does. */
  const githubAdmin = (input: { readonly companyId: string; readonly userId: string }) =>
    Users.lockAdministrator({ companyId: input.companyId, actorId: input.userId }).pipe(
      Effect.catchTags({
        RoleForbidden: (cause) =>
          Effect.fail(new ConnectionStore.ConnectionAdministrationDenied({ cause }))
      })
    );
  /**
   * A personal account's installation is exempt from the one-company claim only for its own
   * user: the person signed in to GitHub, by numeric id, is the account.
   */
  const githubExempt = (account: GithubAccount, who: { readonly id: number }) =>
    account.type === "User" && who.id === account.id;
  /**
   * A save that consumes the admin's flow, in one transaction, then the token the deleted row
   * held revoked at GitHub. Both run to their end even when the request is interrupted, so a
   * consumed flow never leaves its token live.
   */
  const githubSaved = <E>(
    input: { readonly companyId: string },
    save: Effect.Effect<
      { readonly held: GithubFlows.Held; readonly saved: Connection },
      E,
      SqlClient.SqlClient
    >,
    report?: (connection: Connection) => Effect.Effect<void>
  ) =>
    detached(
      reportedTransaction(save.pipe(Effect.provideService(SqlClient.SqlClient, sql)), (value) =>
        report === undefined ? Effect.void : report(value.saved)
      ).pipe(
        Effect.tap((value) => githubFlows.revoke(input.companyId, value.held)),
        Effect.map((value) => value.saved)
      )
    );

  /**
   * Connect: the repositories read again with the admin's GitHub sign-in, each in the one
   * installation with `admin` exactly true; the installation checked and the set discovered with
   * a mint for it; then one transaction in the lock order: the company's admin check, the flow
   * record consumed, the installation's row locked and claimed, the connection saved. Nothing is
   * saved on any refusal. The admin's token is revoked at GitHub after.
   */
  const githubConnect = Effect.fn("ConnectionStore.githubConnect")(function* (
    input: ConnectInput,
    report?: (connection: Connection) => Effect.Effect<void>
  ) {
    const request = yield* GithubConnection.parseRequest(input.credentials);
    return yield* claimed(
      input,
      Effect.gen(function* () {
        const identity = {
          ...input,
          integration: "github" as const,
          id: yield* cryptography.internalId("conn")
        };
        const { flow, who } = yield* githubSignedIn(input, "connect", null);
        const { verified, inspected } = yield* audited(
          identity,
          "github.connect",
          Effect.gen(function* () {
            const verified = yield* githubFlows.verify(who.token, request);
            const inspected = yield* githubAccess.inspect(
              verified.installationId,
              verified.repositories.map((item) => item.id),
              verified.account.login
            );
            return { verified, inspected };
          })
        );
        const { account } = inspected;
        const display: GithubConnection.Display = {
          installationId: verified.installationId,
          account,
          repositories: githubSet(inspected.repositories),
          // The check that saves it is its first success.
          successes: 1
        };
        const encrypted = yield* githubSeal(identity, {
          installationId: verified.installationId,
          repositoryIds: display.repositories.map((item) => item.id)
        });
        const now = yield* Clock.currentTimeMillis;
        return yield* githubSaved(
          input,
          Effect.gen(function* () {
            yield* githubAdmin(input);
            const held = yield* GithubClaims.consumeFlow({
              id: flow.id,
              companyId: input.companyId,
              userId: input.userId
            });
            yield* GithubClaims.lock(verified.installationId);
            yield* GithubClaims.claim({
              installationId: verified.installationId,
              companyId: input.companyId,
              account: account.login,
              exempt: githubExempt(account, who)
            });
            const saved = yield* insert(
              identity,
              input,
              { integration: "github", display },
              encrypted,
              githubMetadata(account, inspected.repositories),
              now
            );
            return { held, saved };
          }),
          report
        );
      })
    );
  });

  /** Test: the check. Passing clears what Patchy paused it for; Resume connects it again. */
  const githubTest = Effect.fn("ConnectionStore.githubTest")(function* (input: Identity) {
    const loaded = yield* audited(
      { ...input, integration: "github" },
      "github.test",
      githubAccess.check(input, "test", input.userId)
    );
    const now = yield* Clock.currentTimeMillis;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // The display written is what the check loaded: a Refresh that renamed a repository
        // meanwhile is kept, and this Test refused as changed.
        yield* lock(input, loaded);
        yield* sql`UPDATE connections SET last_tested_at = to_timestamp(${now / 1_000}),
            display = ${githubDisplay(githubCleared(loaded.display), 1)}
            WHERE id = ${input.id} AND company_id = ${input.companyId}
              AND credential_revision = ${loaded.credentialRevision}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /**
   * Refresh: the check, and each repository read again by id, its name now and whether it left
   * or came back, as a new snapshot. A set whose left ones changed takes a new credential
   * revision too, so no token for the old set is used again.
   */
  const githubRefresh = Effect.fn("ConnectionStore.githubRefresh")(function* (input: Identity) {
    const { loaded, repositories } = yield* audited(
      { ...input, integration: "github" },
      "github.discover",
      githubAccess.discover(input, input.userId)
    );
    const now = yield* Clock.currentTimeMillis;
    const left = (items: ReadonlyArray<{ readonly id: number; readonly left?: true }>) =>
      items
        .filter((item) => item.left === true)
        .map((item) => item.id)
        .sort((a, b) => a - b)
        .join(",");
    const moved = left(loaded.display.repositories) !== left(repositories);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lock(input, loaded);
        const revision = loaded.metadataRevision + 1;
        yield* writeSnapshot(
          input,
          revision,
          githubMetadata(loaded.display.account, repositories),
          now
        );
        yield* sql`UPDATE connections SET metadata_revision = ${revision},
            display = ${githubDisplay({ ...githubCleared(loaded.display), repositories: githubSet(repositories) }, 1)},
            last_tested_at = to_timestamp(${now / 1_000}),
            last_discovered_at = to_timestamp(${now / 1_000})
            ${moved ? sql`, credential_revision = credential_revision + 1` : sql``}
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      })
    );
  });

  /**
   * Resume: the check, then the installation's row locked and the company's claim confirmed,
   * then the connection connected again with what Patchy paused it for cleared.
   */
  const githubResume = Effect.fn("ConnectionStore.githubResume")(function* (input: Identity) {
    const loaded = yield* audited(
      { ...input, integration: "github" },
      "github.reconnect",
      githubAccess.check(input, "reconnect", input.userId)
    );
    const now = yield* Clock.currentTimeMillis;
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* GithubClaims.lock(loaded.display.installationId);
          // Resume has no GitHub sign-in to match a personal account's user against, and needs
          // none: a paused connection keeps its company's claim, made when a sign-in proved it, so
          // this confirms a claim the company already holds and grants nothing new.
          yield* GithubClaims.claim({
            installationId: loaded.display.installationId,
            companyId: input.companyId,
            account: loaded.display.account.login,
            exempt: loaded.display.account.type === "User"
          });
          yield* lock(input, loaded);
          yield* sql`UPDATE connections SET status = 'connected',
              credential_revision = credential_revision + 1,
              display = ${githubDisplay(githubCleared(loaded.display), 1)},
              last_tested_at = to_timestamp(${now / 1_000})
              WHERE id = ${input.id} AND company_id = ${input.companyId}`;
          return yield* get(input.companyId, input.id);
        })
      )
      .pipe(Effect.provideService(SqlClient.SqlClient, sql));
  });

  /** The connection's current snapshot's repositories, by id, for a change that keeps some. */
  const githubKnown = (input: Identity, revision: number) =>
    Effect.map(snapshot(input.companyId, input.id, revision), (metadata) =>
      metadata.integration === "github"
        ? new Map(metadata.snapshot.repositories.map((item) => [item.id, item] as const))
        : new Map<number, GithubRepository>()
    );

  /**
   * Add and Remove. Removing needs no GitHub sign-in. Adding reads the new repositories with
   * the admin's sign-in, under the same rule as connecting, checks the installation and mints for
   * the whole set before one transaction in the lock order saves it.
   */
  const githubRepositories = Effect.fn("ConnectionStore.githubRepositories")(function* (
    input: CredentialsInput,
    current: StoredGithub,
    change: Extract<GithubConnection.Change, { readonly action: "repositories" }>
  ) {
    const max = yield* ContractLimits.get("github.connection.repositories");
    const { display } = current;
    const keep = display.repositories.filter((item) => change.keep.includes(item.id));
    const known = new Set(display.repositories.map((item) => item.id));
    const added = change.add.filter((item) => !known.has(item.id));
    if (keep.length + added.length === 0) return yield* new GithubConnection.LastRepository({});
    if (keep.length + added.length > max)
      return yield* new GithubConnection.TooManyRepositories({ max });
    const before = yield* githubKnown(input, current.metadataRevision);
    const now = yield* Clock.currentTimeMillis;
    const save = (repositories: ReadonlyArray<GithubRepository>, account: GithubAccount) =>
      Effect.gen(function* () {
        yield* lock(input, current);
        const revision = current.metadataRevision + 1;
        const encrypted = yield* githubSeal(input, {
          installationId: display.installationId,
          repositoryIds: repositories.map((item) => item.id)
        });
        yield* writeSnapshot(input, revision, githubMetadata(account, repositories), now);
        yield* sql`UPDATE connections SET metadata_revision = ${revision},
            display = ${githubDisplay({ ...display, account, repositories: githubSet(repositories) }, 0)},
            credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId},
            credential_revision = credential_revision + 1,
            last_discovered_at = to_timestamp(${now / 1_000})
            WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        return yield* get(input.companyId, input.id);
      });
    const kept = keep.map(
      (item): GithubRepository =>
        before.get(item.id) ?? {
          id: item.id,
          name: item.name,
          defaultBranch: "",
          private: item.private,
          archived: false,
          disabled: false,
          ...(item.left === true ? { left: true as const } : {})
        }
    );
    if (added.length === 0) {
      if (keep.length === display.repositories.length) return yield* get(input.companyId, input.id);
      return yield* sql.withTransaction(save(kept, display.account));
    }
    const { flow, who } = yield* githubSignedIn(input, "add", input.id);
    const { inspected } = yield* audited(
      { ...input, integration: "github" },
      "github.add",
      Effect.gen(function* () {
        const verified = yield* githubFlows.verify(who.token, { repositories: added });
        if (verified.installationId !== display.installationId)
          return yield* new GithubConnection.OneAccount({});
        const reachable = kept.filter((item) => item.left !== true).map((item) => item.id);
        const inspected = yield* githubAccess.inspect(
          display.installationId,
          [...reachable, ...verified.repositories.map((item) => item.id)],
          display.account.login
        );
        return { inspected };
      })
    );
    const fresh = new Map(inspected.repositories.map((item) => [item.id, item] as const));
    const repositories = [
      ...kept.map((item) => fresh.get(item.id) ?? item),
      ...added.flatMap((item) => fresh.get(item.id) ?? [])
    ];
    return yield* githubSaved(
      input,
      Effect.gen(function* () {
        yield* githubAdmin(input);
        const held = yield* GithubClaims.consumeFlow({
          id: flow.id,
          companyId: input.companyId,
          userId: input.userId
        });
        yield* GithubClaims.lock(display.installationId);
        yield* GithubClaims.claim({
          installationId: display.installationId,
          companyId: input.companyId,
          account: inspected.account.login,
          exempt: githubExempt(inspected.account, who)
        });
        return { held, saved: yield* save(repositories, inspected.account) };
      })
    );
  });

  /**
   * Reconnect, after the App was reinstalled, which is a new installation: the admin's sign-in
   * must see the App on the connection's own account, GitHub must show them administering every
   * repository in the set there, and the check and a mint must pass. Then one transaction locks
   * both installations' rows in ascending order, claims the new one, moves the connection to it
   * and drops the company's claim on the old one if nothing else of its uses it.
   */
  const githubReconnect = Effect.fn("ConnectionStore.githubReconnect")(function* (
    input: CredentialsInput,
    current: StoredGithub
  ) {
    const { display } = current;
    const { flow, who } = yield* githubSignedIn(input, "reconnect", input.id);
    const { installationId, inspected } = yield* audited(
      { ...input, integration: "github" },
      "github.reconnect",
      Effect.gen(function* () {
        const found = yield* githubFlows.installationOn(who.token, display.account.id);
        if (Option.isNone(found))
          return yield* new GithubConnection.OtherAccount({ account: display.account.login });
        const ids = display.repositories.map((item) => item.id);
        yield* githubFlows.verify(who.token, {
          repositories: ids.map((id) => ({ installationId: found.value, id }))
        });
        const inspected = yield* githubAccess.inspect(found.value, ids, display.account.login);
        if (inspected.account.id !== display.account.id)
          return yield* new GithubConnection.OtherAccount({ account: display.account.login });
        return { installationId: found.value, inspected };
      })
    );
    const now = yield* Clock.currentTimeMillis;
    const saved = yield* githubSaved(
      input,
      Effect.gen(function* () {
        yield* githubAdmin(input);
        const held = yield* GithubClaims.consumeFlow({
          id: flow.id,
          companyId: input.companyId,
          userId: input.userId
        });
        for (const id of [...new Set([display.installationId, installationId])].sort(
          (a, b) => a - b
        ))
          yield* GithubClaims.lock(id);
        yield* GithubClaims.claim({
          installationId,
          companyId: input.companyId,
          account: inspected.account.login,
          exempt: githubExempt(inspected.account, who)
        });
        yield* lock(input, current);
        const revision = current.metadataRevision + 1;
        const encrypted = yield* githubSeal(input, {
          installationId,
          repositoryIds: inspected.repositories.map((item) => item.id)
        });
        yield* writeSnapshot(
          input,
          revision,
          githubMetadata(inspected.account, inspected.repositories),
          now
        );
        yield* sql`UPDATE connections SET status = 'connected', metadata_revision = ${revision},
              display = ${githubDisplay(
                {
                  installationId,
                  account: inspected.account,
                  repositories: githubSet(inspected.repositories)
                },
                1
              )},
              credentials = ${encrypted.credentials}, key_id = ${encrypted.keyId},
              credential_revision = credential_revision + 1,
              last_tested_at = to_timestamp(${now / 1_000}),
              last_discovered_at = to_timestamp(${now / 1_000})
              WHERE id = ${input.id} AND company_id = ${input.companyId}`;
        if (installationId !== display.installationId)
          yield* GithubClaims.release({
            installationId: display.installationId,
            companyId: input.companyId,
            except: input.id
          });
        return { held, saved: yield* get(input.companyId, input.id) };
      })
    );
    yield* githubAccess.forget(input.id);
    return saved;
  });

  /** Add, Remove or Reconnect, as the connection's dialogs submit them. */
  const githubChange = Effect.fn("ConnectionStore.githubChange")(function* (
    input: CredentialsInput,
    current: StoredGithub
  ) {
    const change = yield* GithubConnection.parseChange(input.credentials);
    return change.action === "reconnect"
      ? yield* githubReconnect(input, current)
      : yield* githubRepositories(input, current, change);
  });

  return {
    connect: githubConnect,
    deleting: Effect.fnUntraced(function* (input: Identity) {
      const peek = yield* connectionRow({ ...input, locked: false });
      const installationId =
        Option.isSome(peek) && peek.value.integration === "github"
          ? peek.value.display.installationId
          : undefined;
      if (installationId !== undefined)
        yield* GithubClaims.lock(installationId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql)
        );
      return {
        check: (connection: Connection) =>
          connection.integration === "github" &&
          connection.display.installationId !== installationId
            ? Effect.fail(new ConnectionChanged({}))
            : Effect.void,
        deleted: (connection: Connection) =>
          connection.integration !== "github"
            ? Effect.void
            : GithubClaims.release({
                installationId: connection.display.installationId,
                companyId: input.companyId,
                except: input.id
              }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      };
    }),
    deleted: (input) => githubAccess.forget(input.id),
    rotate: (input, current) =>
      Lifecycle.forConnection("github", current, (c) => githubChange(input, c)),
    test: (input, current) => Lifecycle.forConnection("github", current, () => githubTest(input)),
    discover: (input, current, credentials) =>
      Lifecycle.forConnection("github", current, (c) =>
        Effect.gen(function* () {
          if (credentials !== undefined) return yield* new ConnectionRetargetUnavailable({});
          if (c.status !== "connected") return yield* new ConnectionNotConnected({});
          return yield* githubRefresh(input);
        })
      ),
    reconnect: (input, current) =>
      Lifecycle.forConnection("github", current, () => githubResume(input))
  };
});

export type Facet = Facets.Satisfies<Facets.Lifecycle, typeof import("./Lifecycle.js")>;
