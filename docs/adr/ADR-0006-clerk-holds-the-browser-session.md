# ADR-0006 — Clerk holds the browser session on Patchy Cloud; a self-hosted instance holds its own

- **Status**: Accepted
- **Date**: 2026-09-03; rewritten 2026-12-06 for self-hosted instances
- **Contexts**: Auth (`packages/auth`, the session), Serving (`packages/serving`, the login door and the served page's shell).
- **Source**: [The login door on a tier 0 page](https://github.com/allisonmahmood/patchy-cloud/issues/120) questions 1, 8 and 9, on the evidence of [the login door end to end](https://github.com/allisonmahmood/patchy-cloud/issues/119); for self-hosted instances, [one company's Patchy from a Docker image](https://github.com/allisonmahmood/patchy-cloud/issues/1736) and [its sign-in](https://github.com/allisonmahmood/patchy-cloud/issues/1739).

## Context

`docs/product.md` decided that on Patchy Cloud Clerk holds who a person is and
their browser session, and that Patchy holds the company, access and the machine
token. Clerk's session token lives 60 seconds. In an ordinary Clerk app the
frontend SDK refreshes it every 50 seconds in the browser and the server only
verifies the signature; the handshake (a redirect chain through Clerk's Frontend
API) signs a browser back in when it returns cold.

A tier 0 patch runs no script. The door prototype held Patchy's shell around the
patch to the same rule, so the _server_ refreshed the token instead: a Clerk
round trip per reader roughly once a minute, a workaround for how
`@clerk/backend` names its refreshed cookie on a script-free page, and reading a
patch after a minute idle depending on `api.clerk.com`. That cost made a Patchy
session cookie, minted once at the door, look attractive: no refresh machinery,
revocation owned outright, at the price of a second session concept and a
`sessions` table.

A self-hosted instance is one company's own Patchy, run from an image on a home
server, a private network or a company's own hardware. It has no Clerk: no account
with an outside service, no Frontend API to reach, nothing that depends on the
public internet to sign someone in.

## Decision

**Who holds the browser session is the entrypoint's.** Every page, door and
runtime call reads it through one `Session` service, so nothing past that seam
knows which it is. Patchy issues one credential of its own everywhere, the machine
token.

**On Patchy Cloud, Clerk holds the browser session.** There is no Patchy session
cookie and no session row.

Whatever a patch runs, it runs inside its sandboxed frame; the shell around it
is Patchy's own document. A doored patch's shell loads
Clerk's headless frontend script from the instance's Frontend API host and
Patchy's same-origin external initializer. The same pair keeps first-party
pages fresh, and a public patch's page for its own signed-in members. The server calls `authenticateRequest` and verifies the session
locally against Clerk's public key, using the handshake for a browser that
returns cold. `CLERK_JWT_KEY` supplies that public key without a JWKS fetch;
without it, the SDK retrieves Clerk's signing keys. A failed returning handshake
shows a sign-in failure rather than starting a loop. A public patch's address
follows only a handshake for a session the browser already holds, as its session
token or signed-in client shows, so its own members come back recognised. It
never follows Clerk's own work on the browser, such as setting up or syncing a
development browser, which a link alone can ask of anyone; its content URL never
starts one, and a failed or foreign sign-in ends on the public page. A top-level notice reads the session but never redirects: it never
starts a handshake, and it takes a verified return as it is, setting its cookies
without the cleanup hop. A person stopped on one always sees it, and it loads the
pair and their switcher only when the session verifies as an active member's.

**A self-hosted instance holds its own.** People sign in with email and password on
Patchy's own `/sign-in` page. better-auth is the library behind it, used as one: its
routes are never mounted, Patchy's pages call its API, and it reads and writes its
tables (`auth_users`, `auth_sessions`, `auth_accounts`, `auth_verifications`)
through Patchy's own SQL client. A session is a row, and the browser holds an
`HttpOnly`, `SameSite=Lax` cookie for it, signed with the instance's kept session
secret and `Secure` when the public address is HTTPS. Accounts are made inside
Patchy's own transaction, beside the company rows they belong to, under the same
email and password rules sign-in holds, so every account made can sign in. The
first is made at first-run setup, with the instance's one company and as its first
admin; the rest come from invite links. A
person's user row holds their account's id where Patchy Cloud's holds Clerk's, in
the same column. Patchy Cloud's entrypoint never loads better-auth, and the
self-hosted one never loads Clerk's SDK.

## Consequences

**Content-security policies.** Every shell loads Patchy's broker. On Patchy Cloud a
doored page's shell also allows the external initializer from its own origin and
Clerk script/connect sources from the Frontend API host. A self-hosted instance's
shells and pages load no session script and name no outside host. Their only inline script is
the switcher relay, admitted by its hash, as on every first-party page
([ADR-0010](./ADR-0010-sandboxed-frame-and-broker.md#the-switcher-relay)).
Patch content runs script only inside the opaque-origin sandbox.
[ADR-0010](./ADR-0010-sandboxed-frame-and-broker.md) owns that boundary. A public
shell runs only Patchy's own shell script, never analytics; company shells also
maintain the session on Patchy Cloud, as does a public one for the patch's own members. Tier 0, whose pages ran no script in an empty sandbox and
whose public shell loaded none, became tier 1 in #986.

**Revocation reach is asymmetric on Patchy Cloud, and honest.** Anything Patchy decides — a user
deactivated, sharing changed, a patch gone — is checked on the next origin load
and each runtime call. A still-fresh public response can outlive a sharing change
for its one-minute cache window. Anything Clerk decides — a session revoked in
the dashboard, a sign-out elsewhere — reaches verification within 65 seconds
plus the next load or runtime call. On a self-hosted instance every session is
Patchy's: signing out deletes that session's row, deactivation deletes all of the
person's in the same transaction that revokes their machine tokens, and the next
request or runtime call finds none, so reactivation revives none. Changing a
password deletes the person's other sessions in the transaction that sets it,
keeping the one it was changed from, under the person's row lock, and changes
nothing once they are deactivated or that session has ended; setting one from a
reset link deletes them all and disconnects the person’s computers and agents
in the transaction that uses the link. A sign-in checks
the session it makes under the person's row lock, which deactivation holds from
before its delete until it commits, and deletes it if they are deactivated: a
deactivated person keeps no session, whichever commits first, and their right
password answers that their account is deactivated. It also checks, under the
password's row lock, which a change and a reset hold from before they replace the
password until they commit, that the password it was checked against is still the
account's, and deletes the session and refuses the sign-in if not.

**Reading a doored patch on Patchy Cloud needs Clerk once a minute, in the browser, not on the
server.** The server verifies with a public key; the browser's refresh goes to
the Frontend API. A self-hosted instance's session needs nothing outside it: it ends a
week after it was last renewed, and using it renews it at most once a day. A doored response is per-viewer and may carry `Set-Cookie`,
so it is `private, no-store`. Only the current version of a public patch is public;
older versions stay behind the company door. Its own members' copy carries their
switcher and the session's scripts, so it is private too. Everyone else's uses
`public, max-age=60` with `Vary: Cookie` at both its latest and version URLs,
unless it sets a cookie, so a scope or
current-version change takes a page back inside within a minute without a CDN purge.

**Sign-out is a browser operation, not a machine logout.** `POST /logout` needs
only a session, so it works before create-or-join and after deactivation.
It revokes that session, through Clerk's Backend API or by deleting its row, clears
the session's cookies (Clerk's with their setting domain and path), and returns to
`/login`. First-party POSTs require the public origin or same-origin fetch
metadata, including sign-out and sign-in.

**Guessing passwords is Patchy's to stop.** Calling better-auth's API goes around
its own HTTP limiter, so Patchy counts wrong passwords per email and per address and
refuses either, before the password is checked, once it has seen too many. Each
attempt is counted before it is checked and given back unless it was wrong, so
attempts sent together can't pass a limit. A wrong current password, given to change
it, counts under the same limits on counts of its own, so wrong sign-ins for
someone's email never stop them changing it. Behind a proxy, the per-address count
needs the proxy named in `PATCHY_TRUST_PROXY`. A wrong email and a wrong password get
the same answer. No log line or wide event carries a session token or a password;
better-auth's own logger and telemetry are off, and what fails inside it is logged as
Patchy's error, less the row values Postgres quotes in it.

**Required configuration fails at startup.** On Patchy Cloud, Clerk's publishable
and secret keys and `PATCHY_PUBLIC_BASE_URL` are required alongside the platform
database, company-database URLs and credential keyring. The optional public JWT
key is validated at startup too; there is no partially configured server mode. A
self-hosted instance makes and keeps its session secret on first start; one given
as a setting must be at least 32 characters, and either is checked before the
database. Losing it ends every session. [Operations](../OPERATIONS.md) owns the
complete configuration reference.

## Alternatives considered

- **A Patchy session cookie minted at the door, on Patchy Cloud.** Rejected: a second session
  concept and table, working around a problem that only existed because the
  shell was held to the patch's rule, and Clerk's session management (its
  dashboard, lifetime and inactivity settings, abuse prevention at sign-in) is
  what Clerk is for. A self-hosted instance has no Clerk to lean on, so there the
  table is the price of running alone.
- **The server refreshes the token on a script-free shell.** Proven to work on
  the prototype, rejected for the cost above and for depending on the SDK's
  cookie naming on a path it was not built for.
- **Clerk on a self-hosted instance too.** Rejected: every instance would need an
  account with an outside service and the public internet to sign anyone in, which
  a company's own private network may not have.
- **better-auth's own routes and its own database pool.** Rejected: its routes
  answer sign-up and every other flow it ships, whether Patchy offers them or not,
  and a pool of its own can't share the transaction that makes an account and its
  company, so a crash between them could leave one without the other.
