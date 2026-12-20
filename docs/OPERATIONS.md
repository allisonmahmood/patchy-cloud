# Operating Patchy Cloud

Running the server outside `pnpm dev`: its configuration, Clerk, the stores, the
execution service and fleet, production and its runbooks, the tier 2 spike
deploy, and self-hosted instances. The local loop is in [Development](DEVELOPMENT.md). Production has run at
`https://cloud.patchyhq.com` since its first release on 2026-10-05
([#416](https://github.com/allisonmahmood/patchy-cloud/issues/416)).

## Deployments

The server learns what it is from the entrypoint that starts it, never from
`NODE_ENV`. Each entrypoint provides a `Deployment` (`packages/core/src/Deployment.ts`)
and chooses who signs people in; each place that differs asks the deployment what
it needs, not which deployment it is:

| Question                                                                                   | Patchy Cloud (`start.ts`)                          | Self-hosted (`selfhost.ts`)                                                                                                                                                                                           | Development                                               |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| May the public origin be plain HTTP?                                                       | No, refused before Postgres                        | Yes                                                                                                                                                                                                                   | Yes                                                       |
| Do its pages work on plain HTTP away from loopback, without Fetch Metadata?                | No; it is HTTPS only                               | Yes: a page's request names its principal instead ([its address](#its-address))                                                                                                                                       | No: only `Sec-Fetch-Site: same-origin` counts             |
| Must patch bytes go to [Neon Object Storage](#neon-object-storage)?                        | Yes, refused before Postgres without it            | No; they stay under the data directory                                                                                                                                                                                | No; without it they stay in `PATCHY_STORAGE_DIR`          |
| May patch code run on the server's own machine (the in-process executor, local tasks)?     | No; tier 2 runs only with `EXECUTION_PROVIDER=ecs` | Yes, in the server's own container                                                                                                                                                                                    | Yes                                                       |
| May dev personas sign people in?                                                           | No                                                 | No                                                                                                                                                                                                                    | Yes, on a loopback origin                                 |
| May Clerk sign people in, with its waitlist, beta links, demo link and `/auth/session.js`? | Yes                                                | No; none of them exists, whatever is set                                                                                                                                                                              | Yes                                                       |
| Does what people tell Patchy reach Patchy's team?                                          | Yes                                                | Yes, passed on through the receiver, unless `PATCHY_FEEDBACK=off` or the image has no receiver key ([requests and feedback](#requests-and-feedback)); turned off, nothing offers Tell Patchy and the API refuses them | Yes, to build Tell Patchy against                         |
| Does Patchy run it on its own machines?                                                    | Yes                                                | No; What's new leaves out its news about what Patchy runs, and Patchy Cloud's terms don't apply: no terms prompt, and no acceptance recorded                                                                          | Yes, so every What's new entry can be read before release |
| Does it hold many companies?                                                               | Yes                                                | No: one, made at [first-run setup](#first-run-setup); nothing makes another, People has no guests, and What's new leaves out its news about them                                                                      | Yes                                                       |
| Who signs people in                                                                        | Clerk                                              | The instance: email and password                                                                                                                                                                                      | Dev personas when their secret is set, else Clerk         |
| How invitations reach people                                                               | Clerk emails them                                  | Nothing is sent: an admin copies an [invite link](#invite-links) and hands it over                                                                                                                                    | Recorded with dev personas, else Clerk emails them        |

Every Patchy Cloud host, production, staging and the tier 2 spike, runs `start.ts`;
`PATCHY_ENVIRONMENT` tells them apart for Clerk's keys alone. Development is
provided by `apps/server/src/development.ts`, the production build run as
development, which `pnpm --filter @patchy/server dev`, the browser tiers, the packed
CLI e2e, the server-image smoke and the rollback rehearsal start; by the dev runner's
own entrypoint, with its loopback mailboxes and fake model provider; and by the test
layers. The image and the task definition still set `NODE_ENV=production`, which
Patchy's own code doesn't read. A [self-hosted instance](#self-hosted-instances) runs
`selfhost.ts` from its own image.

## Running the server by hand

Unlike `pnpm dev`, a hand-started server reads the environment you give it, not
the developer `dev.env`. Export `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and
`PATCHY_CREDENTIAL_KEYS` securely first, then supply a disposable Postgres URL
and the browser-facing origin:

```sh
DATABASE_URL=postgres://... PATCHY_PUBLIC_BASE_URL=http://localhost:3000 \
  PATCHY_COMPANY_DB_ADMIN_URL=postgres://... PATCHY_COMPANY_DB_URL=postgres://... \
  PATCHY_STORAGE_DIR=.local/manual-storage pnpm --filter @patchy/server dev
```

All seven variables are required: `DATABASE_URL`, `CLERK_PUBLISHABLE_KEY`,
`CLERK_SECRET_KEY`, `PATCHY_PUBLIC_BASE_URL`, `PATCHY_COMPANY_DB_ADMIN_URL`,
`PATCHY_COMPANY_DB_URL` and `PATCHY_CREDENTIAL_KEYS`. None has a default; startup
refuses a missing variable and names it. `PATCHY_PUBLIC_BASE_URL` must be an
HTTP(S) origin, without credentials, a path, query or fragment, and must match
the URL used in the browser; it is Clerk's single origin authority.
`PORT` defaults to 3000; set it and the public origin together if changing ports.
Patchy MCP's door at `/mcp` answers only requests addressed to the public
origin's host, port included, and refuses any other with 421 before reading a
token. It never believes a forwarded host, so the load balancer preserves the
`Host` a client sent (`preserveHostHeader`); by default it would drop the port.
Preserved, two `Host` fields reach the door too, which refuses them. A proxy put
in front of the server must pass `Host` through the same way.

That command starts the development entrypoint. Before it touches Postgres,
Patchy Cloud's entrypoint also refuses a `PATCHY_PUBLIC_BASE_URL` that is not
HTTPS and a missing or incomplete [Neon Object Storage](#neon-object-storage)
configuration, since a container's disk is gone on the next deploy
([Deployments](#deployments)). `PATCHY_ENVIRONMENT` labels a Patchy Cloud host's
environment, such as `production` or `staging`. It chooses no deployment: both
run Patchy Cloud's. It is read for Clerk's keys alone: with
`PATCHY_ENVIRONMENT=production` the host also refuses Clerk's
`pk_test_`/`sk_test_` keys. Staging and the tier 2 spike keep development or
fake keys.

`GET /healthz` always answers `{ "ok": true }`: it is the load balancer's and
ECS's check, so a database blip does not make ECS replace every host.
`GET /healthz/deep` is the uptime check's: it answers 200 only while the platform
database answers within two seconds, 503 otherwise, and either way names the
running build, `{ "ok": true, "revision": "<PATCHY_DEPLOYMENT_REVISION>" }`, so
anyone can see which revision is live without AWS access.

The company admin URL targets a maintenance database with a provisioning login
allowed to `CREATE DATABASE` and assign the data role as owner. The data URL is a
template: its database path is replaced by the company's placement. Production
uses separate logins; the embedded superuser is only for disposable local runs.
`PATCHY_COMPANY_DB_MAX_BACKENDS` defaults to 200 open company database
connections per process, working or idle. Budget this across replicas, plus
ordinary platform connections, two independent placement connections, one admin
connection, and temporary provisioning data connections, against the server limit.
Each company opens up to four connections as it needs them, with per-company
overrides through `OperatingLimits.setOverride`. When the budget is full, a company
that needs a connection closes another company's longest-idle one. At saturation,
up to 32 acquisitions per company wait at most one second within their caller's
deadline; overflow or expiry returns `busy` with retry and limit metadata.
The Runtime company token bucket separately defaults to 100 calls/second with a
burst of 200, including company-scoped calls that use no company connection.
Public `me` calls do not spend company tokens. Both counts are per host replica.
Patch-local dev does not simulate these operating limits. The
[company database ADR](adr/ADR-0009-one-postgres-database-per-company.md) owns the
pool and lock contract; ordinary index creation can block writers.

### Neon company databases

Use direct Neon URLs and `sslmode=verify-full`. The native Effect driver does not
support libpq's `channel_binding` URL parameter; a copied Neon URL containing it
is rejected at startup. Configure a supported verified-TLS URL explicitly rather
than relying on the application to silently discard connection settings.

Provision roles as an operator. After each data-role `CREATE ROLE`, run
`GRANT patchy_data TO patchy_admin WITH SET TRUE, INHERIT FALSE`, substituting
the `PATCHY_COMPANY_DB_URL` data login and `PATCHY_COMPANY_DB_ADMIN_URL` provisioning
login. These roles are shared across placements, not created per company.
`createrole_self_grant = 'set'` on the
creating admin is an alternative. The data login must remain unprivileged.
Company creation uses `template0`, not `template1`: background workers connected
to `template1` can block copying that database while the placement transaction is
open. Patchy initializes its own inventory in the pristine database.

To reclaim a disposable company database after its pools close, use one reserved
maintenance connection: `SET ROLE patchy_data`, `DROP DATABASE <company_database>`,
then `RESET ROLE`, outside a transaction. Never infer the database name from a
company handle; use its placement. Normal patch reclamation drops namespaces,
not whole company databases.

Cancellation uses the driver's protocol request because Neon's proxy pid is not
a server backend id. Idle disconnects remove pooled connections; the next work
acquires a fresh one without replaying an interrupted mutation. Disable suspend
on production compute; do not change the spike or production settings as part of
local tests.

### Connection credential keyring

The server requires `PATCHY_CREDENTIAL_KEYS`: comma-separated
`<kid>:<base64-encoded 32 bytes>` entries. The first key encrypts new credentials;
retained keys decrypt rows bearing their key id. Keep old keys until no encrypted
row uses them. Reading a row never re-encrypts it; changing the active key alone
does not rewrite existing credentials.

The dev runner creates a random key once in `.local/dev/dev.env` with mode `0600`.
Restarts reuse that file, so saved connections stay decryptable. It does not
modify the shared developer configuration or print key values. A dev reset removes
both the database and this keyring. For a hand-started server, supply the keyring
securely through its environment, never through an agent transcript.

### Pidgeon

A Pidgeon connection keeps the key an admin made in Pidgeon's dashboard, with the
one inbox it serves, encrypted under this keyring. The key reaches the admin's
whole Pidgeon account, and Patchy keeps patches to the inbox. The server calls
only `https://pidgeon.ai/v1`, and needs no Pidgeon configuration of its own.

### Attio

An Attio connection keeps the workspace's read-only key, encrypted under this
keyring. The server calls only `https://api.attio.com`, never following a
redirect, and needs no Attio configuration of its own.

### Email (IMAP)

An IMAP connection keeps the mailbox's password, encrypted under this keyring
together with the host, port, security and username it may be sent to. The
server connects out to each mailbox's host on port 993 or 143, from the host
tasks' own public addresses, which change on every deploy, and needs no IMAP
configuration of its own. `start.ts` reaches public addresses only; the
loopback mailboxes of the dev runner's entrypoint are never part of a host.

### GitHub App

GitHub connections reach GitHub through the environment's GitHub App
([ADR-0015](adr/ADR-0015-github-app-key-and-repository-rule.md)). A connection
keeps only its installation and repository ids, encrypted under this keyring;
the secret that matters is the App's private key. The server calls only
`https://api.github.com`, and `https://github.com` to sign people in, never
following a redirect.

**Settings.** Five host settings, all empty or all filled:
`PATCHY_GITHUB_APP_ID`, `PATCHY_GITHUB_APP_SLUG`, `PATCHY_GITHUB_APP_CLIENT_ID`,
`PATCHY_GITHUB_APP_CLIENT_SECRET` and `PATCHY_GITHUB_APP_PRIVATE_KEY`, the PEM
with its newlines, or written on one line with `\n` in their place. All empty,
GitHub isn't offered and nothing else changes. Some filled, or a key Patchy can't
sign with, and the server refuses to start, naming what's wrong. The host secret
holds all five keys, present and empty when the environment has no App.

**Registering an App.** One per environment, owned by Patchy's organization:
"Patchy Cloud" for production, a development and a CI App beside it.

1. Organization settings › Developer settings › GitHub Apps › New GitHub App.
   Homepage: the instance's origin. Callback URL:
   `<origin>/settings/integrations/github/callback`. Setup URL:
   `<origin>/settings/integrations/github/setup`, with **Redirect on update**
   on, so someone who adds repositories on GitHub lands back in Patchy.
   **Request user authorization (OAuth) during installation** off. Webhook off.
2. Repository permissions, all **Read-only**: Metadata, Actions, Checks, Commit
   statuses, Contents, Deployments, Issues, Pull requests. No organization or
   account permission.
3. Where it can be installed: **Any account**. A prefilled registration link's
   `public=true` doesn't take, and an owner's signed-in view of the App looks
   the same either way: open Advanced › Make public after creating it, and
   confirm with a signed-out `curl -s https://api.github.com/apps/<slug>`,
   which answers only for a public App.
4. Generate a client secret and a private key, and put the App id, slug, client
   id, client secret and key in the host secret. The development App's go in a
   developer's `~/.config/patchy-cloud/dev.env` instead (DEVELOPMENT's GitHub).

**Rotating the key.** Generate a second key on the App, put it in the host
secret, deploy, and once every host on the old key has drained, delete the old
key on GitHub. Both keys sign valid JWTs meanwhile.

**A leaked key.** Whoever holds the key can mint a token for any repository any
account has granted the App, whether or not a Patchy connection uses it.
Deleting the key stops new mints and revokes nothing: a token already minted with
it keeps working until its hour is up (#1439). Either way, first:

1. Generate a new key on the App and deploy it, as for rotation, without waiting
   to drain.
2. Delete the leaked key on GitHub, and **write down the time GitHub confirmed
   the deletion**. Every clock below starts there.

Then choose, knowing the cost of each:

- **Accept up to an hour of exposure** from that time. Nothing else to do; the
  integration keeps working throughout.
- **Contain it**, which takes GitHub down for every company for that hour. With
  a JWT from the new key:
  1. List **every** installation of the App, including ones no Patchy
     connection uses: `GET /app/installations?per_page=100`, following every
     page.
  2. Note, for each, whether it's already suspended (`suspended_at`) and by whom
     (`suspended_by`): those are left alone throughout.
  3. Suspend each of the others, recording which this procedure suspended:
     `PUT /app/installations/{installation_id}/suspended`.
  4. No sooner than an hour after the recorded deletion, read each again
     (`GET /app/installations/{installation_id}`) and unsuspend only those this
     procedure suspended and still suspended by the App:
     `DELETE /app/installations/{installation_id}/suspended`. One whose
     suspension changed hands meanwhile, suspended now by its account's owner,
     stays as it is.

  While they're suspended, connections show Suspended on GitHub and heal by
  themselves once unsuspended; nothing in Patchy needs touching.

What neither covers: a compromised **host** leaks the new key too, so fix the
host before step 1; and a signed log URL GitHub already handed out is its own
credential for about ten minutes, which suspension wasn't shown to cut.

### Models

Models, a patch's action calling an AI model on the company's own key, is built
in parts behind one host setting, `PATCHY_MODELS`: `true` turns it on, and
`false`, empty or unset leaves it off. Production leaves it unset, and it isn't
one of the host secret's keys. Off, the
server keeps and reads no model provider or role, as a release before Models
would: discovery neither lists nor offers a role, a role's detail is not found
before any lookup, making either is refused, and `patchy dev`'s model door
answers exactly as a host without it: 401 without a valid token, else 404. The
dev runner and the test
servers turn it on. Any other value, `1` or `yes` included, stops the server at
launch. Turned off again after roles were made, it hides them but keeps their
team grants: a team a role names can't be deleted, and its delete says so.

CLIs 0.46 and 0.47 decode roles but don't name `models` on a connection's detail or a guest
share, so with Models on they list a role, then get a 404 for its detail, and a share a role's
guest block refuses comes back as a plain 400 without its code. Both are structured refusals
(exit 2), and `patchy refresh` brings the CLI to one that names `models`.

A provider is a connection of its provider's own integration, `openai`, `anthropic`,
`azure-openai`, `bedrock`, `openrouter` or `openai-compatible`, holding the company's key, sealed
under this keyring; an Azure OpenAI one holds its resource's name with the key, a Bedrock one is an
AWS region with an access key id and secret access key, and an OpenAI-compatible one the address
its admin typed with its key, each sealed together. A role is a `models`
connection whose mapping to a provider and a model id is a `model_roles` row;
its foreign key keeps a provider a role points at from being deleted. The
migration that adds it waits at most three seconds for `connections`' lock:
behind a long transaction it fails, the host stops before it listens and ECS
starts it again, rather than every connection read queueing behind it. A release
reads only the provider integrations it knows: a role mapped to one it doesn't
know is unavailable there, and nothing is made or remapped to that provider.
A provider's last key check is a `model_key_checks` row, one per provider, holding the
credential revision of the key it checked and when the check started, so an older check landing
late never overwrites a newer one, and a key replaced since, by any release, leaves the row
unread. Its migration, `0049_model_key_checks`, waits at most three seconds for `connections`'
lock, as `0045_model_roles` does.
`patchy dev`'s model calls are counted per company, person and UTC day, by the
database's clock, in `model_dev_calls`, before the provider hears one; a person's
days before yesterday are forgotten as their next call is counted, and their rows
go with them. Its migration waits at most three seconds for `users`' lock, as
`0045_model_roles` does for `connections`'.
A model call's row in the runtime log keeps the role's model and the tokens its
provider reported, in and out, as long as the row is kept, and never what was sent
or what came back. A count past 2,147,483,647, more than the row's `INTEGER`
holds and beyond any model's window, is no count: the adapters read it as
unknown, so the call's usage, its row and its role's day agree, and the row's
write never fails over one. `0051_runtime_calls_model` adds the three nullable
columns with no default, a catalog change, and their checks `NOT VALID`, which
bind every row written after and skip a scan of rows that predate the columns.
It waits at most three seconds for `runtime_calls`' exclusive lock and holds it
until the migration batch commits; it is the batch's last step, so that is
milliseconds, while callbacks' journal writes wait. A release before it leaves
the columns unread.

Each attempt the host records as a `model` event, published or dev, is counted
on its role's UTC day, by the database's clock, in `model_role_days`: its calls,
those with no answer, the tokens providers reported in and out, and, for each
side, how many calls they reported no count for. A published call is counted against the role its alias
declares, as its row is; a dev call against the role the door read for it, so a
call naming no role of the company counts nothing, and the statement writes only
an id that is one of the company's roles. The count runs off the call's path,
once the call has settled, in one lane per host process:
`models.counts.inFlight` writers (2), each holding one platform database
connection, and `models.counts.waiting` counts (256) waiting for them.
`models.counts.deadline` (2 s) after a count began waiting for its connection,
its write is cancelled; the driver releases the connection once the cancellation
lands, which can take longer. A count past the backlog, a cancelled one, or one
the database refuses is lost and never the call: it is a `model_count` wide
event with the company, the role and `code` `dropped`, `timeout` or `failed`,
and no content, so a day that reads low shows why. When a host stops, the lane
takes no more counts, drops those still waiting, each said `dropped`, and cuts
off the writes it holds, each said `interrupted`, which may have landed, so it
never holds more than its writers' connections; a restart can lose a few counts. A company's first count of a role's day drops the
company's days older than the Models page's 7, so a company keeps at most a
week of rows a role, however long it has been quiet; a role's rows go with it.
`0050_model_role_days` creates the table, its foreign key on `model_roles`
waiting at most three seconds for that table's lock; a release before it leaves
the table unread.

With the switch on, a published action's model calls run on the host (ADR-0016).
Production's entrypoint reaches only `https://api.openai.com/v1`,
`https://api.anthropic.com/v1/messages`, a company's Azure OpenAI resource at
`https://<resource>.openai.azure.com/openai/v1` (`/responses` and `/decisions`), for a
Bedrock provider, `https://bedrock-runtime.<region>.amazonaws.com/model/<model>/converse` in the
region its admin chose, and `https://openrouter.ai` (`/api/v1/chat/completions` and
`/api/alpha/decisions`), so a host's egress needs those addresses, Azure's for any resource under
`openai.azure.com`. An OpenAI-compatible provider adds the address its admin typed, `https` on port
443 alone (`POST <address>/chat/completions`, and `GET <address>/models` for its check and
suggestions), reached only through the pinned dial (`packages/integrations/src/models/Network.ts`):
its name resolved once per call, every answer checked public, the connection made to that address
with the name for TLS, never through a proxy or past a redirect. So a host whose egress allows only
the providers' own addresses refuses those calls, and one that allows any public address on 443
serves them. The Models page's key checks and a role's suggestions add free reads at the
same hosts, OpenAI's and Anthropic's `GET /v1/models`, a resource's `GET /openai/v1/models`, and
OpenRouter's `GET /api/v1/key` and `GET /api/v1/models/user`, and one at a host calls never use:
Bedrock's `GET https://bedrock.<region>.amazonaws.com/foundation-models`, its control plane, not
`bedrock-runtime`. Egress that allows only the runtime host refuses Bedrock's key checks and
suggestions. Each is bounded per company per host replica,
`models.checks.perMinute` for an admin's key checks and `models.suggestions.perMinute` for
suggestions. A role's test call is a model call on the same hosts as any, through the host's one
admission queue, bounded by `models.test.calls.perMinute` per company per host replica. A draining host
refuses one before reading its form, and again once its minute admits it, as it admits a patch's call. The execution service reaches nothing new. The dev runner's entrypoint sends them to its fake provider on loopback instead, and the
test server to a loopback port nothing listens on (DEVELOPMENT's fake provider).
Three process settings bound them on the host, read from `PATCHY_LIMITS_JSON`
like every operating limit and left at their registry values in production:
`models.outbound.host` (provider requests in flight in one server process, 32),
`models.outbound.provider` (per provider record in one process, 16) and
`models.queue.waiting` (calls waiting for both, 256). Every model call in a
process passes the one admission queue they bound: published actions' calls,
`patchy dev`'s and admins' test calls. An execution task holds its model calls to
`models.execution.inFlight` (32, its registry value) at its callback proxy. Its
loader refuses a call framed with a file, or whose arguments pass
`models.ingress.bytes`, before sending it; its proxy refuses a declared length
past that before taking a permit or reading, then closes the connection, takes a
permit before reading any other call's body, and past its permits refuses `busy`
with nothing sent. The refusals the task gave an attempt's model calls, at most
32, go back to the host with the attempt's reply, so a handler that relays one
reaches the page as that refusal, with its code, limit, `sent: false` and the
operation it was given, unless two operations were given the same one; a patch
that writes the same words itself gets `handler_failed`. A model call from an execution task of an older release,
whose proxy holds no such permit, is refused by the host with nothing sent.

`apps/infra` gives hosts' and execution tasks' containers `nofile` 65535 and
leaves Bun's outbound request limit (`BUN_CONFIG_MAX_HTTP_REQUESTS`) at its
default of 256; the dev runner raises it to 512 for the server it starts. What
follows separates what was measured from what is derived, and says what must be
measured before production's switch goes on.

**Measured** on a Mac mini (Apple silicon, macOS, Bun 1.4.4), every request on
loopback and none through a proxy, with `scripts/dev/src/measureModels.ts` (a
real supervisor and workerd, as an execution task runs them, with a stand-in
host) and `scripts/dev/src/measureModelsHost.ts` (a host's provider requests, to
the fake). Only `measureModels.ts` probes: an outbound fetch from its own
process, five per phase, each given up after two seconds, a timed-out one counted
in the median as at least that and any other failure counted apart. A phase whose
held count moved while it was sampled fails the run instead of mixing two loads.
The second and third results below were measured again after the supervisor's
requests to its own processes left fetch and its invokes and forwarded callbacks
came to share one count (The execution service, below); the others are from
before it.

- Bun runs 256 fetches at once per process and queues the rest until one ends.
  An earlier, separate check (a Bun script holding fetches open to a loopback
  server and timing one more, given up after three seconds) found: with 255 open
  another answered in 6 ms; with 256 or 300 open it was still waiting at three
  seconds; with the limit at 512 and 300 open, 6 ms.
- Past the count, calls wait their turn in the supervisor. At Bun's default,
  three runs each with 256, 288 and 320 model calls allowed, and three with 256
  beside 256 ordinary callbacks: the calls reaching the stand-in host stopped
  where they and the actions' invokes already sent made 256 (192 and 193 of 256,
  197 to 203 of 288, 187 to 191 of 320) and stayed there; three first rounds of
  256 stopped short of that, at 130 to 160, as first rounds on macOS did before.
  Every run finished and no process was ended. In every run of 288 and 320 and
  one of 256, one more action making 32 ordinary callbacks had not returned at
  ten seconds, as a full count leaves it: the script times the whole action, so
  this doesn't say whether the action or its callbacks were the ones waiting. In
  the other five runs it returned, with 32 callbacks in 10 and 11 ms and with
  256 in 46 to 48 ms. Before the change most runs past the limit failed, their
  late calls arriving while the next phase was sampled, and two ended the
  workerd process. With the limit at 512, measured before the change only, all
  256 were held.
- `measureModels.ts`'s probe answered with a median of 0.1 ms, none timed out
  and none failed, in every phase of every one of those runs: an invoke no
  longer goes through fetch, so the callbacks a full count leaves in fetch are
  fewer than fetch runs at once.
- A model call held at the execution task's proxy with a 1 KiB input costs the
  supervisor about 0.13 MiB and workerd 0.18 MiB, and about three sockets in the
  supervisor and two in workerd, which `nofile` 65535 covers many times over
  (Fargate's own default is the same; older platforms' soft limit was 1024).
  With an input near the 1 MiB cap and a 16 KiB answer, 3.9 to 4.2 MiB and 4.6
  MiB: at 32 held the supervisor stood at 180 MiB and workerd at 193 MiB (from 55
  and 47), at 64 at 324 and 342 MiB. With 1 MiB answers, answering 32 at once
  took the supervisor to 346 MiB, and workerd stood at 392 MiB after three rounds
  of 32, keeping what its heap grew to; at 64, 533 and 632 MiB, past the 512 MiB
  at which the supervisor ends a process.
- Answering every held call at once drained 64 small answers in 6 ms and 64 of
  1 MiB in 72 ms. Dropping every connection to the host at once ended 64 calls in
  4 to 11 ms, and every permit was back within 13 ms for small inputs and 76 ms
  for inputs near the cap. Ordinary callbacks passed in 8 to 13 ms for 32 and 43
  ms for 256 while model calls were held.
- A provider request in flight from a host, its input near the cap, costs the
  host about 6 MiB (16, 64 and 128 at once: 228, 568 and 1,005 MiB from about
  120); with a 2 KB input, 0.07 MiB.

**Derived** from those and the registry, not measured:

- An execution task's invokes into workerd and the callbacks it forwards to the
  host share one count, Bun's 256; its probes of its workerd processes are
  outside it. With Models off, one company bound to a task, four host replicas
  (as during a deploy) each running `tier2.actions.company` (8) actions with
  `tier2.callbacks.outstanding` (8) callbacks open, the task is asked for 256
  callback requests beside its 32 invokes: 288 for 256 places before counting
  queries or mutations, so with every invoke sent 224 callbacks are forwarded
  and 32 wait their turn. Models adds up to 32 held model calls per task, each
  keeping its place while the host answers.
- Raising Bun's limit to 512, which the count follows, would leave that load
  room by this arithmetic, but it is an estimate, not a reserve, so production
  doesn't set it.
- 32 model calls held at the proxy is eight actions running four each, where the
  host lets 96 per company through each replica, so one company's heavy use can
  meet the proxy's `busy`.
- 32 provider requests near the cap cost a host about 190 MiB of its 2 GiB.

**To measure on the deployed task sizes** (1 vCPU, 2 GiB Fargate on Linux, for
hosts and execution tasks) before production's switch goes on: workerd's and the
supervisor's memory over repeated rounds of `models.execution.inFlight` calls
near the input cap, against the 512 MiB line; how long calls and callbacks wait
for a place at the ordinary load above with and without 32 held model calls, at
Bun's default and at a raised limit, to choose one; and a host's memory at
`models.outbound.host` provider requests. Each script's header says how to run it.

### Desktop app

`PATCHY_DESKTOP_CLIENT_ID` names the desktop app's client: the https URL of its
client metadata document, which Patchy fetches like any client's and never
serves itself. Set, the desktop app's code exchange also hands its window a
browser sign-in (`docs/product.md` › Connecting an agent), and the authorization
server metadata says so in `patchy_browser_sign_in_client_id`. Unset or empty,
nothing is handed out or advertised, and the app signs in as it did before. Its
value must be an https URL with a path, written as a URL parser writes it, as
any client id Patchy would load; startup refuses any other. A session that can't sign a browser in offers nothing either, the
setting notwithstanding. The app stack sets
`https://patchyhq.com/desktop/client.json`, the document patchyhq.com serves, as
a plain host variable, since the URL is public.

Each hand-off is a one-use, minute-long sign-in from the session: on Clerk, a
sign-in token from the Backend API, which returns to the instance's Home.
`oauth.browserSignIn.perMinute` bounds how many each host mints, so the token
endpoint can't spend Clerk's Backend API budget; past it, or when the session
takes more than five seconds over one, the app is still connected and is told
its window wasn't signed in. The metadata is cacheable for an hour, so for that
long after the setting is removed or a release is rolled back the app may still
open the browser and get a grant with neither field; it treats that as a window
that wasn't signed in. The address is a credential,
so nothing logs it: the request's wide event records only
`browser_sign_in_handed`, `browser_sign_in_unavailable` or
`browser_sign_in_rate_limited` as its `code`.

On a `pnpm dev` instance, start the runner with the setting
(`PATCHY_DESKTOP_CLIENT_ID=<url> pnpm dev`) and it reaches the server; any
document on the internet that offers a loopback redirect will do. Dev personas
then sign the window in through `/dev/browser-sign-in`.

### Initial credentials

Startup migrates but creates no credential. For normal use, sign in at `/join`,
create or join a company, then run `pnpm patchy login --api-url <origin>` and
publish with that same `--api-url`. The flag deliberately bypasses worktree
discovery, including its development seed.
For a seeded disposable database instead, apply `applyDevSeed(DATABASE_URL)`
from `@patchy/auth/seed` after migration, optionally passing your Clerk user id
as its second argument; use the development token through `PATCHY_API_TOKEN`.
The seed is for development only.

`pnpm seed:dev` publishes two single-file pages. Both `PATCHY_API_URL`
and `PATCHY_API_TOKEN` are required; neither has a default.

### Wide events

The server writes one JSON line to stdout for every request, including refusals
and failures: an event with `type: "request"`. Runtime calls and file-byte
requests record their own, described below. Every other request names its
matched route template in `route`, such as `/api/patches/:patchRef` or
`/:company/:name/*`, never the URL or query string. An unmatched request carries
its fallback's pattern, `/*` or `/api/*`. A request the API guard answers itself
is recorded under `/api/*`; its 429 carries the refusing `limitId`.

`method` and `status` are what the client sent and received. A 2xx or 3xx is
`success`; a 4xx is `refused`, with the `code` from its body when it has one; a
5xx or a defect is `failure`; a dropped connection is `interrupted`. `viewerId`
and `companyId` name the signed-in user, or the user a machine token or agent
connection belongs to; the token itself is never recorded. Routes about one
patch add `patchId` and a `versionId`: the version a page served, a publish
created or a rollback made current, and otherwise the patch's current version.
`requestBytes` is the declared length, and `responseBytes` is the body sent,
compressed when it was. A content URL request adds where its document came from
and how it was encoded, `contentLoad` and `contentEncoding`.
Health probes (`/healthz`, `/healthz/deep`) emit nothing.

A request from the `patchy` CLI names the CLI in its `Patchy-Cli` header,
`<release> <command> <agent>`, such as `0.0.1 publish claude-code`. The event
records `cliVersion` when the release is three dot-separated numbers, and
`cliCommand` and `agent` when they are in the closed lists in
`packages/api/src/cli.ts`. A field that does not parse is dropped, and a
header that is not exactly three fields records none. A request without the
header, from a browser or an older CLI, records none of the three. A request to
Patchy MCP's door adds the fields [Patchy MCP › Bounds](./product.md#bounds)
lists under Events.
A request that sends, links, unlinks or withdraws a request or feedback adds its
`submissionId`, never its text; a send past `feedback.sends.perMinute` adds the
limit's `limitId`.

No key is needed for stdout. `pnpm dev` captures these lines with the other
server output; `pnpm dev logs` displays them.

For PostHog delivery when running the server by hand, set
`PATCHY_POSTHOG_API_KEY` securely. `PATCHY_POSTHOG_HOST` defaults to
`https://us.i.posthog.com` and accepts an HTTP(S) collector URL for local checks.
A collector there must speak PostHog's capture v1: batches arrive as
`POST /i/v1/analytics/events` with the key as `Authorization: Bearer <key>`, and
the answer is a 2xx JSON body with a `results` object (`{"results":{}}` accepts
every event). One written for the older `/batch/` route needs all three; a 2xx
without `results` counts as undelivered and is not sent again.
Business events and wide events share one client and one shutdown flush, bounded
to three seconds. The SDK stops sending half a second before that, so it can log
how many events it couldn't deliver before the process exits. The worktree runner
does not forward these optional settings.

Set `PATCHY_REPLICA` and `PATCHY_DEPLOYMENT_REVISION` in a deployment to identify
its host and running build. Without them, the server generates a replica id at
startup and uses revision `development`. The event's top-level `deploymentRevision`
identifies that build; `limits[].configRevision.deploymentRevision` is instead the
automatically computed operating-limit fingerprint described in [Limits](limits.md).
Each limit measurement also carries the company's `overrideRevision`.
Runtime request records include known operation names, outcome, refusal code and
limit id when present, duration, trace linkage and trusted attribution. A tier 2
call or re-run whose process was reaped or replaced between bind and invoke goes
back to bind once more and records `rebound: true`, whatever came of it. Tier 1
operations have no patch-authored handler, so `handler` and `kind` are omitted.
Records omit tokens, cookies, session values, device and invite codes, request and
response bodies, filenames, SQL, credentials, source addresses and URLs.
Every event has `sampleProbability: 1`; delivery is best effort, not metering.

#### Finding a request in CloudWatch

In production, these lines land in the host log group, `/patchy/production/host`. CloudWatch Logs
Insights discovers their JSON fields. Filter on `type`, `route`, `viewerId`,
`outcome`, `code` and the time range; `deploymentRevision` names the build that
served each request. When someone reports a failed publish:

```
fields @timestamp, status, outcome, code, patchId, versionId, durationMs, deploymentRevision, traceId
| filter type = "request" and route = "/api/publish" and viewerId = "usr_…"
| sort @timestamp desc
| limit 20
```

Then filter on its `traceId` to see the events nested under that request.

#### Following a page's subscriptions

Each subscription run emits a `type: "re-run"` event. `slotWaitMs` is how long it
waited for a re-run slot, `slotOccupancyMs` how long it held that slot, admission
and revision checks included, `trigger` why it ran and `disposition` whether its
result was delivered, unchanged or discarded; `durationMs` still covers the read
after the checks. The [Analytics glossary](../packages/analytics/GLOSSARY.md)
defines each field. A check that ends without a read, almost always answering
up-to-date, emits no event while its document is open: the document's `stream`
event, at close, counts those checks in `checks` and their slot time in `checkMs`.
A check still running when the document closes reports itself as a `discarded`
re-run event. Every `POST /api/runtime/subscriptions` emits a `request` event
naming its desired-set change, the generation it named and what this host held
for the document. `documentId` joins a document's runs, controls and streams across
reconnects. To see why a screen took long to fill:

```
fields @timestamp, handler, trigger, slotWaitMs, readyWaitMs, backoffMs, slotOccupancyMs, disposition, taskId
| filter type = "re-run" and documentId = "…"
| sort @timestamp asc
```

A refused control names its `refusal`. `documentConnected = false` is a request
that reached a host without its document's stream, and `replica` names that host.
`balancerCookie = false` means the browser sent no `AWSALB` cookie for the load
balancer to route by:

```
fields @timestamp, replica, refusal, documentConnected, streamId, currentStreamId, sequence, currentSequence, balancerCookie
| filter type = "request" and ispresent(subscriptionRequest) and outcome = "refused"
| sort @timestamp desc
```

#### Keeping open versions warm

While a tier 2 version has a connected, active document on a host, that host
touches its process before each idle window ends, and a document's first stream
warms the version once it is ready (ADR-0012 › Fleet controller). A document stays
active until `execution.document.idle` (ten minutes, overridable per company)
passes without a change to its desired set or a call from its viewer; then it lets
go of the version and its company task, and its next activity takes both back.
Each host emits one `type: "keepalive"` event per company version when its last
holder lets go: `endReason` says whether that document went `idle` or `left`, or
that a [prewarm](#prewarming-from-the-portal) let go last (`prewarm`), then
`peakDocuments`, `prewarms` (the prewarms that held it, which count as no document),
`touches` counted by what each found (`touched`, `loading`,
`absent`, `unsupported`, `paused`, `unbound`, `failed`) and `warmups` counted by
what each came to (`resident`, `loading`, `loaded`, `bound`, `full`, `paused`,
`unbound`, `failed`; `full` is a load residency had no room for, which for a prewarm
means no free slot, since it never evicts). `touches.absent` is a version evicted, or reaped by a missed touch, while
open. A process event with `callsServed = 0` after a `loaded` warmup is an unused
warmup, and `cause = "evicted"` is residency churn:

```
fields @timestamp, versionId, endReason, peakDocuments, touches.absent, touches.failed, warmups.loaded, warmups.resident
| filter type = "keepalive" and companyId = "…"
| sort @timestamp desc
```

To tune the window, each tier 2 stream event beside the fleet counts the times its
document went `idled` and was `reactivated` during that generation, and its
`limits` carry `execution.document.idle` with the window in force, its
`configRevision` and, as `peak`, the longest the document went without activity.
Documents reactivated soon after going idle argue for a longer window:

```
fields @timestamp, companyId, documentId, idled, reactivated, closeReason
| filter type = "stream" and tier = 2 and reactivated > 0
| sort @timestamp desc
```

#### Prewarming from the portal

A signed-in member's Home or All patches view prewarms their company in the
background: the host holds the company's task and keeps up to three of the live
tier 2 versions they are likeliest to open loaded for `execution.prewarm.window`
(three minutes, overridable per company), without running either idle clock
(ADR-0012 › Fleet controller). Its loads are speculative: they take only free
residency slots, and an open displaces them. It claims a spare only of its company's box size, only while another of that
size stays ready and the fleet has a full box of room under its budget to replace it,
and never waits for a launch. A
host prewarms each company at most once per 30 seconds. Agents and public readers
never prewarm.

Each prewarm emits one `type: "prewarm"` event when it lets go, a child of the page
view's request event. `prewarm` says what it came to: `warmed`, or skipped as
`cooldown`, `full` (no spare it could take, with `outcome = "refused"`) or `none`
(no listed version still serves tier 2). A warmed one carries `companyBind`, `bound`
already or a `spare` it claimed, `versions` held, and `followed`: whether a page's or
an agent's work ran either of the company's idle clocks while it held the task. A
claimed task nobody used is released at the next pass as `releaseCause = "unused"` on
its binding event, without `agentOnly`. Whether prewarming pays off:

```
filter type = "prewarm" and prewarm = "warmed"
| stats count(*) as prewarms by companyBind, followed
```

A `full` prewarm is one the pool had no room for; many of them argue for more spares.
On the document's side, a keepalive whose `warmups.resident` counts the open of a
version a prewarm loaded is a first call that found its process ready.

#### Timing process starts

Company task binding has its own wait (`execution.pool.wait`, 40 seconds by
default). A stream's `start_failed` concerns that wait. From admission, a
top-level call has 10 seconds for preparation (`tier2.prepare.deadline`),
including the bundle read and the first ready version process. Expiry returns
`busy` (503) with `limitId: tier2.prepare.deadline` and zero attempts.
The supervisor's separate `execution.process.load` still limits the life
of a loading process.

Once ready, the call has one execution deadline of 3, 5 or 60 seconds for a
query, mutation or action. Retries, backoff and a rebind spend the remainder.
On request events the two deadline peaks measure preparation and execution
separately. Invocation duration includes both, from admission to settlement.
The fleet protects admitted work for up to 75 seconds if a host dies, including
5 seconds for cleanup. The browser allows 120 seconds by default, including
the company wait and 5 seconds for delivery.

Each `type: "process"` event, emitted when the process ends, records `startMs`,
from the version load request until the process was ready for its first call
(a standby's earlier start is excluded), and `firstOnTask`, true for the first
process its company task started since being bound. A process can start loading
before a call arrives, and `startMs` excludes the bundle read.
A process that never became ready has no `startMs`; its `cause` says why. The fleet
emits process events on ECS and the local fleet, and the default no-pool dev executor
emits them within a second of the process ending, so `pnpm dev logs` shows them. A
patch repo's `patchy dev` keeps them to its `--json` log.

The fleet adds the box's `cpu` to each process event (1024 for a full box, 512 for
a small one), so starts compare by box size:

```
filter type = "process" and ispresent(startMs)
| stats count(*) as starts, pct(startMs, 50) as p50, pct(startMs, 90) as p90, max(startMs) as slowest by firstOnTask, cpu
```

#### Monitoring the execution fleet

Every tier 2 bind records `companyBind` (`bound`, `spare` or `launch`, once the path is
known) and `bindWaitMs` on its wide event: on `request` / `re-run` events for agent and page
invocations, and on `stream` events for a document's startup bind (`start_failed` and
abandoned startup binds, which record `outcome = "interrupted"`, included; background re-holds
after idling do not overwrite it, and idle reconnects leave it unset). All CloudWatch Logs
Insights queries below target `/patchy/production/host`.

Spare misses and bind waits across browser opens (`stream`, including `start_failed` and
`interrupted` startup binds), invocations (`request`) and subscription reads (`re-run`):

```
filter type in ["stream", "request", "re-run"] and ispresent(bindWaitMs)
| stats count(*) as opens, pct(bindWaitMs, 50) as p50, pct(bindWaitMs, 99) as p99, max(bindWaitMs) as slowest by type, companyBind, outcome
```

Pool wait (`execution.pool.wait`) refusals (browser `start_failed` streams and refused calls):

```
fields @timestamp, type, companyId, patchId, companyBind, bindWaitMs, code, closeReason
| filter limitId = "execution.pool.wait" and outcome = "refused"
| sort @timestamp desc
| limit 50
```

Fleet budget exhaustion warnings: when housekeeping cannot reserve a spare because live tasks
leave less than a full box of room in `execution.fleet.budget` vCPU, it logs a single-line warning
`Execution fleet budget exhausted revision=<rev> size=<full|small> budget=<vCPU> target=<n> spares=<n>`
at most once per housekeeping interval per revision and size per host replica (it does not log
when reservation stops because the lease was lost, the revision was retired or small boxes went
off). `spares` counts that size's starting and ready spares. Lines from hosts of a
release before box sizes carry no `size`, so it parses as optional:

```
fields @timestamp, @message
| filter @message like /Execution fleet budget exhausted/
| parse @message /revision=(?<revision>\S+) (?:size=(?<size>\S+) )?budget=(?<budget>[\d.]+) target=(?<target>\d+) spares=(?<spares>\d+)/
| display @timestamp, revision, size, budget, target, spares
| sort @timestamp desc
| limit 50
```

Calls and re-runs record the box's `cpu` once admitted, so query deadlines and breaker
pauses compare by box size too:

```
filter type in ["request", "re-run"] and kind = "query" and ispresent(cpu)
| stats count(*) as calls by cpu, code
```

Residency `busy` refusals (`execution.residency.processes` and `execution.residency.bytes`):

```
fields @timestamp, type, companyId, patchId, versionId, limitId, handler
| filter outcome = "refused" and code = "busy" and limitId like /^execution\.residency\./
| sort @timestamp desc
| limit 50
```

Binding `spareWaitMs` percentiles by release cause and box `cpu`:

```
filter type = "binding"
| stats count(*) as bindings, pct(spareWaitMs, 50) as p50, pct(spareWaitMs, 99) as p99, max(spareWaitMs) as slowest by releaseCause, cpu
```

Average process CPU utilization across finished processes (`cpuSeconds / (durationMs / 1000)`):

```
filter type = "process" and durationMs > 0
| fields companyId, versionId, cause, cpuSeconds / (durationMs / 1000) as cpuUtil
| stats count(*) as processes, avg(cpuUtil) as avgCpu, pct(cpuUtil, 95) as p95Cpu, max(cpuUtil) as maxCpu by cause
```

Two fleet sizing checks read the platform Postgres database directly (timestamps in both tables
are epoch milliseconds):

Peak concurrent bound tasks over the last 24 hours (`execution_binding_history`):

```sql
WITH window_bounds AS (
  SELECT extract(epoch FROM now() - interval '24 hours') * 1000 AS since_ms
),
edges AS (
  SELECT GREATEST(h.bound_at, w.since_ms) AS at_ms, 1 AS delta
  FROM execution_binding_history h, window_bounds w
  WHERE h.released_at IS NULL OR h.released_at > w.since_ms
  UNION ALL
  SELECT h.released_at AS at_ms, -1 AS delta
  FROM execution_binding_history h, window_bounds w
  WHERE h.released_at IS NOT NULL AND h.released_at > w.since_ms
),
running AS (
  SELECT at_ms, sum(delta) OVER (ORDER BY at_ms, delta) AS concurrent
  FROM edges
)
SELECT COALESCE(max(concurrent), 0) AS peak_concurrent_bound_tasks
FROM running;
```

Cold-start latency (`ready_at - requested_at`, in milliseconds) p50 and p99 over the last 24 hours (`execution_tasks`):

```sql
SELECT
  count(*) AS launches,
  percentile_cont(0.50) WITHIN GROUP (ORDER BY ready_at - requested_at) AS p50_ms,
  percentile_cont(0.99) WITHIN GROUP (ORDER BY ready_at - requested_at) AS p99_ms,
  max(ready_at - requested_at) AS max_ms
FROM execution_tasks
WHERE ready_at IS NOT NULL
  AND requested_at >= extract(epoch FROM now() - interval '24 hours') * 1000;
```

The patch repo's local runtime uses the same record with compact stdout output.
`@patchy/analytics/wide-events` exposes `formatDev(event, { json: true })` and
`layerDev({ json: true })` for full records. Structured `dev.log` retrieval belongs
to the tier 2 dev-loop ticket; the existing CLI log response is unchanged.

### Business events

Business events are the product moments the server reports to PostHog, through
the client wide events use. They never reach stdout, and without
`PATCHY_POSTHOG_API_KEY` they are dropped. The catalogue in
`packages/analytics/src/Analytics.ts` names each event, says when it fires and
types its properties; the list below follows it.

An event's distinct id is its principal: the user who acted, or `patchy-instance`
when nobody did, as when the deletion sweep purges a patch. Events create no
person profile (the `process_person_profile: false` event option) and use no
PostHog groups.

Every event carries `companyId`, so company numbers are queries over that
property. Patch events also carry `patchId` and `ownerUserId`, the owner at the
moment of the event. `token.minted`, `patch.created` and `patch.updated` add
the CLI's `cliVersion` and `agent` when their request's `Patchy-Cli` header
named them, under the request event's rules. Properties are ids, sizes, counts
and states. The only names are identifiers a patch's manifest declares, such as
its table and store keys, and the SDK entry points it imports, kept only when
they are in `SDK_ENTRY_POINTS` (`packages/api`); never a person's or company's
name, an email address, a URL or free text.

The events, by area:

- Machine tokens: `token.minted`, once the login poll that minted the token commits,
  with the `setupId` of the setup line the login was started from, when it had one.
- Setup lines: `setup.line_shown` when the Final step panel makes a person a line,
  and `setup.picked_up` when an agent first fetches its `/llms.txt`. Both carry a
  `setupId`, a separate random id, never the line's link, so one person's setup
  joins up with `token.minted` and that token's publishes.
- Patches: `patch.created`, `patch.updated`, `patch.deleted`, `patch.purged`. A
  publish reports once, when the version it records commits; a retry with the
  same publish key replays the answer and reports nothing.
- Patch lifecycle: `patch.shared`, `patch.retired`, `patch.restored`,
  `patch.rolled_back`, `patch.reassigned`, and `patch.deleted` above. The Patches
  service reports each once, after the change commits, whether the CLI, the
  portal or a member's deactivation or reactivation made it. An update publish
  that passes another scope reports `patch.shared` too. A refused, rolled-back
  or no-op change reports nothing. `byAdmin` says the actor used a company
  admin's rights.
- Companies and users: `company.created`, `user.joined`, `user.role_changed`,
  `user.deactivated`, `user.reactivated`.
- Invitations: `invite.sent`, `invite.resent`, `invite.revoked`.
- The demo link: `demo_link.opened` when a visit is sent to Clerk to sign in as the
  link's account, once that account has a company. The account's own use follows in
  its request events.
- Connections: `connection.connected`, `connection.deleted`.
- Models, while the switch is on: `models.changed` for each change an admin makes on the
  Models page, once per save after it commits, with the provider's or role's `recordId`, its
  `integration` (the provider's, or `models`), the `change` (`connected`, `created`, `paused`,
  `resumed`, `deleted`, `key_replaced`, `remapped`, or `edited` for an Edit that kept a role's
  mapping) and the live patches it `affected`, by name. A refused change, or one that changes
  nothing, reports nothing.
- Company look: `look.published`, `look.restored`, each after its change commits. Restoring
  the revision that is already current reports nothing.
- Agent access: `agent_access.changed`, with `on`, after the change commits. Asking for the
  state it already has reports nothing.
- Requests and feedback: `request.sent` with `matches`, `request.linked` with
  `targetId` and `target` (`request` or `general`), and `feedback.sent`, each after
  its change commits, whichever surface sent it. Each carries `submissionId`,
  `surface` and `agent`, null from the dashboard; never the text, a why or a link's
  why.
- Opens: `patch.first_opened`, the one event serving reports, when a member's first
  recorded open of a colleague's patch has committed. Its distinct id is the member
  who opened it; it adds `tier` and `welcomePage`. The owner's own opens, an older
  version, opens recorded before the event existed and public patches, which record
  no member's opens, report nothing. It feeds activation ([the product](product.md#analytics)).

## Clerk

Clerk holds the browser session
([ADR-0006](adr/ADR-0006-clerk-holds-the-browser-session.md)). Every Clerk
instance Patchy uses, development or production, needs two custom claims in its
session token:

```json
{ "email": "{{user.primary_email_address}}", "name": "{{user.full_name}}" }
```

A token without `email`, or without a `name` key (its value may be null), counts
as signed out with reason `session-claims-invalid`: the person signs in at Clerk
and comes back still signed out. Set the claims in the dashboard's session
settings or with `clerk config patch` (`session.claims`). A production instance
cloned from development copies them.

### The production instance

Production is the **Patchy Cloud** application's production instance, on the
registrable domain `patchyhq.com`
([ADR-0005](adr/ADR-0005-one-registrable-domain.md)). Clerk serves its Frontend
API at `clerk.patchyhq.com` and the Account Portal at `accounts.patchyhq.com`,
and sends mail from `patchyhq.com`. The app's origin is
`https://cloud.patchyhq.com`: the instance's home URL, and the deployment's
`PATCHY_PUBLIC_BASE_URL` and `CLERK_AUTHORIZED_PARTIES`. Sign-ups that carry no
redirect, such as a waitlist approval or a company's invitation, land on the
home URL. Creating the instance for `patchyhq.com` makes the home URL
`https://patchyhq.com`.
`POST /v1/instance/change_domain` with
`{ "home_url": "https://cloud.patchyhq.com", "is_secondary": false }` moves it
to the app's host and keeps the Clerk domain and keys.

- **Allowed subdomains** is on, listing `cloud.patchyhq.com` and
  `accounts.patchyhq.com`. Without it, a page on any `patchyhq.com` subdomain can
  call the Frontend API with a visitor's Clerk session. Other products on
  `patchyhq.com` subdomains serve pages people publish. A future host that signs
  people in, such as the per-company hosts ADR-0005 leaves open, needs adding
  (`PATCH /v1/instance`, `allowed_subdomains`) on top of its routing and
  authorized-party changes.
- **Sign-up** is in Waitlist mode during the private beta
  ([#481](https://github.com/allisonmahmood/patchy-cloud/issues/481)). People join
  at `accounts.patchyhq.com/waitlist`, and approving someone sends them an
  invitation. Only an invitation's link gets a new person past the waitlist,
  because the Account Portal page it opens consumes the invitation's ticket.
  Invitations a company sends from `/settings/people` work the same way, so they
  carry no redirect to a Patchy page, which could not consume the ticket.
- **Legal consent** is on
  ([#493](https://github.com/allisonmahmood/patchy-cloud/issues/493)). The
  Account Portal's sign-up page requires a ticked box that links the terms,
  `https://patchyhq.com/cloud/terms`, and the privacy notice,
  `https://patchyhq.com/cloud/privacy`. Clerk records the time on the user as
  `legal_accepted_at`, once, at sign-up. The marketing site serves both pages,
  outside this repository; moving either needs `compliance.legal_consent`
  changed with `clerk config patch`. The development and CI instances leave it
  off, so no test covers the checkbox.
- **Which terms each person accepted** is Patchy's record, not Clerk's
  ([#976](https://github.com/allisonmahmood/patchy-cloud/issues/976)):
  `terms_acceptances` holds one row per person and pair of revisions, from
  sign-up or from the terms prompt (`docs/product.md` › Signing in). The
  revisions in force are one line, `current` in
  `packages/companies/src/Terms.ts`; each names the dated page
  `https://patchyhq.com/cloud/terms/<revision>` or `…/privacy/<revision>`. A
  change goes in this order: the website publishes the new dated page and
  switches `/cloud/terms` or `/cloud/privacy` to it when its change merges; a
  release then moves `current`, and everyone is asked on their next page in a
  browser. A release never names a revision whose dated page doesn't answer
  yet. Someone who signs up in between is recorded with the older revisions,
  the ones the running release names, and is asked once after the release.
- **Sign-in** is by Google or email code. Production's Google uses Patchy's own
  OAuth client in Google Cloud, redirecting to
  `https://clerk.patchyhq.com/v1/oauth_callback`, and always shows Google's
  account picker. Clerk's shared credentials work only in development, so
  cloning carries social providers over without credentials, and Microsoft stays
  off in production. Google signs in the account with its verified email, the
  same one an email code reaches. A Google account that matches nobody is a
  sign-up, which the waitlist refuses without an invitation. To rotate the
  secret, add one to the client in Google Cloud and set it in Clerk's Google
  connection. Sign in with Google, then disable the old secret, sign in again,
  and delete it.
- **The demo link** signs whoever opens it in as one account, for reviewers
  nobody can invite by email. `PATCHY_DEMO_LINK` is
  `<sha-256 hex of the secret>:<Clerk user id>:<YYYY-MM-DD>`, and the link is
  `<origin>/signin/<secret>` until the start of that day in UTC; the secret
  lives only in the link, never in configuration, the repository or a log.
  Empty, there is no link. Each visit mints a minute-long Clerk sign-in token,
  which Clerk accepts once, and redirects to the Account Portal with it, which
  works in waitlist mode without passwords. Create the account with the
  Backend API (`POST /v1/users` with the email, a name and
  `skip_legal_checks: true`, since legal consent otherwise wants
  `legal_accepted_at`): whoever uses the account accepts the terms, not the
  operator who made it. A visit signs in rather than up, so Clerk never shows
  its checkbox. A visit reports `demo_link.opened` only once the account is in
  a company. A browser already signed in to Patchy as someone else stays
  that person, because Clerk keeps one session; try the link in a private
  window. To end it early, empty the setting and deploy, or deactivate the
  account.
- **Beta links** let one person each past the waitlist when nobody knows their
  email yet. They live in the `beta_links` table, and `pnpm beta-links` makes
  and follows them against the database in `DATABASE_URL`:
  `create --for "<company name>" [--days N]` prints the link,
  `<origin>/join/<secret>`, once (its secret is stored only as a SHA-256);
  `list` shows each link's state, the email it was kept for, when it was
  invited and signed in, and its person's company; `resend <id>` withdraws a
  lost invitation and emails a new one; `revoke <id>` ends the link and
  withdraws its invitation, and running it again retries a withdrawal Clerk
  didn't answer. Each takes `--json` and exits 1 on failure. Create also reads
  `PATCHY_PUBLIC_BASE_URL`, for the address; resend and revoke read
  `CLERK_SECRET_KEY`. The script never migrates: the release that adds the
  table must be deployed first. The email a person enters keeps the link, and
  Clerk invites it as `/settings/people` invitations are invited, with no
  redirect, so the Account Portal's sign-up takes the terms; create-or-join then
  marks the link used. If Clerk fails, the page offers Try again for that address only,
  five attempts in all, then tells the person to ask whoever sent the link. A
  reply Clerk sent but Patchy never received can leave an invitation Patchy
  doesn't know: revoking such a link reports `unconfirmed`, and only the Clerk
  dashboard can withdraw it (it admits only the link's own address).
  A person who already has an account signs in as usual, so their link stays
  "sent"; `list` still shows their company. Every send counts against Clerk's
  instance-wide limit of 100 invitations an hour, shared with company
  invitations.
- **Keys** come from
  `clerk env pull --app app_3ImZuFeZJb8038U0oFds84rupA2 --instance prod --file <file>`.
  Keep them out of output, chat and git.

When checked on 2026-10-02, the production Account Portal answered headless
Chromium with a Cloudflare challenge page; the development portal loaded
normally. A headless check of production sign-in stops at that page.

## Postgres

`DATABASE_URL` is required: Postgres is the relational store. The server migrates
the database on startup, before it listens; the packed-CLI e2e starts an
embedded Postgres of its own under its temp root. Object bytes use the separate
content store below.

Do not commit real database URLs or generated tokens.

### The feedback read role

Requests and feedback land in the platform database's `feedback` schema
(`packages/feedback`). Patchy's team reads them through Patchy itself: Patchy AI
connects the schema through the Postgres integration with a role that reads that
schema's rows and nothing else. The integration runs whatever read-only SQL a
patch sends (`packages/integrations/src/postgres/Operations.ts`), so the role's
privileges are the boundary, not the connection's discovery snapshot.

The role's SQL lives in one place, `packages/feedback/read-role.sql`, which
`packages/feedback`'s tests run against a migrated database. Make the role with
it, as the migration owner, from a checkout of the release that is live. On Neon,
make it this way rather than in the console: a role made in Neon's console joins
`neon_superuser`.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v role=feedback_reader \
  -v password="$FEEDBACK_READER_PASSWORD" -v owner="$MIGRATION_OWNER" \
  -f packages/feedback/read-role.sql
```

It makes a login role with no superuser, `CREATEDB`, `CREATEROLE`, replication
or row-security bypass, inheriting from nothing, and grants it `USAGE` on the
schema, `SELECT` on its tables, and `SELECT` on tables the migration owner adds
to the schema later. `$MIGRATION_OWNER` is the role the server migrates as, which
owns the schema. Keep the password out of output, chat and git.

Then audit it with `packages/feedback/read-role-audit.sql`, as the migration owner.
The test that makes the role runs this file too, and shows that it catches a
column granted to PUBLIC.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v role=feedback_reader \
  -f packages/feedback/read-role-audit.sql
```

Each numbered query says what it should answer. Anything else is a hole to close
before the connection uses the role:

1. The role's attributes: it can log in and nothing else.
2. Roles it belongs to: none.
3. Every relation it can read, whole or a single column, through its own grants
   or PUBLIC's: the `feedback` schema's tables only.
4. Table grants to PUBLIC: none.
5. Column grants to PUBLIC: none.
6. Schema grants: PUBLIC holds `USAGE` on `public` at most, and the role `USAGE`
   on `feedback`.
7. Functions it can execute, `SECURITY DEFINER` first. Such a function runs as
   its owner, so each one listed needs a reason, or `REVOKE EXECUTE ... FROM PUBLIC`.

Run the audit again after a release adds a schema, a function, an extension or a
grant.

To rotate the password, `ALTER ROLE feedback_reader PASSWORD '<new>'` and update
the connection's credentials on Patchy AI's Connections page. To undo the role,
disconnect it on that page first, then run its undo as the migration owner: it
stops the role signing in, ends its sessions, revokes its grants and drops it.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v role=feedback_reader \
  -v owner="$MIGRATION_OWNER" -f packages/feedback/read-role-drop.sql
```

### General requests

General requests have no API: Patchy's team writes them with an operator
credential. A new one takes a generated `gen_…` id; a public `note`, such as how
to use what shipped, is shown to every company whose request matches it. Set
`updated_at` with every change.

```sql
INSERT INTO feedback.general_requests (title, status, note)
VALUES ('Postgres encryption options', 'open', NULL)
RETURNING id;

UPDATE feedback.general_requests
SET status = 'shipped',
  note = 'Every Postgres connection is encrypted with TLS. Ask for anything more here.',
  updated_at = now()
WHERE id = 'gen_...';
```

`status` is `open`, `planned`, `shipped` or `declined`. A company's request linked
straight to a general request shows its status in matches and in the person's
list.

## Neon Object Storage

When `PATCHY_S3_BUCKET` is set, the server uses Neon Object Storage through its
S3-compatible API. Otherwise it stores bytes under `PATCHY_STORAGE_DIR` on the
local filesystem. Local development and offline tests keep the filesystem
layer; the worktree runner does not forward ambient storage settings.

Configure all five dedicated settings for a server deployment; Patchy Cloud's
entrypoint refuses to start without them. The
[live contract suite](#the-live-content-store-suite) uses the spike names listed above.

| Setting                       | Value                                                     |
| ----------------------------- | --------------------------------------------------------- |
| `PATCHY_S3_BUCKET`            | The name of an existing private bucket.                   |
| `PATCHY_S3_ENDPOINT`          | The S3 endpoint for the Neon branch that owns the bucket. |
| `PATCHY_S3_REGION`            | The signing region supplied by Neon.                      |
| `PATCHY_S3_ACCESS_KEY_ID`     | The Neon Object Storage access key id.                    |
| `PATCHY_S3_SECRET_ACCESS_KEY` | The corresponding Neon Object Storage secret access key.  |

The layer reads these settings through Effect Config and uses path-style S3
requests. The endpoint scopes the bucket to its Neon branch: the same bucket
name at a different branch endpoint is a different store. Supply the branch
endpoint itself, not an object URL. Provision the private bucket separately;
startup neither creates it nor changes its access policy.

These are Neon Object Storage credentials, separate from AWS host credentials.
The layer does not use the AWS default credential chain, instance roles or
ambient `AWS_*` settings. Keep credentials outside git and out of logs.
With `PATCHY_S3_BUCKET` set, incomplete S3 configuration fails startup instead of
falling back to disk or waiting for the first publish.

### The live content store suite

The opt-in contract suite uses the existing private `patchy-content` bucket on
the Neon spike project. Unlike the server, this test tier reads the spike file's
settings and maps them to the [server's dedicated S3 settings](#neon-object-storage):

| Live-suite setting      | Server setting                |
| ----------------------- | ----------------------------- |
| `NEON_BUCKET`           | `PATCHY_S3_BUCKET`            |
| `AWS_ENDPOINT_URL_S3`   | `PATCHY_S3_ENDPOINT`          |
| `AWS_REGION`            | `PATCHY_S3_REGION`            |
| `AWS_ACCESS_KEY_ID`     | `PATCHY_S3_ACCESS_KEY_ID`     |
| `AWS_SECRET_ACCESS_KEY` | `PATCHY_S3_SECRET_ACCESS_KEY` |

Keep the credentials in a private file outside the checkout, then run from the
repository root:

```sh
node --env-file=$HOME/.config/patchy-cloud/neon-spike.env node_modules/vitest/vitest.mjs run --config vitest.content-store-live.config.ts
```

With those five live-suite settings already exported, `pnpm test:content-store:live`
runs the same suite. That script does not load an env file. A file containing
only `PATCHY_S3_*` settings configures the server, not this live test tier.

Each run uses a unique object-key prefix and cleans up its own objects. It does
not create or delete the bucket or touch objects outside that prefix. The suite
is never part of `pnpm test` or `pnpm verify`. Ordinary local development uses
the filesystem; the offline storage contract runs against both the filesystem
and an isolated loopback HTTP fixture backed by a Map. The fixture implements only
PutObject, GetObject, DeleteObject, and paginated ListObjectsV2, including missing
keys and XML escaping. Both the contract and fault-injection tests use the real
S3 client over HTTP. The fixture does not verify signatures or emulate other S3
features; the live Neon suite verifies provider compatibility.

## The execution service

To run only the execution task from this checkout:

```sh
node --import tsx --conditions=development apps/server/src/exec.ts
```

The server image includes the same entrypoint as `bun dist/exec.js`; its default
command remains the host (`bun dist/start.js`).

It requires `EXECUTION_MANAGEMENT_SECRET`, `EXECUTION_CALLBACK_URLS` as a JSON
array of trusted host callback URLs, `EXECUTION_DEPLOYMENT_REVISION` and
`EXECUTION_TASK_ID`; the supervisor refuses a management request that names
another task. `EXECUTION_MANAGEMENT_PREVIOUS_SECRET` is optional during
rollout. The listener defaults to `127.0.0.1:8788`; set
`EXECUTION_MANAGEMENT_PORT=0` for an isolated smoke run and use its printed URL.
For deployment, `EXECUTION_MANAGEMENT_HOST` may name an RFC1918 or ULA interface
only with `EXECUTION_MANAGEMENT_PRIVATE_INTERFACE=true`; restrict it to the host
security group. Wildcard and public addresses are refused. No database, storage,
Clerk configuration or running dev instance is needed.

The supervisor reads execution operating limits from `PATCHY_LIMITS_JSON`.
It enforces `execution.probe.interval`, `execution.process.rss`,
`execution.process.idle`, `execution.process.load`, `execution.residency.processes`
and `execution.residency.bytes`; its report configuration hash covers these values.
The probe interval must be less than the six-second stall contract.
Defaults are 12 resident processes, 1.5 GiB aggregate RSS, a 512 MiB per-process
kill, ten minutes idle and a 250 ms probe. Each workerd runs V8 with its old
generation capped 192 MiB below the per-process kill (`--max-old-space-size`, 320
MiB at the default), and a process V8 aborts for heap ends as `memory`. A process
keeps the limit it started with, which its process event reports under
`execution.process.rss` with the revision it came from; a company override reaches
processes started after it. A new setting runs from 256 MiB to 2 GiB in whole MiB. A company override
stored outside that range before it existed is read clamped into it, with a warning in
the log; a stored in-range override that isn't a whole MiB applies unchanged, and the
heap cap rounds down, so its headroom holds. The units are binary: one GiB is
2^30 bytes and one MiB is 2^20 bytes. An unfinished initializer expires at
`execution.process.load`, 60 seconds from spawn, even when health probes succeed.
Its bind refusal and process-report end cause are `load_failed`. The six-second stall and one-second
post-deadline termination grace are release contracts. Linux uses `/proc` and
macOS uses `ps` for metering; other platforms refuse supervised execution.
Unexpected sampling failures kill only the affected resident with report end
cause `metering_failed`; other residents remain supervised. Execution tasks
(`dist/exec.js` and the local fleet's) keep one standby workerd started ahead of
the next bind. It counts toward aggregate RSS, not the process count, so a full
task runs 12 loaded versions and the standby; it is the first thing memory
pressure gives back. The watchdog checks it like an idle process and discards it,
without a report, when it exits or stops answering; a replacement follows at
least ten seconds later. Distinct child uids
require a privileged supervisor. Each resident scope kills and reaps its child
before removing the temporary configuration directory. Clean stops, watchdog
kills, child crashes and supervisor shutdown all close that scope.

The supervisor sends everything for its own workerd processes (binds, invokes,
health probes and the startup check) over `node:http` on loopback, a fresh
connection for each request, never pooled. Only the callbacks it forwards to the
host go through the runtime's fetch, which under Bun runs 256 requests at once in
a process and queues the rest (`BUN_CONFIG_MAX_HTTP_REQUESTS`, which production
leaves unset).

Invokes and forwarded callbacks share the count the runtime's fetch ran at once
when it carried every request the supervisor made: under Bun 256, or
`BUN_CONFIG_MAX_HTTP_REQUESTS` read as Bun reads it; under Node, whose fetch
queues nothing, no count. An invoke takes its place when its request is sent to
its process, after its attempt is registered with the watchdog, and keeps it
until its answer has been read. A callback takes its place after its body is
read and is then checked again, as on its arrival: one whose attempt has ended
or passed its deadline, or whose task was bound at a newer epoch while it waited,
is refused there, never forwarded, and gives the place straight back; one
forwarded to the host keeps it until the host's answer has been read. Past the
count each waits its turn, first come first served. While an attempt waits it
still counts as active, keeping its process from idle reaping and eviction, as it
did while it sat in fetch's queue. Binds, health probes and startup checks are
outside the count and never wait for it. The watchdog's deadline kill exempts
only attempts not yet sent: one still waiting
past its deadline ends nothing, and when its turn comes it is sent and the loader
answers it `deadline` without running the handler. A sent attempt past its
deadline still ends its process a second later, or a second after its sending if
it was sent late. Calls holding every place while their callbacks wait for one
end at their deadlines, as before; the process is no longer ended for it. Several
supervisors in one Bun process, as in the dev host, each have their own count,
and the host's other fetches share the runtime's queue with their callbacks.

So held callbacks can no longer get a healthy process ended as stalled, or ended
for a call it was never sent, through the runtime's shared fetch queue. CPU
contention, socket admission and memory can still affect a worker, and a burst of
requests to one now reaches its listen backlog as fresh connections. The startup
check reads the whole 2xx body within its five-second budget, where fetch
accepted the headers and cancelled the body. Fetch overrides, fetch-specific
logging and proxy settings no longer apply to worker traffic.
`bun --conditions=development scripts/dev/src/crowdedProbes.ts` fills the slots
with held callbacks past the stall window, fans one call out to 400 callbacks,
sends a burst of 352 invokes and a mixed load, queues a short call behind a full
count, stalls a process, and fails if a healthy process is ended or anything it
expects doesn't happen.

The local adapter runs its supervisor in the host process, reaching its
processes the same way; its callbacks share the host's fetch. Its aggregate RSS
ceiling counts only supervised workerd children, not PGlite, Vite, fixtures or
other host allocations. Dedicated fleet execution tasks include their host RSS.
The workerd process count, aggregate and per-process ceilings, and watchdog still
apply locally.

The private management wire is documented in `docs/API.md`. The host must persist
process reports before acknowledging them through `stats`. The supervisor has
no database and reports interrupted attempt identities without classifying commits.

### Exercising the fleet offline

An isolated host started as development can opt into
`EXECUTION_PROVIDER=local-fleet`. The default dev executor remains no-pool; Patchy
Cloud's entrypoint refuses the local task provider. Do not use a daily-driver
instance for fleet checks.

This path runs the same controller as the ECS provider, over the
platform database. Local hosts on one Linux machine share a durable task directory;
`flock` serializes launches, and detached task owners retain readiness, final process
reports and observed stop times independently of the host that launched them.
Each task still has a separate supervisor process. Children receive only local
management identity, a generated deployment secret, trusted callback URLs and the
host's `execution.process.load`, which no bind carries; not the host's database,
storage or login environment. A task keeps the checkout it
started from, so after an update a restarted host may reach an older supervisor:
its bind by hash is refused `invalid_request` before any effect, and the host sends
the bundle instead.

Set these for every local-fleet host:

- `EXECUTION_LOCAL_DIRECTORY`: the same private directory for hosts sharing one
  platform database. Use a different directory for a different database.
- `EXECUTION_CALLBACK_URLS`: a JSON array containing every host's trusted private
  callback URL, such as `["http://127.0.0.1:41001/callback","http://127.0.0.1:41002/callback"]`.
- `EXECUTION_CALLBACK_PORT`: that host's stable callback port, such as `41001`.
  Its URL must appear in the common allowlist. Keep the port stable across restarts.

Closing a host or provider scope does not stop shared tasks. Controller release
and drain operations stop them. Disposable tests own a
`LocalTaskProvider.resource({ callbackUrls })` scope or explicitly call
`LocalTaskProvider.cleanup(directory)` before removing their directory.
Hosts must share the local filesystem and process/network namespace. This provider
does not support cross-machine discovery; that belongs to the ECS provider.

The controller claims spare tasks, fences stopping bindings, drains retained
invocations and reconciles provider stop times. Its housekeeping lease is shared
by host replicas. `PATCHY_LIMITS_JSON` configures the registry's fleet budget,
full and small spare floors, housekeeping interval and lease. `PATCHY_REPLICA` identifies the host
and `PATCHY_DEPLOYMENT_REVISION` identifies the deployment; neither is a binding
epoch or process generation.

Registering a new host revision does not switch the fleet. The first deployment
warms and promotes automatically. Later rollouts call `stageDeployment(revision)`,
let housekeeping prepare spares, then call `promoteDeployment(revision)`.
Promotion returns false until the required warm capacity exists. Existing companies
move to ready replacement tasks incrementally, retaining admitted work on the old
binding. Rollback stages and promotes the earlier revision through the same operations.
No direct row edits are needed. `Fleet.promote` does both, polling until the spares
are warm; the image runs it as `bun dist/fleet.js promote <revision>`, which
production's [deploy workflow](#deploying) runs as a one-off host task.

The housekeeping lease renews during provider work, and a failing task does not
block unrelated reconciliation or replenishment. A lost activity database session
is replaced and its live locks restored, including for documents making no requests.
An omitted ECS task or a `MISSING` response is not proof that the task stopped.
The controller retains its durable allocation and budget until the provider
confirms a stop. Cold-start sizing uses `ready_at - requested_at`, so placement
and image-pull time count toward the spare target.

`packages/execution/src/Fleet.test.ts` covers controller transitions over Postgres.
Cases about controller state alone run over an in-memory task inventory that fences
binding epochs like the supervisor. Fencing, adoption, draining, final metering, the
physical task budget and one real watchdog kill run over real local tasks; the
breaker's other kills are synthetic reports through the same collection,
persistence and acknowledgement path.
Its lease and housekeeping cases use `TestClock` with an explicit renewal barrier:
the real SQL renewal must return and the next timer must be armed before time
advances again. A committed row alone does not prove that the renewal fiber has
resumed. These tests do not use wall-clock sleeps to race database I/O.
`LocalTaskProvider.test.ts` executes real workerd and verifies final process reports
survive task stop. The fleet case in `DevelopmentExecution.test.ts` opens a real
document stream through `starting` and `ready`, then exercises nested callbacks
and committed mutation-key replay. The ECS provider uses the same controller.

### ECS provider configuration

For a non-spike ECS deployment, select `EXECUTION_PROVIDER=ecs` and configure
`ECS_CLUSTER`, `ECS_REGION`, `EXECUTION_FLEET_ID`, JSON `ECS_EXEC_SUBNET_IDS`,
`ECS_EXEC_BOOTSTRAP_SECURITY_GROUP_ID`, and the exact revisioned
`ECS_EXEC_TASK_DEFINITION` ARN. Set `EXECUTION_DEPLOYMENT_REVISION` equal to
`PATCHY_DEPLOYMENT_REVISION`, `EXECUTION_MANAGEMENT_SECRET`, callback port/host
settings, and JSON `EXECUTION_CALLBACK_URLS`. The host adds its own listener to
that list; the deduplicated result must satisfy the private wire's 64-URL bound.
During rollout also supply `ECS_EXEC_PREVIOUS_TASK_DEFINITION`,
`EXECUTION_PREVIOUS_DEPLOYMENT_REVISION` and
`EXECUTION_MANAGEMENT_PREVIOUS_SECRET` together. Both definitions use one family.
After old hosts drain, deploy a sealing revision with the same current secret
and all three previous-revision settings removed; promote it and drain the
overlap revision before declaring the old secret retired.
The fleet id stays constant across releases; task ids and binding epochs do not.

A host that knows a task's ARN asks ECS about that task directly. Discovery and
launch checks describe the current listings and any known ARN for the requested
task. Only fleet reconciliation adds other remembered ARNs to cover omissions.
Each host keeps at most as many as the fleet could run in small boxes, even if it
never holds the housekeeping lease. Evicting a hint leaves the task's reservation
and budget in place.

A host asks ECS where a task is (`DescribeTasks`) once, then reuses its address
for `execution.endpoint.lifetime`, one minute by default. A stopped task's
address can go to a fresh task holding the same management secret, so the host
reuses addresses only for tasks running its own exec task definition, which pins
its release's image: their supervisors check the task id each request names and
refuse `wrong_task`. Older supervisors refuse that field, so tasks of other
definitions are resolved on every call. Any
failed request, and any ECS observation of the task stopped, forgets the address.
A request refused before it took effect (`unauthorized`, `invalid_request` or
`wrong_task`) is sent once more after resolving again; a transport failure never
is, because an invoke may have run. Version binds to tasks of the host's own
definition go by hash first, without the bundle's bytes; older supervisors refuse
that field too. A supervisor that doesn't hold the version refuses
`bundle_required` before any effect, and the host sends the bundle to the same
address, which stays cached.
In production `apps/infra` sets all of these; see [Production](#production).

## Production

Hosts, exec tasks and the promote task run on Bun, at the version the root
`package.json` pins (`"bun": "runtime:<version>"`), through `@effect/platform-node`'s
node:http compatibility. The CLI stays on Node.

Production runs on AWS in `us-east-1`, written as AWS CDK in `apps/infra`;
[ADR-0012](adr/ADR-0012-credential-free-execution-service.md#production-topology)
records the topology. Each environment has two stacks, `patchy-<environment>-base`
and `patchy-<environment>-app`. The CDK app takes every input from context, never
from the tree: `environment` and `alertEmails` always, and for the app stack
`revision`, `imageDigest`, `domain` and `certificateArn`; `apps/infra/src/main.ts`
lists them. `pnpm --filter @patchy/infra synth:example` synthesizes both offline.

The host secret, `patchy/<environment>/host`, is one JSON object a person fills
in. Its description lists the keys, and each becomes the host environment variable
it names. A deploy never writes it, and a host cannot start until every key is
present, so a release that adds a key needs it filled in first; an optional
setting such as `PATCHY_DEMO_LINK`, or the five `PATCHY_GITHUB_APP_*` keys of an environment without a [GitHub App](#github-app), is present and empty when unused. The
management secret, `patchy/<environment>/fleet-management`, is two slots,
`{"a": "…", "b": "…"}`. Slot `a` is generated once, `b` stays empty
until the first rotation, and each release reads one slot; only
[rotation](#rotating-the-management-secret)
changes it. Host logs go to `/patchy/<environment>/host` and exec logs to
`/patchy/<environment>/exec`, each kept 90 days.

Production caps `PATCHY_COMPANY_DB_MAX_BACKENDS` at 64 rather than the default
200: a rolling deploy runs up to four hosts, and four hosts at 64 plus their other
[connections](#running-the-server-by-hand) and the promote task's platform pool
use 326 of the Neon compute's 446 non-superuser connections. The rest covers
operator sessions and draining or stopping hosts, which may still hold
connections. Raise it together with the compute's connection ceiling.

Hosts and full company boxes each run at 1 vCPU and 2 GiB, and the hosts'
`PATCHY_LIMITS_JSON` gives the fleet a budget of 24 vCPU with a floor of three warm
full spares. [Small boxes](#small-boxes), half a vCPU for a one-member company, are
on, with their default floor of two small spares beside the three full ones.
With both pools at their floors, 20 vCPU are left for bound boxes: 20 companies on
full boxes, 40 on small boxes or a mix. The account's Fargate On-Demand vCPU quota
must cover the whole fleet budget, the four hosts of a rolling deploy and the
promote task: 24 + 4 + 1 = 29 vCPUs, inside the account's current 30. Fargate
refuses a launch past the quota, so raising the budget or a task's size needs the
quota raised first; the budget goes to 30 once it is.

Two monthly cost budgets in the base stack email the alert addresses when the
month's forecast passes their amount: `patchy-monthly` at $300 and
`patchy-monthly-600` at $600. Both count usage before credits, so while credits
pay the bill they warn about how fast the credits are spent; a budget that
counted credits would read $0 and never fire. Add another threshold as another
budget, not as a notification on an existing one: CloudFormation replaces a
budget to change its notifications, and the replacement collides with the
budget's unique name.

### Setting up production

An administrator did this once, for [#416](https://github.com/allisonmahmood/patchy-cloud/issues/416),
before the first release. It stays as the record of what production needs
outside the deploy workflow:

1. Bootstrap CDK in the account for `us-east-1`.
2. Deploy the base stack from the administrator's shell. It creates the deploy
   role the workflow assumes, and fails if the account already has a GitHub OIDC
   provider:

   ```sh
   pnpm --filter @patchy/infra exec cdk deploy patchy-production-base \
     -c environment=production -c alertEmails=<address>,<address>
   ```

3. Fill the host secret from a private file outside the checkout:
   `aws secretsmanager put-secret-value --secret-id patchy/production/host --secret-string file://<file>`.
4. In GitHub, create the `production` environment with a required reviewer,
   deployments limited to `main`, and three environment secrets: `AWS_ACCOUNT_ID`, `CERTIFICATE_ARN` and
   `ALERT_EMAILS` (comma-separated). None is secret; the repository's run logs are
   public, and only secrets are masked in them. Keep the repository's immutable
   OIDC subject on: the deploy role trusts only
   `repo:allisonmahmood@20662394/patchy-cloud@1347287974:environment:production`,
   so a token with the name-only subject cannot assume it.
5. Run the [deploy workflow](#deploying).
6. Point `cloud.patchyhq.com` at the app stack's `LoadBalancerDnsName` output with
   a CNAME. Keep the certificate's validation record: ACM renews the certificate
   only while it resolves.
7. Each alert address confirms its SNS subscription from AWS's email. A budget
   emails a newly added address only once it is verified in the account: AWS
   sends it a verification email whose link must be opened while signed in to
   the account, and one verification covers every budget. An address already
   verified in the account is active at once, and recipients added before AWS
   introduced verification keep receiving alerts unchanged. Check each budget's
   recipients in the Budgets console after a deploy adds one. The uptime alarm
   fires until the CNAME resolves.
8. Make the display font's bucket and put the file in it, as
   [The display font](#the-display-font) says. This came later, before the
   first release whose commit pins the font.

### The display font

Titles on Patchy's own pages are set in Cabinet Grotesk Extrabold: the official
`CabinetGrotesk-Extrabold.woff2` from Fontshare's Cabinet Grotesk package
(`Fonts/WEB/fonts/`), served byte for byte. The file isn't in the repository.
`packages/core/fonts/display-font.json` pins its name and SHA-256, and a private
bucket in the account, `patchy-fonts-<account id>`, holds it under that digest,
as `<sha256>/<file>`. A production release copies it into the server image, and
`cloud.patchyhq.com` serves it from its own origin at its digest URL, as it
serves Geist. Nothing else gets it: pull request images and CI never fetch it,
and the deploy job saves no artifact and no dependency cache. A build without
it, such as CI's or a local one, draws titles in Geist and declares no face.

A deploy fetches the file before it records or deploys anything, and checks its
bytes against the pin. A missing object, a run that can't read it or other bytes
stop the run there, so no release quietly draws titles in Geist. The image build
checks the bytes again, and the server refuses to start with a font file whose
bytes aren't the ones its URL names. A commit from before the font pins none, so
a rollback to one builds as it always did; a rollback to a later one fetches the
bytes its commit pins, so its image matches the one in ECR. Never delete or
replace an object: a rollback needs those bytes. A new version of the font goes
in beside the old one, under its own digest.

The bucket is made by hand, not by a stack. The image is built before the base
stack deploys, and the base stack deploys from each release's own commit, so a
bucket it made wouldn't exist for the first release that needs the font, and a
rollback past it would take the bucket out of the stack. No stack owns it, so no
stack update or deletion touches it. It blocks all public access, keeps every
version of an object and refuses requests without TLS. Only the deploy role is
granted anything, and only reading objects; administrators reach it through
their own access.

Set it up once, with administrator credentials, from a checkout whose commit
pins the font, before deploying such a commit:

```sh
digest=$(jq -r .sha256 packages/core/fonts/display-font.json)
account=$(aws sts get-caller-identity --query Account --output text)
bucket=patchy-fonts-$account
aws s3api create-bucket --bucket "$bucket" --region us-east-1
aws s3api put-public-access-block --bucket "$bucket" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket "$bucket" --versioning-configuration Status=Enabled
aws s3api put-bucket-policy --bucket "$bucket" --policy "$(jq -n --arg bucket "$bucket" \
  --arg role "arn:aws:iam::$account:role/patchy-production-deploy" '{
    Version: "2012-10-17",
    Statement: [
      {Sid: "DeployReads", Effect: "Allow", Principal: {AWS: $role},
       Action: "s3:GetObject", Resource: "arn:aws:s3:::\($bucket)/*"},
      {Sid: "TlsOnly", Effect: "Deny", Principal: "*", Action: "s3:*",
       Resource: ["arn:aws:s3:::\($bucket)", "arn:aws:s3:::\($bucket)/*"],
       Condition: {Bool: {"aws:SecureTransport": "false"}}}
    ]}')"
```

Then put the file in, from a scratch directory outside the checkout, uploading
only when its bytes are the pinned ones:

```sh
cd "$(mktemp -d)"
curl -fsSL -o cabinet-grotesk.zip https://api.fontshare.com/v2/fonts/download/cabinet-grotesk
unzip -jq cabinet-grotesk.zip '*/Fonts/WEB/fonts/CabinetGrotesk-Extrabold.woff2'
echo "$digest  CabinetGrotesk-Extrabold.woff2" | sha256sum --check &&
  aws s3 cp CabinetGrotesk-Extrabold.woff2 "s3://$bucket/$digest/CabinetGrotesk-Extrabold.woff2"
```

A failed check means Fontshare's package has moved on: the pinned bytes are the
ones already in the bucket, and a new version is a change to the pin with its
own upload. [Development](DEVELOPMENT.md#titles-typeface) says how an administrator
puts the file in a local checkout.

### Deploying

Every release goes through the Deploy workflow, `.github/workflows/deploy.yml`,
and nothing else deploys: run it on `main` from the Actions tab and approve it in
the `production` environment. Nobody deploys from a laptop. Before the run, the
release gets its What's new entry and `patchy` version, landed on `main`, and
one line saying where a rollback would go: the live commit, or the `one-way` PR
that blocks going back (`AGENTS.md` › Deploying). The run's `revision` is the
commit that line was reviewed against, so nothing merged later ships with it.
For the new What's new commit only, set `publish_self_hosted=true` and give
the full SHA of the current main head. Leave it off for all other deploys,
including rollbacks and rotations. See [Publishing the image](#publishing-the-image).
One run goes at a time; a second waits. A run checks the commit is on `main` and
reads the Node its `scripts/build-server-image.mjs` requires, stopping before it
records anything if it can't, then:

1. assumes the deploy role through GitHub's OIDC provider;
2. stops any promote task a cancelled run left behind;
3. fetches the [display font](#the-display-font) the commit pins and checks its
   bytes, stopping the run before it records or deploys anything otherwise;
4. decides, from the release record below, the secret slot the release reads and
   the release it rolls out beside, and records it as pending;
5. builds the reproducible server image from the commit, as `server-image.yml` does,
   with the display font beside the committed fonts, on that Node, since the
   image records it;
6. deploys the base stack;
7. pushes the image to ECR with `crane`, tagged with the commit;
8. deploys the app stack, pinned to the image digest, with the promoted release
   as its previous revision. CloudFormation waits for ECS to settle. A host that
   cannot start trips the circuit breaker: the service rolls back and the stack
   update fails and rolls back, before any promotion;
9. promotes the fleet with `bun dist/fleet.js promote <revision>`, run once as a
   task from the host task definition, and records the release as promoted. The
   command is the `fleetCommand` the image build recorded, so a release from
   before the move to Bun promotes with its own `node`. The promotion waits up to
   five minutes for the new hosts to warm their spares;
10. confirms the service's primary deployment is on the new task definition.

A release's deployment revision is its commit, and `/healthz/deep` names it.
Promotion waits for ECS on purpose: promoting first would leave a staged revision
with no hosts if the rollout failed. Until promotion the fleet still replenishes
the promoted revision's spares, which is why the new hosts carry its revision,
exec task definition and secret as the previous settings in
[ECS provider configuration](#ecs-provider-configuration). Between the old hosts
draining and promotion nothing replenishes spares; the existing spares cover
that window.

The workflow keeps a record in the SSM parameter
`/patchy/production/promoted-release`, and nothing else writes it: the promoted
release and, while one is unfinished, the release being promoted, each with the
secret slot it reads and the previous release it was deployed beside. A release
is pending from before anything deploys (a first release's hosts even promote
themselves) until its promotion, and the previous settings come from the record,
never from what is deployed: a run that deployed hosts but did not promote leaves
the fleet on the release before it. A re-run reuses its release's recorded
settings.

If a run fails, times out or is cancelled after recording its release, the
release stays pending, and the workflow refuses any other release until it is
settled: re-run the failed run, whose finished stack deploys are then no-ops and
whose promote step tries again (it returns at once if the promotion did happen),
or [roll back](#rolling-back) to the promoted release. Promotion needs three ready full spares of
the new revision within the fleet budget of 24 vCPU; a staged revision warms no
small spares. A fleet whose bound tasks
and old spares already fill the budget cannot warm them until companies go idle
or [its surplus spares are freed](#freeing-budget-for-a-promotion).

The run's log is public. The workflow masks the account id, certificate and alert
addresses, keeps stack outputs and resource ids out of it, and leaves the promote
task's own output in CloudWatch.

### Rolling back

Start a run with `revision` set to the earlier commit's full sha, which must be
on `main`, or re-run the plain release run that released it. To settle an
unfinished promotion by going back, re-run the run that released the promoted
revision; a re-run keeps its revision, including a rotation step's suffix, and
its recorded settings. Once a later release is promoted, re-running an overlap or
seal run is refused; start a new run on its commit instead. The
build is reproducible, so it produces the image ECR already holds for that
commit; the run fails if the digests differ. The app stack returns to that
release, and promotion stages and promotes its revision. Its task sizes, fleet
budget and spare floor come back with it, and its promotion needs its floor of
ready spares inside its own budget. Every live task counts against that budget:
bound boxes, draining tasks and the newer release's spares (housekeeping trims
surplus current-revision spares above the active host's target after
`execution.pool.wait`, never trimming below that target). Going back to a smaller
budget can therefore stall promotion with no company bound; when it does,
[free budget for the promotion](#freeing-budget-for-a-promotion).

Rolling back to any release that has [small boxes](#small-boxes) is safe with them
on or off. To roll back further, run `small-boxes off` first and wait until
`small-boxes status` shows no small task and no unverified small task that is not
stopped, starting and stopping included: an earlier release hands out spares
without looking at their size and counts tasks rather than vCPU. A row that never
resolves blocks that rollback; fix forward instead, never edit the row.

With Models on, roll back no further than the release that brought hosted model
calls and the refusals above (#1493): it is the oldest release Models may be on
with, since an earlier execution task holds no model call to a permit and an
earlier host reads a call's whole body before refusing it. To go back past it,
switch Models off first, then roll back as above.

Migrations do not roll back. Each release must work against the schema the next
one leaves, so roll back only to a release that accepts the current schema. It
must also skip the rows a later release writes: connection and call-log readers
filter to the integrations and credential kinds their release knows, so
connections of unknown integrations and calls of unknown credential kinds stay
hidden after a rollback. A patch whose current version declares a later
integration still needs that release to serve or roll back, so recovering it
means rolling forward. Handler descriptors are read before any CLI writes them:
descriptions, read-only actions and agent tools reached the readers and their
rules a release ahead of the CLI, so a rollback lands on a release that reads
every published patch and still refuses a read-only action's writes and a page's
call to an agent tool.

A rollback across the move from Node to Bun works the same way. Each release's
task definitions name its own runtime, and the deploy promotes with the command
its image records. A host no longer overrides an exec task's command, so it
starts an older release's spares with that release's `node`. The other way
round, an older host starts exec tasks with `node dist/exec.js`, and in the Bun
image `node` falls back to Bun. Credentials sealed on either runtime open on the
other.

CI's `rollback-rehearsal` tries the first of these before a migration merges. On
a pull request that changes a capability's `src/migrations.ts`, the handler
descriptor schemas or the CLI code that writes descriptors, the live release,
the commit `/healthz/deep` names, starts a fresh dev-runner instance, migrates
and seeds the brightline scenario; the PR's server starts on that data and
migrates it; then the live release's server starts on it again, and the PR's
once more. Those three swap only the server build and seed nothing, so rows stay
as the migration left them. Each build's server runs on the runtime its server
package's `start` script names, as production would run it.
After each start it exercises the deep health check, that build's CLI (whoami,
list and a publish) and, in Chromium, the portal and every scenario patch, whose
live queries must deliver again as they did for the live release and whose
sample data must still show; meanwhile the server must log no failed request,
call or live query. Once the PR's CLI writes read-only actions, the PR's first
step also publishes a tier 2 patch with one that forces a write and, once its build
makes them, an agent tool; the live release must then serve that patch, refuse
the write and refuse the page's call to the agent tool. The PR's first step also
connects agents for the publisher and two members. The live release then ends
credentials as people do: the publisher deactivates and reactivates one member,
and the other presses Disconnect everything with a device login approved and not
yet collected. Back at the PR, both members' agent connections must be dead, the
publisher's alive, and the device login must mint nothing, so a rollback can't
bring a credential back. A failure names its step. A failure caused by another
unreleased migration on `main` is real too, since the next release carries it.
While a Deploy run is unfinished, or the one updated last did not succeed, the
live commit is uncertain, by the same rule a deploy pins it with (AGENTS.md ›
Deploying), and the check fails until it settles.

A pass means the exercised paths survived, not that every rollback works. The
rehearsal runs the dev runner's local storage and execution, not Object Storage
or the fleet, and reaches only what the brightline scenario and its patches use.
A change that writes a new shape without a migration is not rehearsed at all;
the PR's Release impact answers
([#788](https://github.com/allisonmahmood/patchy-cloud/issues/788)) cover it.

#### Freeing budget for a promotion

Releases before the full-vCPU fleet have a budget of 15 tasks and a floor of two
spares, so a rollback to one is where this bites, but any promotion can stall
the same way: every live task counts against the staged release's budget, and
housekeeping never trims the current revision's spares below the active host's
target. The run's promote step
fails after five minutes, and the promote task's log says `Deployment revision
<sha> did not reach <n> ready spares in time; it stays staged.` The budget counts
vCPU in CPU units, 1024 to a vCPU: each task its own `cpu`, and one never verified
at readiness (`ready_at` null) a full 1024. The floor counts full spares only. With
every box full, as it is once small boxes are off and their tasks have stopped,
vCPU and tasks are the same count, so this also serves a rollback to a release
from before box sizes, whose budget counts tasks. Count on the platform database,
with the staged release's budget and floor for `<budget>` and `<floor>`:

```sql
SELECT r.current_revision, r.staged_revision,
  COALESCE(sum(CASE WHEN t.ready_at IS NULL THEN 1024 ELSE t.cpu END)
    FILTER (WHERE t.state <> 'stopped'), 0) / 1024.0 AS charged_vcpu,
  count(*) FILTER (WHERE t.state = 'stopping') AS stopping,
  count(*) FILTER (WHERE t.state = 'spare'
    AND t.deployment_revision = r.current_revision) AS current_spares,
  count(*) FILTER (WHERE t.state IN ('starting', 'spare') AND t.cpu >= 1024
    AND t.deployment_revision = r.staged_revision) AS staged_spares,
  greatest(0, COALESCE(sum(CASE WHEN t.ready_at IS NULL THEN 1024 ELSE t.cpu END)
      FILTER (WHERE t.state <> 'stopped'), 0) / 1024.0
    + greatest(0, <floor> - count(*) FILTER (WHERE t.state IN ('starting', 'spare')
      AND t.cpu >= 1024 AND t.deployment_revision = r.staged_revision))
    - <budget>) AS stops_vcpu
FROM execution_rollout r LEFT JOIN execution_tasks t ON true
GROUP BY r.current_revision, r.staged_revision;
```

`stops_vcpu` is how much vCPU must go before the staged revision can reach its
floor. It counts every task not yet `stopped`, of either revision and `stopping`
ones included, as the budget does, so it covers a fleet already over the staged
budget, and it credits the staged revision's full spares, starting ones included,
each of which needs a full vCPU. A `stopping` task stays charged until ECS confirms
its stop; when `stopping` is above zero, let a pass or two confirm those stops and
count again before fencing more. When `stops_vcpu` is zero, the next housekeeping
passes warm the staged spares on their own.

Otherwise fence the current revision's spares, newest first, since a company's
first open claims the oldest, until their CPU covers `stops_vcpu`. A small spare
frees half a vCPU, a full one a whole vCPU. The running sum orders by request time
and then task id, one row at a time, so spares requested at the same moment are
still taken one by one:

```sql
WITH ranked AS (
  SELECT task_id, cpu, sum(cpu) OVER (ORDER BY requested_at DESC, task_id
    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS freed
  FROM execution_tasks
  WHERE state = 'spare'
    AND deployment_revision = (SELECT current_revision FROM execution_rollout)
), picked AS (
  SELECT t.task_id FROM execution_tasks t JOIN ranked USING (task_id)
  WHERE ranked.freed - ranked.cpu < <stops_vcpu> * 1024
  FOR UPDATE OF t SKIP LOCKED
)
UPDATE execution_tasks t SET state = 'stopping'
FROM picked WHERE t.task_id = picked.task_id AND t.state = 'spare'
RETURNING t.task_id;
```

This is the fence the controller itself puts on a spare before stopping it, and
the one row change this runbook makes. It locks each spare it takes and skips any
a claim holds, and a claim skips a spare it holds, so it never takes a company's
box and a company never gets a fenced spare. On its next pass housekeeping stops
each `stopping` task through ECS and marks it `stopped`, which frees its slot.
The pass after reserves the staged revision's spares, which are replenished
before the current revision's.

If the current revision's spares cannot cover `stops_vcpu`, fence them all: the rest of the room
comes only from bound companies going idle, whose boxes turn `stopping` and then
`stopped` on release. Claims and releases move the counts, so count again after
each round. When `staged_spares` reaches the floor, re-run the failed run; its
stack deploys are no-ops and its promote step promotes. The superseded
revision's remaining spares then drain on their own.

### Restoring data

Neon holds the platform database and one database per company on the production
branch, with the Object Storage bucket beside them
([#492](https://github.com/allisonmahmood/patchy-cloud/issues/492)). Neon's branch
restore moves every database on the branch to a point in its history window
together, so placements and company data stay consistent. It does not restore
Object Storage, which is not part of the database timeline
([Neon: branch restore](https://neon.com/docs/postgres/backup-restore/branch-restore)).
Never repair rows by hand.

1. Make sure no deploy run is in progress. With administrator credentials, take
   every host and exec task down and wait until each has stopped, hosts first so
   none launches another exec task:

   ```sh
   tasks() { for status in RUNNING STOPPED; do
     aws ecs list-tasks --cluster patchy-production --family "$1" --desired-status $status \
       --query taskArns --output text; done; }
   hosts=$(tasks patchy-production-host)
   aws ecs update-service --cluster patchy-production --service patchy-production-host \
     --desired-count 0 > /dev/null
   [ -z "$hosts" ] || aws ecs wait tasks-stopped --cluster patchy-production --tasks $hosts
   execs=$(tasks patchy-production-exec)
   for task in $execs; do
     aws ecs stop-task --cluster patchy-production --task "$task" --reason restore > /dev/null
   done
   [ -z "$execs" ] || aws ecs wait tasks-stopped --cluster patchy-production --tasks $execs
   ```

2. Restore the production branch to the chosen time. Neon keeps the state it
   replaces as a branch named `<branch>_old_<timestamp>`. To look first, create a
   branch at that time instead and point a disposable server at it.
3. Set the desired count back to 2 within the hour, and wait for `/healthz/deep`.
   The hosts reconcile the restored fleet rows against ECS, which reports a
   stopped task for about an hour. A row naming a task ECS has forgotten keeps
   its share of the fleet budget: the controller never takes a missing task as
   stopped, and no operation clears such rows yet. A restore to a point well
   before the last fleet change can therefore leave part of the budget held.
4. Check the content store. Patch versions and files are objects that rows name
   by key, and the restore brings back no object deleted since the restore point.
   A deleted patch's version objects go 30 days after its deletion, and a replaced
   or deleted file's object a day after the orphan sweep finds it, so rows from
   before such a removal name bytes that are gone. Objects written after the
   restore point are strays. Open a few restored patches, including one with
   files, before telling anyone it is back.
5. Rerun the deploy workflow on the running commit. The restored rollout state
   may name an older revision; the promote step returns the fleet to the running
   one. Until it does, the hosts cannot launch spares of that older revision,
   so restore the database to a point after the last promotion where you can.

Keep every credential key retired within the history window in
`PATCHY_CREDENTIAL_KEYS`. A restored connection may still be encrypted with it,
and the server cannot decrypt a row whose key id the keyring lacks.

### Rotating the management secret

Rotate when there is a reason: a suspected compromise, someone with access
leaving, or a calendar date. The secret has two slots, and the record names the
one the promoted release reads; the other is idle. Rotation writes the new
secret into the idle slot, where no running host looks, then takes two deploys,
as the spike's rollout and seal did. The overlap deploy's hosts read the new slot
and still reach the promoted release's tasks through the old one. The sealing
deploy reads only the new slot. Each gets a revision of its own,
`<commit>-overlap-<run>` and `<commit>-seal-<run>`, so the fleet replaces every
exec task that knew the old secret; the commit can stay the same. Later releases
keep the new slot.

1. With administrator credentials, find the promoted release's slot and write a
   new secret (`openssl rand -hex 32` makes one) into the other slot of
   `patchy/production/fleet-management`, leaving the promoted slot as it is:

   ```sh
   aws ssm get-parameter --name /patchy/production/promoted-release \
     --query Parameter.Value --output text | jq -r .promoted.slot
   ```

2. Run the workflow with `rotation` set to `overlap`. If the run fails, re-run
   it, or [roll back](#rolling-back) to the promoted release; either way both
   slots stay readable, so the secret needs no change. A run that failed before
   recording its release, such as at sign-in, deployed nothing, and its re-run is
   refused: start a new run instead. Once the overlap is
   promoted, the rotation is under way until the seal: the workflow then accepts
   only a seal run, or an overlap run, which undoes the rotation on whatever
   commit you choose, because the old slot's exec tasks are still draining.
3. Wait until no exec task of the revision you rotated away from is running. Once
   the overlap is promoted, the record names it as `promoted.previous.revision`:

   ```sh
   aws ecs list-tasks --cluster patchy-production --family patchy-production-exec \
     --query taskArns --output text |
     xargs -r aws ecs describe-tasks --cluster patchy-production --include TAGS --tasks |
     jq -r --arg revision "<revision>" '.tasks[]
       | select(any((.tags // [])[]; .key == "patchy:deployment-revision" and .value == $revision))
       | .taskArn'
   ```

4. Run the workflow with `rotation` set to `seal`.
5. Wait, as in step 3, until no exec task of the overlap revision, now the
   record's `promoted.previous.revision`, is running. The old secret now opens
   nothing; rotation is complete only now.
6. Remove the old slot's value from the secret. No release reads it any more, and
   the next rotation writes a new one there.

### Small boxes

A company with exactly one active member can run on a small box: the exec task
definition launched at half a vCPU (512 CPU units) with the same 2 GiB, released
ten minutes after its last tab lets go (`execution.company.smallIdle`) rather than
thirty. A full launch sends the request it always has; a small one adds only the
task-level `cpu` and `memory` overrides. One switch, the `small_boxes` flag on the
platform database's `execution_rollout` row, turns this on for every host at once,
whatever release it runs, with no deploy. Production has had it on since
2026-11-29, and a release keeps whatever it is set to; a newly initialized fleet
starts with it off. While it is off, every claim is
full, the small spare target is zero, a wait recorded small counts as full demand,
ready small spares are trimmed as surplus, and small tasks still starting are
drained.

The migration that adds box sizes takes `execution_rollout`, `execution_tasks` and
`execution_pool_waits`' locks up front, never waiting on one while it holds another,
so it cannot deadlock with the previous release's hosts; if they stay busy for ten
seconds it fails with `The execution fleet tables stayed busy`, applying nothing,
and the deploy is run again.

A claim counts the company's active members under its claim lock, then reads the
switch and the current revision in the one statement that picks and binds its
spare, taking no lock on the rollout row, so a flip or a promotion never waits for
a claim. With it on, exactly one member is small, anything else full. A team never
takes a small spare, and a one-member company takes a ready full spare when no
small one is ready, keeping the thirty-minute tail on that box. The current
revision keeps `execution.pool.smallSpares` small spares (two) beside the full
floor; they are reserved only when no full deficit was refused for budget in that
pass, and none is ever stopped to make room for a full one. Small spares of any
other revision, a staged one included, are drained. A task the provider reports at
a size other than it asked for is recorded at the size it runs at, and the error
log says `Execution task started at a size other than it asked for`; one that asked
for a small box is admitted only while the switch is on and its revision is
current, whatever size it came up at.

`bun dist/fleet.js small-boxes on|off|status` changes the switch, as controller code,
never a row edit, and prints the status; `status` only prints it. The status comes
from one database snapshot: the switch, ready small tasks not stopped by state, and
every task never admitted at readiness and not stopped that asked for a small box
or was seen running at one, marked when nothing was ever launched for it. Turning it on or off changes
the next claim of each company, never a live binding: after `off`, small bindings
keep their box until their tail ends. Run it only with Allison's go, as a one-off
task from the live host task definition, as the deploy runs promote:

```sh
mode=status   # on, off or status
out() { aws cloudformation describe-stacks --stack-name patchy-production-app \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
task=$(aws ecs run-task --cluster patchy-production --task-definition "$(out HostTaskDefinitionArn)" \
  --launch-type FARGATE --count 1 --started-by small-boxes \
  --overrides "{\"containerOverrides\":[{\"name\":\"host\",\"command\":[\"bun\",\"dist/fleet.js\",\"small-boxes\",\"$mode\"]}]}" \
  --network-configuration "awsvpcConfiguration={subnets=[$(out HostSubnetIds)],securityGroups=[$(out HostSecurityGroupId)],assignPublicIp=ENABLED}" \
  --query 'tasks[0].taskArn' --output text)
[[ "$task" == arn:* ]] || { echo "The small-boxes task did not start."; exit 1; }
aws ecs wait tasks-stopped --cluster patchy-production --tasks "$task"
```

Its output is in `/patchy/production/host`, stream `host/host/<task id>`. On a local
instance, run it from the checkout with the instance's env loaded:
`(set -a; . .local/dev/env; set +a; pnpm exec bun --conditions=development apps/server/src/fleet.ts small-boxes status)`.

After `off`, housekeeping trims small spares after `execution.pool.wait` and drains
small tasks still starting. A drain completes only on evidence: ECS reports the task
stopped, or the row asked for a small box and certainly launched nothing. The row
records that: the controller reserved it as a small box, and ECS refused every launch attempt since
outright, answering and creating nothing on the SDK's only try. Any other outcome
of an attempt, such as a lost reply, leaves the row uncertain for good, and so does
ECS showing its task: a task ECS lists is stopped through ECS whatever the row says.
A full box's drain completes only when ECS reports its task stopped.

A drain ECS cannot resolve stays `stopping` and keeps a full vCPU of the budget,
pass after pass, and status lists it. It completes when ECS reports the task
stopped. An operator who finds its ECS task by the `patchy:execution-task` tag
stops it there, and the next pass marks the row `stopped`. A row that never
resolves blocks rolling back past small boxes: fix forward instead, and never edit
the row.

### Sharing existing tables

Tables and file stores are shared by default
([#1259](https://github.com/allisonmahmood/patchy-cloud/issues/1259)): a publish
shares every one it defines unless its definition says `shared: false`. Those
provisioned before that release keep the flag their last publish wrote, which was
unshared unless the config said `shared: true`, so a one-time flip shares them. It
runs only with Allison's go, after that release's deploy run has succeeded and
`/healthz/deep` names it, never as part of the Deploy workflow.

`bun dist/fleet.js share-by-default` walks every ready company database, then
re-checks `listReady` for any company database that finished provisioning during
the pass. For each patch with inventory (including retired and soft-deleted
patches, whose shared reads still enforce liveness), it skips one whose platform
row is gone, leaving it to the reclamation sweep. Otherwise it locks the
platform row, reads the patch's retained versions newest first, takes the
company patch lock and shares each table and store that is unshared unless the
newest retained version that defines it says `shared: false`; a table or store
no retained version defines, such as one a failed publish left, is shared too.
It only ever turns sharing on. A flag already on whose newest defining version
says `shared: false`, left by a publish whose company provisioning committed but
whose platform commit failed, stays on, since consumers may already read it, and
is listed. Each change advances the resource's revision and the patch's schema
revision and wakes its live queries on every host. Each patch commits on its
own. It then re-enumerates the company's inventoried patches, checks every one
again and fails if anything meant to be shared is still unshared. A `Busy` pool
registry waits and retries for up to 90 seconds per company so runs over more
than 100 ready company databases finish; a failing company is logged and skipped
so the remaining companies still flip, and the command exits nonzero at the end
if any company failed. It prints,
per company, how many patches it checked, how many tables and stores it shared
and how many patches it skipped, and each resource it left shared.

Run it as a one-off task from the live host task definition, as the deploy runs
promote, so the database settings never leave the task definition:

```sh
out() { aws cloudformation describe-stacks --stack-name patchy-production-app \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
task=$(aws ecs run-task --cluster patchy-production --task-definition "$(out HostTaskDefinitionArn)" \
  --launch-type FARGATE --count 1 --started-by share-by-default \
  --overrides '{"containerOverrides":[{"name":"host","command":["bun","dist/fleet.js","share-by-default"]}]}' \
  --network-configuration "awsvpcConfiguration={subnets=[$(out HostSubnetIds)],securityGroups=[$(out HostSecurityGroupId)],assignPublicIp=ENABLED}" \
  --query 'tasks[0].taskArn' --output text)
[[ "$task" == arn:* ]] || { echo "The share-by-default task did not start."; exit 1; }
aws ecs wait tasks-stopped --cluster patchy-production --tasks "$task"
code=$(aws ecs describe-tasks --cluster patchy-production --tasks "$task" \
  --query 'tasks[0].containers[0].exitCode' --output text)
[[ "$code" == 0 ]] || { echo "share-by-default failed ($code); see host/host/${task##*/} in /patchy/production/host."; exit 1; }
```

Its output is in `/patchy/production/host`, stream `host/host/<task id>`. A run that
fails partway has shared the patches before the failure; run it again. A rerun
writes nothing, keeps every revision and wakes nothing, while config is sharing's
only writer. The patch settings' sharing switch
([#1261](https://github.com/allisonmahmood/patchy-cloud/issues/1261)) deletes the
command before settings can opt anything out. On a local instance, run it from
the checkout with the instance's env loaded:
`(set -a; . .local/dev/env; set +a; pnpm exec bun --conditions=development apps/server/src/fleet.ts share-by-default)`.

## Deploying only the tier 2 spike

The ECS provider, reproducible host/exec image and guarded spike deploy script
are built, and role-only Fargate acceptance passed on
[#406](https://github.com/allisonmahmood/patchy-cloud/issues/406). The spike runs on
its own hand-built stack; it is not [Production](#production).

`scripts/tier2-spike.mjs` reads its allowlist only from the existing private
files below. It does not accept account, caller, region or project overrides
from command-line arguments or the ambient environment.

| Private file                            | Required identity fields                                                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.config/patchy-cloud/aws-spike.env`  | `AWS_ACCOUNT_ID` is the approved account; `SPIKE_IAM_USER` is the approved IAM user name, not an ARN. Together they specify the exact expected caller ARN, `arn:aws:iam::<account>:user/<user>`. |
| `~/.config/patchy-cloud/neon-spike.env` | `NEON_PROJECT_ID` is the approved disposable project.                                                                                                                                            |

Keep these files private and outside git. The AWS file also supplies the
deployer's credentials and spike resource IDs; the Neon file supplies database,
API and storage credentials. Missing or malformed identity fields fail closed.
The script requires the exact STS account and caller, fixes AWS to `us-east-1`,
and checks AWS resource ownership and tags before mutation. It resolves the
configured project's database endpoint, branch storage endpoint and bucket
through the Neon API, checking the project ID and `aws-us-east-1` region.
It never uses the production Azure group. The initial stack must have no
running tasks or services.

Build on Linux x64 with Node 24.22.3, pnpm 12.24.0, GNU tar and crane v0.22.1:

```sh
pnpm install --frozen-lockfile
node scripts/build-server-image.mjs --output .local/server-image.tar --tag patchy-server:spike
node scripts/tier2-spike.mjs status
node scripts/tier2-spike.mjs up .local/server-image.tar
```

The image builds on a digest-pinned Node and runs on Bun, from the digest-pinned
`oven/bun` slim image, and normalizes archive metadata. The build refuses a runner
whose tag names another Bun than the root `package.json` pins, or whose `bun`
binary differs from the lockfile's, the one CI tests on.
`.github/workflows/server-image.yml` builds it twice and compares the archives,
then runs it with `scripts/server-image-smoke.mjs`.
The default command is `bun dist/start.js`, as user `bun` (uid 1000); exec tasks
override it with `bun dist/exec.js`. The smoke's hosts run `bun dist/development.js`,
since Patchy Cloud's entrypoint refuses their local tasks and plain-HTTP origin. Only the supervisor runs as root, retaining the
capabilities needed to chown temporary files, switch child uid/gid, sample and
kill children. Workerd children have distinct unprivileged uids and empty
environments. The execution package's build bundles their loader worker into
`dist/loader.js`, so the image carries no bundler and a task's first process
starts as fast as any other. Neither image assembly nor CI publishes or deploys
to production.
Exec task definitions must declare a root supervisor user explicitly, such as
`user: "0"`. The ECS provider rejects a missing user or a non-root user rather
than relying on the image's default user.

The spike starts two hosts behind the existing ALB and registers an exec task
definition at 512 CPU units and 2048 MiB. There is no exec service or desired
count. The controller launches tagged tasks in the private subnet, with no
public IP, task role, environment file or secret reference. The task-execution
role only lets Fargate pull the image and ship logs. The bootstrap security
group stays attached, permitting the ECR/log endpoints, S3 image layers and
the hosts' private callback port. The sealed comparison group still cannot
pull an image; it is not attached after startup.

Host port 8080 is the ALB target. Exec management port 8788 accepts only the
host security group; host callback port 8789 accepts only exec. Neither private
listener is an ALB route. `EXECUTION_MANAGEMENT_HOST=auto` and
`EXECUTION_CALLBACK_HOST=auto` resolve exactly one private task IPv4 address;
they require the corresponding `*_PRIVATE_INTERFACE=true` opt-in.

The deploy snapshots ALB and security-group settings in mode-0600
`.local/tier2-spike/state.json`. It enables HTTP/2, the 90-second deregistration
delay, and the load balancer's one-day cookie stickiness (`AWSALB`), as production
does: subscription control POSTs must reach the replica holding the document
stream. The spike certificate is self-signed; only acceptance
clients against this ALB may ignore its certificate error.

Hosts and the disposable promotion task use only the existing
`patchy-tier2-spike-host-task` role named by `SPIKE_HOST_TASK_ROLE_ARN` in the
private AWS file. The script requires its exact ARN in the approved account.
The AWS SDK obtains temporary credentials from the ECS task credential endpoint.
The deployer's `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and session tokens
are never added to host task definitions; there is no fallback to IAM user
credentials. Neon storage credentials use the separate `PATCHY_S3_*` settings
and are not part of the AWS credential chain. Exec tasks have no task role.

An operator authorized to manage the existing host role must inspect its trust
and permission policies before deployment and add missing fleet permissions.
Do not assume the disposable deployer can inspect or change IAM policies.
The deployer does not create roles or manage policies. Its local preflight
rejects a different host role, credential overrides and environment files before
host registration, and checks a stored host definition before promotion.
This does not prove the role has the required IAM permissions. If the role
still has no fleet policy, provision that policy before running `up`; do not
forward user keys to work around an authorization failure.
The [role-only acceptance on #406](https://github.com/allisonmahmood/patchy-cloud/issues/406#issuecomment-5920910104)
verified temporary credentials from this role, warm-spare launch, idle task stop,
promotion and secret retirement without static AWS keys on hosts. The initial
`ecs:ListTasks` denial was resolved by an operator granting the policy below;
the deployer made no IAM policy changes.

The provider needs the following host-role permissions. Substitute the approved
account and cluster name from the private AWS file. `<cluster-arn>` is the full
ARN of `SPIKE_ECS_CLUSTER`; `<task-arns>` means
`arn:aws:ecs:us-east-1:<account>:task/<cluster-name>/*`.

| IAM action                   | Resource and restriction                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ecs:DescribeTaskDefinition` | `*`. AWS does not support resource-level permissions for this action.                                                                                                     |
| `ecs:ListTasks`              | `*`, with `ArnEquals` on `ecs:cluster` set to `<cluster-arn>`. The provider lists running and stopped Fargate tasks without a container-instance target.                  |
| `ecs:DescribeTasks`          | `<task-arns>`, with the approved `ecs:cluster` condition. The provider requests task tags with each description.                                                          |
| `ecs:RunTask`                | `arn:aws:ecs:us-east-1:<account>:task-definition/patchy-tier2-spike-406-exec:*`, with the approved `ecs:cluster` condition. Do not grant the host task-definition family. |
| `ecs:StopTask`               | `<task-arns>`, with the approved `ecs:cluster` and `aws:ResourceTag/patchy:role=exec` conditions.                                                                         |
| `ecs:TagResource`            | `<task-arns>`, with `ecs:CreateAction=RunTask`. This authorizes tags at task creation, not arbitrary later tag changes.                                                   |
| `iam:PassRole`               | Only `SPIKE_TASK_EXECUTION_ROLE_ARN`, the existing `patchy-tier2-spike-task-execution` role, with `iam:PassedToService=ecs-tasks.amazonaws.com`.                          |

Restrict ECS actions to `us-east-1` with `aws:RequestedRegion`. The provider
adds `patchy:execution-fleet`, `patchy:execution-task`,
`patchy:deployment-revision` and `patchy:role=exec` tags, and propagates the
exec task definition's tags. `RunTask` can require the role tag on the request.
The `StopTask` policy can also require `patchy:execution-fleet` to match the
active run's `fleetId` in the private state journal.
Do not apply resource-tag conditions to the unscoped describe permission or
to inventory listing. The host role does not need ECR, CloudWatch Logs, EC2,
task-definition registration, role management or `sts:AssumeRole` permissions.
Image pulls and log delivery remain permissions of the task-execution role.

The host role trust policy must allow `sts:AssumeRole` for
`ecs-tasks.amazonaws.com`, restricted by `aws:SourceAccount` to the approved
account and `aws:SourceArn` to `arn:aws:ecs:us-east-1:<account>:*`.
AWS does not support narrowing this trust condition to a specific cluster.
The deployer separately needs `iam:PassRole` for both existing roles when
registering and starting hosts; the host role itself may pass only the
task-execution role. See AWS's [ECS authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonelasticcontainerservice.html),
[tag-on-create permissions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/supported-iam-actions-tagging.html)
and [task role trust guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html).

The spike creates a separate platform database and a fresh signing key for
fixture sessions; it does not create Clerk users or use a production session.
Its native database connections use `sslmode=verify-full`; the supplied
`channel_binding` URL parameter is not supported by the native driver.
The script leaves the source credential files unchanged.
The acceptance profile sets `execution.company.idle` to 10000 ms,
`execution.housekeeping.interval` to 1000 ms and `execution.fleet.budget` to
eight; the production registry defaults are unchanged.

For a rollout, build the next image, then run:

```sh
node scripts/tier2-spike.mjs rollout .local/server-image.tar
node scripts/tier2-spike.mjs promote
node scripts/tier2-spike.mjs drain
node scripts/tier2-spike.mjs seal .local/server-image.tar
node scripts/tier2-spike.mjs promote
node scripts/tier2-spike.mjs drain
node scripts/tier2-spike.mjs down
```

`rollout` rotates the deployment secret and retains the previous revision,
definition and secret. It leaves both host revisions registered.
`promote` runs controller operations in a disposable host-role task, not direct
database edits. The staged revision's hosts own replenishment; older hosts
yield the housekeeping lease while continuing admitted requests. Promotion waits
for warm spares. `drain` deregisters old hosts, waits the full 90 seconds, then
signals them and waits for the old tasks to stop. `seal` starts a new revision
using the same current secret but no previous-secret configuration. Promoting
and draining that revision replaces the overlap hosts and execs, removing the
old credential's authority without a mutable management endpoint. Rotation is
not complete until this second drain finishes.

EOF, stream reconnect/resync and explicit mutation-key `retry()` are the recovery
protocol. `down` stops run-owned tasks, removes run databases, published objects,
task definitions and image tags, and restores the snapshotted network settings.
It stops controllers before inventorying exec tasks so they cannot replenish
during teardown. Keep the private state until teardown succeeds.

## Self-hosted instances

Start with the [public beta guide](SELF_HOSTING.md) for a first install, a
published page and recovery on another machine.

A self-hosted instance is one company's own Patchy, run from the self-hosted image
with `self-hosted/compose.yaml`: Postgres 18 and the server, a named volume each,
the server bound to loopback and run under an init process. For Linux x64 with
Docker Compose 2.30 or newer, put `compose.yaml`, `install.sh` and `update.sh` in a fresh folder
and run `sh install.sh`. While the package is private, sign in to GHCR first or run
`PATCHY_IMAGE=patchy-self-hosted:local sh install.sh` with [a local build](#the-image).

The installer generates two different passwords, keeps them in a private `.env`,
starts the services and prints the [first admin's setup link](#first-run-setup).
Keep that link private. The installer refuses an existing project, volumes or
`.env`. To restart, use `docker compose up -d --pull never`. Until setup finishes, retrieve the
link with `docker compose logs patchy`. Keep this folder private and outside a checkout.

The official image sends [daily usage counts](#the-heartbeat) and enables
[feedback from people and their agents](#requests-and-feedback) by default.
To opt out before first start, add `PATCHY_TELEMETRY=off` or `PATCHY_FEEDBACK=off`
or both to `.env.instance` beside `compose.yaml`. Either choice leaves the daily
GitHub update check on. Set `PATCHY_UPDATE_CHECK=off` separately to disable it.

### Integration settings

The image contains no Patchy Cloud application credentials. Nothing copies a developer's
environment into the server. To enable GitHub, register **your own** [GitHub App](#github-app)
with the instance's public origin and the callback and setup paths above. Put its five
settings in `.env.instance` beside `compose.yaml` (mode 600). Use one raw `NAME=value`
per line without quotes, with literal `\n` for line breaks in the private key.
Run `docker compose up -d --pull never` to apply changes. Only the server receives this file.
GitHub stays hidden without these settings. Incomplete settings stop startup.

For example, put the following lines in `.env.instance`, replacing all five values.
The callback is `<origin>/settings/integrations/github/callback` and the setup URL
is `<origin>/settings/integrations/github/setup`. The origin is your instance's
`PATCHY_PUBLIC_BASE_URL`. Keep the file private and back it up separately.

```dotenv
PATCHY_GITHUB_APP_ID=your-app-id
PATCHY_GITHUB_APP_SLUG=your-app-slug
PATCHY_GITHUB_APP_CLIENT_ID=your-client-id
PATCHY_GITHUB_APP_CLIENT_SECRET=your-client-secret
PATCHY_GITHUB_APP_PRIVATE_KEY=-----BEGIN RSA PRIVATE KEY-----\nyour-key-here\n-----END RSA PRIVATE KEY-----
```

After `docker compose up -d --pull never`, an admin connects repositories from Integrations.
Remove all five settings and recreate the server to hide GitHub again. For
Postgres, PostHog Cloud, Pidgeon, Attio, Email and Notion, admins enter their
own connection details in Integrations. For Models, first set `PATCHY_MODELS=true`
in the same file, then connect a provider there. The PostHog integration reads
your project and has no bearing on Patchy's usage reporting.

**Private networks.** The server must already be able to route to the source.
Set `PATCHY_PRIVATE_ADDRESSES=allow` in `.env.instance` and run `docker compose up -d --pull never`
to allow private IPv4, shared address space (including tailnets) and unique-local
IPv6 for Postgres, IMAP and OpenAI-compatible endpoints. Remove the setting or
use `deny` and recreate the server to return to public addresses only. This does
not change who can build with a connection, where MCP reads client documents,
or the setting on Patchy Cloud. Never use Patchy's own Postgres host for a
connection. Patchy refuses the configured database hosts and their resolved addresses.

TLS still checks the certificate and host name. To trust a private CA, copy its
public PEM certificate with `docker compose cp company-ca.pem patchy:/data/company-ca.pem`,
make sure the server can read it, set `NODE_EXTRA_CA_CERTS=/data/company-ca.pem`
in `.env.instance` and recreate the server. Use the certificate's DNS name and
`sslmode=verify-full` in the Postgres URL.

Use this same runtime file for host settings such as `PATCHY_TRUST_PROXY` and
`PATCHY_LIMITS_JSON`. Keep the database passwords and Compose settings in `.env`.
For a new integration that needs host configuration, use the same settings on both
deployments, test the unconfigured and configured cases and document the operator's
registration steps here. Never set an integration credential in the image build.

### Its settings

`DATABASE_URL` and `PATCHY_PUBLIC_BASE_URL` are the only required settings. The
compose file sets `DATABASE_URL` and both company database URLs to the logins its
Postgres makes, with the `PATCHY_DB_PASSWORD` it refuses to start without, and
`PATCHY_PUBLIC_BASE_URL` from `PATCHY_PORT` (default 8470); `PATCHY_BIND_ADDRESS`
(default `127.0.0.1`) is the address the port is published on.

Behind an HTTPS proxy of your own, set `PATCHY_TRUST_PROXY` in `.env.instance` to the proxy's
address as the server sees it, comma-separated addresses or CIDR blocks: for a proxy
on the same host, the gateway of the `patchy_default` network
(`docker network inspect patchy_default`). The server then takes each request's
address from the proxy's `X-Forwarded-For`, so the proxy must add the address it
received the request from to that header, as nginx's
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for` does. A proxy that
passes a caller's own header through unchanged lets the caller choose the address
it is counted under. Without the setting every request seems to come
from the proxy, so `auth.signIn.failures.perAddress` counts the whole company as one
address, and twenty wrong passwords from anyone stop everyone signing in for 15
minutes. The compose file passes it through only when `.env.instance` sets it: left out, the
server believes no `X-Forwarded-For`, as without a proxy; set but empty, it refuses
to start, naming the setting.

A proxy in front must not log the query of `/setup`, `/invite` and `/reset`
requests: each opening of the [setup link](#first-run-setup) carries the first-run
code there, and each opening of an [invite link](#invite-links) or a
[reset link](#passwords) its token. With nginx, the access log can take `$uri`,
which has no query, in place of `$request` or `$request_uri`. That covers the access
log only: nginx's error log records the request line when an upstream fails or times
out, so keep it where only the person who runs the instance reads it.

```nginx
log_format patchy '$remote_addr [$time_local] "$request_method $uri" $status';
access_log /var/log/nginx/patchy.log patchy;
```

`selfhost.ts` fills in the rest beneath whatever the environment sets
(`apps/server/src/SelfHosted.ts`):

| Setting                                                | Self-hosted default                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `PATCHY_DATA_DIR`                                      | `/data`, the image's data volume                                                                                          |
| `PATCHY_STORAGE_DIR`                                   | `patches/` in the data directory                                                                                          |
| `PATCHY_CREDENTIAL_KEYS`                               | made on first start, one key named `k1`, and kept in `secrets/credential-keys`                                            |
| `PATCHY_SESSION_SECRET`                                | 32 random bytes made on first start and kept in `secrets/session-secret`, signing session cookies; a setting is 32+ chars |
| `PATCHY_COMPANY_DB_ADMIN_URL`, `PATCHY_COMPANY_DB_URL` | `DATABASE_URL`, its own login, when only that is given; the compose file sets both ([Postgres roles](#postgres-roles))    |
| `PATCHY_LIMITS_JSON`                                   | the worker limits the container's memory limit gives, with the setting's own entries over them                            |
| `PATCHY_DEPLOYMENT_REVISION`                           | the build revision, which the image carries and `/healthz/deep` reports                                                   |

`PATCHY_POSTHOG_API_KEY` and `PATCHY_POSTHOG_HOST` are the exception: they are never taken from the
environment, and telemetry decides them ([the heartbeat](#the-heartbeat)).

The secrets directory is mode 0700 and each file 0600. A secret is written once:
whole and synced under a temporary name, then linked to its own name, which never
replaces an existing file, so the name only ever holds a complete value. A kept file
that is empty or malformed stops the start, naming the file. A setting given in its
place is used instead, with no file made. The server's user, uid 1000 in the
image, must be able to read and write the data directory, on a filesystem that
has hard links; a bind mount owned by root stops the start with a message naming
the directory. Back up both databases and the data volume
together, with the server stopped: losing `secrets/` makes saved integration
credentials unreadable and ends every session. Restore them together too: stop the
server before the restore and start it after. A running server remembers that its
company exists, so one left running over a database restored to before
[first-run setup](#first-run-setup) lets every request through as if it were set
up, and only a start makes the first-run code and prints its link.

### Postgres roles

The server signs in to Postgres as the three logins
[ADR-0009](adr/ADR-0009-one-postgres-database-per-company.md#self-hosted-instances) names, never
as a superuser: patch code runs in the server's container
([ADR-0012](adr/ADR-0012-credential-free-execution-service.md#self-hosted-boundary)), so what the
server's logins can do is what anything that got out of workerd there could do.

| Login                                                | Holds                                                                | Because                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `patchy_platform`, `DATABASE_URL`                    | the platform database `patchy`, as its owner                         | every start migrates it, making tables, indexes, sequences, functions and the `feedback` schema; the server reads and writes it, and listens and notifies on it                                                                                          |
| `patchy_provisioning`, `PATCHY_COMPANY_DB_ADMIN_URL` | `CREATEDB`, and `SET ROLE patchy_data` without inheriting its access | it makes each company database, from the maintenance database `postgres`, with `CREATE DATABASE ... OWNER patchy_data TEMPLATE template0`, which needs both; dropping one takes `SET ROLE`, as only the owner may                                        |
| `patchy_data`, `PATCHY_COMPANY_DB_URL`               | each company database, as its owner                                  | it finishes provisioning as the owner (PUBLIC's access revoked, its own granted, the time zone and statement timeout set, the inventory made), runs each publish's DDL, and does every tier 1 and tier 2 read and write, live queries and files included |

None is a superuser or may create roles, replicate or bypass row security. Only
`patchy_platform` connects to the platform database, and only `patchy_data` to a
company's. Advisory locks, `LISTEN` and `NOTIFY` need nothing granted. Patchy uses no
extension, but a database's owner may install a trusted one, such as `pgcrypto`, in
its own database, as Postgres lets any owner: `patchy_platform` in the platform
database, `patchy_data` in each company's. Untrusted ones need a superuser.

PUBLIC keeps what Postgres gives it on the two databases every cluster has: all three
logins may connect to `postgres` and make temporary tables there, and may connect to
`template1`. Neither lets them create anything in its `public` schema.
`patchy_provisioning` needs `postgres`, the maintenance database it makes company
databases from.

The names are fixed, so a Postgres cluster holds one Patchy; a second instance needs a
cluster of its own.

**The compose file's Postgres makes them** once, when its volume is new, by the
Postgres image's own first start. On an empty data directory the image starts Postgres
on its socket only, runs what `/docker-entrypoint-initdb.d` holds as its superuser,
`postgres`, then restarts it listening on the network, which the health check waits
for. The compose file puts two inline configs there. `patchy-roles` is
`self-hosted/roles.sql` as written (`scripts/selfHostedCompose.test.ts` holds the two
the same): the three logins and the empty platform database, made from `template0`, so
nothing a cluster's `template1` holds is copied into it, owned by `patchy_platform`,
with PUBLIC's access revoked. `patchy-passwords` then gives each login
`PATCHY_DB_PASSWORD` with psql's `\password`, `patchy_platform` last. Later starts run
neither, whatever the first did, and nothing in the compose file signs in as the
superuser after the first: the server is given only the three logins, and the health
check probes as `patchy_platform` on the platform database.

The compose file also has `initdb` require SCRAM on every TCP connection
(`POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256`), the container's own loopback
included, which `initdb` would otherwise trust: a superuser connection over TCP needs
`POSTGRES_PASSWORD` even from inside the `postgres` container. Its socket stays
trusted, as the first start's configs and the steps below use it, and only that
container reaches it.

`.env` holds two generated values. `POSTGRES_PASSWORD` is the superuser's, and only the
`postgres` service holds it. `PATCHY_DB_PASSWORD` is the one password the three logins
share. The server holds all three, so a password each would keep nothing from whoever
reads its environment; one leaked is all three leaked, and changing it changes all
three. The two must differ, or the server holds the superuser's password, and must
still differ after either is changed. `patchy-passwords` refuses, before it gives any
login a password, a `PATCHY_DB_PASSWORD` equal to `POSTGRES_PASSWORD` or holding a
line break, which would split psql's prompts, saying why in the Postgres container's
log; that ends the first start part-way, as below.

`PATCHY_DB_PASSWORD` travels from `.env` into the environments of the `postgres` and
`patchy` containers, where anyone who can run `docker inspect` sees it, as they see
every container setting. In the `postgres` container, the image's entrypoint sources
`patchy-passwords` into its own bash, whose built-in `printf` writes the password into
a pipe that psql reads at its prompt: no process carries it in its arguments, and no
interactive shell keeps a history. psql's `\password` turns it into a SCRAM-SHA-256
verifier and sends Postgres only that, so the password itself reaches no statement and
no log. The server receives it in its three URLs.

**A volume from before the logins**, made by the compose file before Patchy had them,
holds none of them, and nothing moves it onto them: no released image ever made one.
The server's first connection is refused, and it stops at start with one message,
`DatabaseLoginRefused`, saying to start from a new volume; compose starts it again, to
the same message. Preserve the old volumes. The same refusal follows
a change to `PATCHY_DB_PASSWORD` in `.env` alone, as only Postgres's first start reads
it: put it back, or change the password as below.

**A first start cut off part-way**, by a stop, a crash or a refusal of its own, isn't
run again: the image runs its first-start files only on an empty data directory, and
the next start finds one there. `patchy_platform` gets its password last, so such a
volume leaves the server's own login without one, and the server stops at start with
`DatabaseLoginRefused` as above, rather than starting and failing its first tier 2
publish. To tell which it is, list the logins that have a password:

```sh
docker compose exec postgres psql -U postgres -AtX -c "SELECT rolname FROM pg_authid WHERE rolname LIKE 'patchy%' AND rolpassword IS NOT NULL"
```

All three means the logins are whole and `.env` holds another password. Without
`patchy_platform`, the first start never finished, so no server has signed in to the
volume, or the volume is from before the logins: either way, start from new volumes,
as above. The Postgres container's log of that start, `docker compose logs postgres`, says what
stopped it, unless the container has been recreated since.

**Changing a password.** Set the logins' new password in Postgres first, the same value
on each, as the superuser over the container's socket:

```sh
docker compose exec postgres psql -U postgres
postgres=# \password patchy_platform
postgres=# \password patchy_provisioning
postgres=# \password patchy_data
```

Then write it into `.env` as `PATCHY_DB_PASSWORD` and run `docker compose up -d --pull never`,
which starts both services again with it. In between, the running server keeps the
connections it has and is refused new ones. The superuser's changes the same way, with
`\password postgres`, then `POSTGRES_PASSWORD` in `.env`. Only the first start checks
that the two differ: a new value for either must differ from the other.

**A Postgres of your own** gets the logins from `self-hosted/roles.sql`. None of the
steps below puts a password in a command's arguments, a shell history, or a statement
Postgres could log.

The three logins also get whatever PUBLIC may do in the cluster's other databases: on
a Postgres as installed, each may connect to every database whose owner hasn't revoked
that, and read and write there what PUBLIC is granted. Use a cluster that holds only
Patchy, or confine the logins in `pg_hba.conf`, with lines that let `patchy_platform`
reach only `patchy`, `patchy_provisioning` only `postgres`, and `patchy_data` only the
company databases, whose names start `patchy_company_` (the pattern
`/^patchy_company_`), above a line that rejects the three anywhere else.

1. Run the file once, signed in as a superuser, or as a login with `CREATEROLE` and
   `CREATEDB`, as on a managed Postgres. psql asks for that login's password, or reads
   it from `~/.pgpass`:

   ```sh
   psql "host=<host> user=<admin> dbname=postgres" -v ON_ERROR_STOP=1 -f self-hosted/roles.sql
   ```

2. Give each login its password with psql's `\password`, which asks for it twice
   without echoing it and sends Postgres only a verifier, made by the session's
   `password_encryption`. Set that to SCRAM first: on a cluster set to MD5, `\password`
   would store MD5 verifiers, which a `pg_hba.conf` line asking for `scram-sha-256`
   refuses. Make the password with `openssl rand -hex 24` and paste it at each prompt:

   ```sh
   psql "host=<host> user=<admin> dbname=postgres"
   postgres=> SET password_encryption = 'scram-sha-256';
   postgres=> \password patchy_platform
   postgres=> \password patchy_provisioning
   postgres=> \password patchy_data
   ```

   A password each is allowed, and buys nothing: the server holds all three.

3. Give the server the three logins in the environment file it starts with, never on a
   command line. The password goes into URLs, so it must need no escaping, as hex
   doesn't. The data login's URL names no database, as each company's own is used:

   ```sh
   DATABASE_URL=postgres://patchy_platform:<password>@<host>:5432/patchy
   PATCHY_COMPANY_DB_ADMIN_URL=postgres://patchy_provisioning:<password>@<host>:5432/postgres
   PATCHY_COMPANY_DB_URL=postgres://patchy_data:<password>@<host>:5432
   ```

   On a Postgres that takes TLS, end each URL with `?sslmode=verify-full`. psql asks
   for TLS by itself, so the steps above can pass where a URL without `sslmode` is
   turned away; the server uses TLS only when its URL asks. With any `sslmode` that
   asks, `require` included, the server checks the certificate's chain, and that it
   names the URL's host, against the certificate authorities its runtime trusts: a
   certificate from a public authority for that host name works as it is, and one from
   a private authority needs that authority's certificate in the server's container,
   named by `NODE_EXTRA_CA_CERTS`. A certificate it doesn't trust leaves start-up
   waiting its minute, then naming the certificate's error, such as
   `UNABLE_TO_VERIFY_LEAF_SIGNATURE`:

   ```sh
   DATABASE_URL=postgres://patchy_platform:<password>@<host>:5432/patchy?sslmode=verify-full
   PATCHY_COMPANY_DB_ADMIN_URL=postgres://patchy_provisioning:<password>@<host>:5432/postgres?sslmode=verify-full
   PATCHY_COMPANY_DB_URL=postgres://patchy_data:<password>@<host>:5432?sslmode=verify-full
   ```

A password changes later the same way, with `SET password_encryption` and `\password`,
then the environment file. The test suites make their logins with this file, signed in
with only `CREATEROLE` and `CREATEDB`, and the company database test layer and the
server's test helper make and use company databases as them.

**If `roles.sql` stops part-way**, it has made some of what it makes; it isn't one
transaction, as `CREATE DATABASE` can't run in one. Running it again stops at the first
login that exists, whether this run or an earlier one made it, so first list what
exists, in psql as the same login:

```sql
SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('patchy_platform', 'patchy_provisioning', 'patchy_data')
UNION ALL SELECT datname FROM pg_catalog.pg_database WHERE datname = 'patchy';
```

If what it lists belongs to an install no server has used yet, remove exactly that, in
this order, leaving out the lines for what it doesn't list, then run the file again:

```sql
-- If it lists patchy, which only its owner may drop:
SET ROLE patchy_platform;
DROP DATABASE patchy;
RESET ROLE;
-- Each login it lists:
DROP ROLE patchy_provisioning;
DROP ROLE patchy_data;
DROP ROLE patchy_platform;
```

`SET ROLE` is how a login with `CREATEROLE` drops the database the file made; a
superuser runs it too. If a server has used them, or might have, leave them: this
cluster holds a Patchy already, and a second needs a cluster of its own.

Given only `DATABASE_URL`, the server still starts, as before, with that login doing all
three jobs: it owns the platform database and needs `CREATEDB`. When the login it signs
in as is a superuser, start-up logs one line pointing here.

### Signing in

A self-hosted instance holds its own browser sessions
([ADR-0006](adr/ADR-0006-clerk-holds-the-browser-session.md)): `/sign-in` takes an
email and password, checked by better-auth (`@patchy/auth/password-sign-in`), used
as a library whose routes are never mounted and whose telemetry and logger are off.
better-auth sends telemetry only when an operator sets both
`BETTER_AUTH_TELEMETRY_ENDPOINT` and `BETTER_AUTH_TELEMETRY`, which Patchy never
does. What fails inside it other than a wrong email or password, such as a database
refusing a query, is logged as Patchy's own error with its cause, less the values
Postgres quotes in an error's detail, which can hold a session's token. Its tables,
`auth_users`, `auth_sessions`, `auth_accounts` and `auth_verifications`, are in
every platform database and stay empty on Patchy Cloud. A person's
`users.clerk_user_id` holds their `auth_users.id`. The session cookie is `HttpOnly`
and `SameSite=Lax`, `Secure` only when `PATCHY_PUBLIC_BASE_URL` is HTTPS, and signed
with `PATCHY_SESSION_SECRET`; a session ends a week after it was last renewed, and
using it renews it at most once a day. Sign-out deletes that session, and
deactivating a person deletes all of theirs. A deactivated person's right password
makes no session and answers that their account is deactivated: the session
better-auth makes is checked under the person's row lock, the one deactivation holds
while it deletes their sessions, and deleted if they are deactivated, whichever
commits first. It is checked under the password's row lock too, the one a
[change or a reset](#passwords) holds while it replaces the password and deletes
sessions, and deleted, the sign-in refused as a wrong password, if the password
better-auth checked was replaced since. A wrong email and a wrong password get the same answer; past
`auth.signIn.failures.perAccount` failures for an email or
`auth.signIn.failures.perAddress` from an address in 15 minutes
([limits](limits.md)), sign-in is refused before the password is checked, answering
429 with `Retry-After`. Each attempt counts against both before its password is
checked and is given back unless the email and password didn't match, so attempts
sent together can't pass a limit. An email or password that couldn't be an
account's counts as a wrong one, and so does an attempt whose request goes away
before it is answered. The page's title names the instance's company, "Sign in to
Acme Tools", and its **Forgot password?** opens a page saying to ask an admin of
the company for a [reset link](#passwords). Nothing on it makes an account:
[first-run setup](#first-run-setup) makes the first, and
[invite links](#invite-links) make the rest, under the rules sign-in holds people
to. An email, trimmed
and lower-cased, is at most 254 characters and passes the pattern better-auth's
sign-in checks: a local part of ASCII letters, digits and `_'+-` in dot-separated
parts, and a domain of dot-separated labels ending in a top-level name of two
letters or more, so `sam@intranet` is refused. A password is 8 to 128 characters.

### First-run setup

A self-hosted instance holds one company, made at `/setup`. Until it exists, every
start prints one line with the link, read with `docker compose logs patchy`:

```text
Set up Patchy at http://127.0.0.1:8470/setup?code=…
```

The code is 32 random bytes in base64url, made by the first start that finds no
company and kept in `secrets/first-run-code`, written as the other secrets are, so a
link copied before a restart still works. Anyone who can read the server's logs or
its data volume can set the instance up until it is. It is compared in constant
time and deleted once setup commits; a start that finds the company deletes one a
crash left between the commit and the delete (`apps/server/src/SetupPage.ts`).

Opening the link exchanges the code at once: `/setup` sets a ticket cookie and
answers 303 to `/setup` with no query. The ticket is `HttpOnly`, `SameSite=Lax`
and `Path=/setup`, `Secure` on an HTTPS origin, and lasts 30 minutes; it is made
from the code, so it ends with it. `Lax`, so a link opened from another site's
page, such as a web log viewer, still reaches the form, where a browser would
withhold a `Strict` cookie on the redirect; the form's POST answers only from the
instance's own origin. The page, what it loads and the form's POST never
carry the code in a URL, and the setup pages send `Referrer-Policy: strict-origin`,
which gives nothing a path or query. A proxy in front must not log the link's query
([its settings](#its-settings)); the code is useless once setup succeeds.
Inside the server the code is written in the start-up line and nowhere else:
request events name a route, never its URL; Effect's own request log is off and its
errors name only a path; and no entrypoint installs a tracer that exports spans.
Were one installed, a request span's URL would carry the query with `code`, and the
`token` of an invite or reset link, redacted: the self-hosted sign-in adds both to
the names Effect redacts.

Before setup (`apps/server/src/FirstRun.ts`), only what setup needs and what is
harmless and public answers, and nothing else writes anything. Each is an exact
route and its methods, never a prefix, and a request is matched as Effect's router
will route it: whatever its letter case, trailing slash, repeated slashes or
escapes, up to its first `;`, with dot segments left as they are. So
`POST /api/login/device;/../../../healthz`, which reads as `/healthz` once its dot
segments are resolved, is the device login it routes to, and is refused.

- `GET` and `HEAD` of `/healthz` and `/healthz/deep` answer, decided before
  anything reads the database.
- `GET` and `POST` of `/setup` answer, with the scripts and fonts its pages load.
- The installer, `GET /install.mjs`, release discovery, `GET /api/release`, and
  the SDK tarball the installer fetches answer.
- Every other page, `/llms.txt` and a form's POST included, answers 303 to
  `/setup`, whose page tells a person or their agent where the link is.
- Every other API, Patchy MCP or OAuth request, whatever its method, answers 503
  in that surface's own shape: `{ "ok": false, "error": "This Patchy isn't set up
yet." }` on `/api/*`, and `{ "error": "not_set_up", "error_description": … }` on
  `/mcp`, `/oauth/*` and `/.well-known/*`. Before setup, the API includes
  `Patchy-Setup: required` so CLI login can point the operator to the link.
  An outage never sets that header.
- While the server can't tell whether the company exists, because the database
  doesn't answer, everything but the health routes answers 503, in the same shapes;
  a page shows Patchy is unavailable. One kind of request is still answered by its
  own page then: a read of `/setup` with a `code` parameter, or of `/invite` or
  `/reset` with a `token` parameter, whatever the parameter holds. That page answers
  303 to itself without the parameter and ends that link's ticket: to
  `?unavailable`, as `/reset?unavailable` for a reset link, or as it would with the
  database up, to `?refused` for a token that could never be one and `?limited`
  past the limit on wrong tokens. So the unavailable page is never drawn at an
  address that holds a code or token.

Patchy Cloud and development hold many companies and have no such gate.

`/setup` without the code or a live ticket, or with a wrong code, makes nothing and
shows the command that prints the link; a wrong code answers 403. The code is compared, in constant
time, before anything is counted: the right code always opens the form and spends
nothing, so other people's wrong guesses from a shared address, behind a proxy,
never stop it. Wrong codes count against their address for 15 minutes, as wrong
passwords do, on a count of their own under `auth.signIn.failures.perAddress`
([limits](limits.md)); past it a wrong code answers 429 with `Retry-After`. With the
ticket, one form takes the company's name, the person's name, their email and a
password, under the rules sign-in holds people to. One transaction makes their
account, the company, whose handle in patch addresses comes from its name as
create-or-join would suggest it (`tools` when the name gives none a company can
have), and the person as its first admin. A failure midway keeps none of them, and
the link still works. Then they are signed in and land on Home.

Afterwards `/setup` says the company is set up and offers sign-in. Nothing makes
another company: `Companies.create` refuses once one exists, deciding in a
`READ COMMITTED` transaction that locks the companies table before it reads or
writes anything, so two setups at once make one, whatever isolation Postgres
defaults to; Patchy Cloud never takes that lock. The setup that waited looks for
the company first and says it is set up, even when it is the same person's second
tab, whose account the first made. Create-or-join refuses anyone
signed in without a company, and tells them to ask an admin of the company, named,
for an invite link. Nobody is asked to accept Patchy Cloud's terms, which are the
terms of the service Patchy runs, and no acceptance is recorded, at setup or later.

### Invite links

A self-hosted instance sends no email, so people join it by invite link. An admin
presses **Create invite link…** on People, gives one email and a role, and gets the
link once, in a dialog over the list: selectable whole, with a Copy button. Over
plain HTTP away from localhost the browser gives the page no clipboard, and Copy
says to select the line instead. The admin hands the link over however they like.

```text
http://127.0.0.1:8470/invite?token=…
```

The token is 32 random bytes in base64url. The invite keeps only its SHA-256, in
`invites.link_token_hash`, unique when present, and nothing reads the token back,
so a lost link can't be shown again. A pending invite's menu offers **New link…**
instead: after a confirmation that says the earlier link stops working, it makes
another, ends the earlier one and moves the invite's expiry 30 days on, so an
expired invite works again. A reload of the page showing the link loads People,
with the invite listed and the link not shown again. A repeat of either form, such
as a reload in a browser without script, makes nothing more and leaves that link
working: Create invite link finds the address already invited, and New link finds
the invite's expiry moved from the one its confirmation showed. Revoke ends the link with its invite.
A link is made only for an address an account can be made for, under
[sign-in's](#signing-in) email rule. People there never says an email was or will
be sent.

Opening the link exchanges its token at once, as setup's link does: `/invite` sets
a ticket cookie and answers 303 to `/invite` with no query. The ticket is
`HttpOnly`, `SameSite=Lax` and `Path=/invite`, `Secure` on an HTTPS origin, and lasts
30 minutes. It is a MAC under `PATCHY_SESSION_SECRET` over the invite and its
token's hash, so it ends with the link, and the hash in the database makes none
without the secret. Once it ends, or the browser has dropped the cookie, the page
asks for the link to be opened again. The browser holds one ticket, so opening a
second invite replaces the first's: each form carries the invite it shows, and one
whose invite isn't the ticket's is refused before anything is written, asking for
the link to be opened again. The invite pages send `Referrer-Policy: strict-origin`. Every other answer to a token is a 303
as well, to `/invite?refused`, to `/invite?limited`, or to `/invite?unavailable`
when the database fails, each ending any ticket the browser held, so no page is
shown at an address that holds a token and a refused link never lands on an earlier
invite's form. A proxy in front must not log the link's query
([its settings](#its-settings)). Inside the server the token is written nowhere:
request events name a route, never its URL; Effect's own request log is off and its
errors name only a path; and a tracer, were one installed, would record `token`
redacted, as [setup's](#first-run-setup) `code` is.

With the ticket, the page names the company and who invited the person, shows the
invite's email, which can't be changed, and its role, and takes their name and a
password; showing it takes no lock. One transaction locks the invite, checks the
ticket against its link and its own end, and that the invite hasn't expired, been
revoked or been used, then makes the account and the person with the invited role
(`apps/server/src/InvitePage.ts`). A failure midway keeps neither, and the link
still works. Then they are signed in and land on Home. Should signing them in fail
once the account and the person are made, the account still exists, the link is
used, and they land on Sign in to sign in with the password they chose.

A link that was used, revoked or replaced, or whose invite expired, shows one page,
"This invite link doesn’t work", since from a hash the server can't tell which; so
does a token that never was one. Such tokens count against their address for 15
minutes, on a count of their own under `auth.signIn.failures.perAddress`
([limits](limits.md)); past it they are sent to a page answering 429 with
`Retry-After`, which says when to try again. A link that works always opens and
spends nothing.

### Passwords

**Changing your own.** The account menu's **Change password** opens `/password`, a
page of its own: the current password, then the new one twice, so a typo can't lock
anyone out. A new password that doesn't match its repeat, or that
[sign-in's](#signing-in) rule refuses, is refused before the current one is
checked. A wrong current password counts as a wrong password at sign-in does, under
the same limits, `auth.signIn.failures.perAccount` and `perAddress`
([limits](limits.md)), but per account and per address on counts of its own, so
failed sign-ins for someone's email never stop them changing their password; past
either the page answers 429 with `Retry-After` and checks nothing, and a right one
gives its count back. One transaction locks the
person, as deactivation and a reset do, and changes nothing if they were deactivated
or the session they changed it from ended meanwhile; then it checks the current
password under the account's row lock, sets the new one and deletes every other
browser session the person has, keeping the one they changed it from; Home then says
"Changed your password and signed you out of other browsers".

**Reset links.** An instance sends no email, so someone who lost their password
asks an admin for a reset link, as sign-in's **Forgot password?** page says. On
People, a person's menu has **Make reset link…**, which shows the link once, in a
dialog, selectable whole with a Copy button, as an invite link is. It works once,
for 24 hours. While it works the person's row says "Reset link out until …", in
UTC, and the menu's **Revoke reset link** ends it. Making another ends the earlier
one, and the dialog says so. A reload of the page showing the link loads People,
with the link not shown again. The form carries the expiry of the link its row was
drawn with, or none, so a repeat of it, such as a reload in a browser without
script, makes no other and leaves that one working, as does a form drawn before
another admin or the [command](#a-locked-out-sole-admin) made one. **Revoke reset
link** carries the expiry too, and ends only the link its row showed: one made since
keeps working, and the receipt says a new one was made.

```text
http://127.0.0.1:8470/reset?token=…
```

The token is 32 random bytes in base64url. `reset_links` keeps only its SHA-256,
one row per person, and nothing reads the token back. An admin makes one for any
active person but themselves, other admins included: they change their own with
**Change password**, which asks for the current one, so a session left open can't
set a new password without it. Their own row still revokes a link the
[command](#a-locked-out-sole-admin) made for them. A deactivated person gets none:
deactivation deletes their link, as it deletes their sessions, and reactivation
revives neither. Making and revoking are checked under the admin's company lock and
the person's row lock, which deactivation and the command take too, and read the
person's link once that lock is held (`packages/companies/src/ResetLinks.ts`).

Opening the link exchanges its token as an invite link's is: `/reset` sets a ticket
cookie and answers 303 to `/reset` with no query. The ticket is `HttpOnly`,
`SameSite=Lax` and `Path=/reset`, `Secure` on an HTTPS origin, and lasts 15 minutes,
a MAC under `PATCHY_SESSION_SECRET` over the person and the token's hash, so it ends
with the link. The reset pages send `Referrer-Policy: strict-origin`, and every other
answer to a token is a 303 too, to `/reset?refused`, to `/reset?limited` or to
`/reset?unavailable` when the database fails, each ending any ticket the browser
held, so a refused link never lands on an earlier link's form. Each form carries the
SHA-256 of the ticket it was shown with, which resets nothing without the ticket, so
after a second reset link opened in the same browser, even one for the same person,
the first's form asks for its link to be opened again. The page shows the person's email and takes one new password,
under sign-in's rule. One transaction locks the person and their link, checks the
ticket against the link and its own end, sets the password, deletes every browser
session the person has and deletes the link (`apps/server/src/ResetPage.ts`). A failure
midway changes none of them, and the link still works. Then they land on Sign in:
nothing signs them in. A link that was used, replaced or revoked, that expired, or
whose person was deactivated shows one page, "This reset link doesn’t work"; wrong
tokens count against their address for 15 minutes, on a count of their own under
`auth.signIn.failures.perAddress`, and a link that works always opens.

**What they end.** A password change keeps the current browser, CLI logins and
MCP connections. **Your agents** lets the person disconnect them separately.
Using a reset link signs the person out of every browser and runs **Disconnect
everything** in the same transaction. They must sign in again on each computer
and reconnect their agents. Neither operation interrupts published patches or
company connections.

#### A locked-out sole admin

An admin with no other admin to make them a link gets one from whoever runs the
instance, in its container:

```sh
docker compose exec patchy bun dist/reset-password.js admin@example.com
```

It prints the link once, to that terminal and never to the server's log: the same
kind of link People makes, for any active account with a password, ending any
earlier one.

```text
Reset link for admin@example.com, working once until 7 Dec 2026, 10:42 UTC:
http://127.0.0.1:8470/reset?token=…
```

An email no one has, a deactivated person's, or an account with no password here
makes none, and the command says why and exits 1
(`apps/server/src/ResetPassword.ts`). Patchy Cloud's image carries
the same file and never runs it.

### Starting

Before it opens its own pool, the server waits up to a minute for Postgres at
`DATABASE_URL` to answer, logging once that it waits, as a new volume's Postgres
starts listening on TCP only after its first-start setup. The minute covers every
attempt, so one that never answers, under `connect_timeout=0` or against a server that
accepts and stays silent, ends there too. The compose file's health check runs
`pg_isready` over TCP, as `patchy_platform`, for the same reason; a socket check
passes during that setup. What waiting can't fix fails at once and says which it was:
a URL the client can't use; a refused login, told apart by its code, a wrong password
or missing user (28P01), a `pg_hba.conf` that turns the user away or a user that may
not log in (28000), or no `CONNECT` on the database (42501); start-up's first query
refused after connecting (42501), which reads only what PUBLIC may read on a Postgres
as installed; or a database that doesn't exist (3D000). None of these messages carries
the URL, its password or an option's value. A server older than Postgres 17 is refused
by name (`Patchy needs Postgres 17 or newer`): tier 2 mutations set
`transaction_timeout`, which 16 lacks.

### Its address

`PATCHY_PUBLIC_BASE_URL` is the one address people, their CLIs and their agents use, port
included: `https://patchy.home.arpa` and `https://patchy.home.arpa:8443` are two addresses. Every
start names it (`SelfHosted.addressLines` in `apps/server/src/SelfHosted.ts`):

```text
This Patchy's address is https://patchy.home.arpa:8443, as PATCHY_PUBLIC_BASE_URL says. Patchy MCP answers only there, so a proxy in front must pass the Host header through.
```

Once the instance is set up, Patchy MCP, at `/mcp`, answers a request addressed to any other host
or port with 421 and `invalid_host`, naming the address it answers at; before setup it answers
503 like everything else. No other route checks the host, and
`/healthz` and `/healthz/deep` answer at any, so a health check can ask the container's own
address. People browse at that address too: a form sent from a page at any other is refused as
one from another site. Connecting an agent needs the instance to reach the internet: it fetches
the agent's client metadata document, from public addresses only.

Give Patchy a host name of its own. A browser's cookies for a host go to every port of it, over
HTTPS as over plain HTTP, so another service at the same name on another port can be sent
Patchy's session cookie by a signed-in person's browser.

The image handles no certificates. For HTTPS, put a proxy of your own in front that ends TLS and:

- passes the `Host` header through as the client sent it, port included. nginx sends the
  upstream's own name unless told `proxy_set_header Host $http_host` (`$host` drops the port), and
  Patchy MCP then answers 421.
- accepts a request body as large as a publish may be, 80 MiB with the default bundle size. nginx
  refuses one over 1 MiB unless told `client_max_body_size 80m`.
- doesn't buffer responses. Live queries are a stream, `text/event-stream` from
  `/api/runtime/stream`, and a proxy holding it back holds back every update. The server sends
  `X-Accel-Buffering: no`, which nginx honours.
- adds each caller's address to `X-Forwarded-For`, with `PATCHY_TRUST_PROXY` set to the proxy's
  address ([its settings](#its-settings)).

Caddy does all four. Run it on the Docker host, outside Patchy's Compose project so
the updater can check the standard two-service layout. Point the private DNS name
at that host, set `PATCHY_PUBLIC_BASE_URL=https://patchy.home.arpa:8443` and set
`PATCHY_TRUST_PROXY` to the address the server sees for the host, as in
[Its settings](#its-settings). This example uses Caddy's local certificate authority.

```caddyfile
patchy.home.arpa:8443 {
	tls internal
	reverse_proxy 127.0.0.1:8470
}
```

Each device and client must trust that authority. Its root is
`pki/authorities/local/root.crt` in Caddy's data directory. The `patchy` CLI, `patchy init`'s installs included,
takes it from `NODE_EXTRA_CA_CERTS`, as Node does.

Plain HTTP is accepted. At this computer's own addresses (`localhost`, a `.localhost` name,
any `127.x` address or `[::1]`) browsers treat it as they treat HTTPS. At any other, such as a home
server's name on a private network, everything works, patches included, but it costs this, and
start-up warns once:

```text
PATCHY_PUBLIC_BASE_URL is plain HTTP on an address other than this computer's. Passwords and sessions cross the network unencrypted, nothing copies to the clipboard, a patch that uses a browser feature reserved for HTTPS fails, and some MCP clients refuse to connect. Put an HTTPS proxy in front and set PATCHY_PUBLIC_BASE_URL to its https:// address.
```

- Cookies aren't marked `Secure`, which would make a browser drop them, so sessions cross the
  network as readable as the passwords.
- Browsers give such a page no clipboard, so Copy buttons can't copy; each line is also
  selectable text.
- A patch's own code gets none of the browser features reserved for HTTPS, such as
  `crypto.randomUUID` and `crypto.subtle`, so a patch that uses one fails there.
  `crypto.getRandomValues` still works.
- Some MCP clients refuse to connect over OAuth to a plain-HTTP address.

Browsers send such a page's requests no Fetch Metadata headers (`Sec-Fetch-Site`), by which the
runtime's stream and reads and the switcher's list tell a request from one of the instance's own
pages. So at a plain-HTTP address away from loopback, and only there, a request without that header
counts as the instance's own when it carries an `X-Patchy-Principal` header, as the requests of
Patchy's own pages do. A page on another origin, another port of the same host included, can't
send that header without a CORS preflight, which Patchy never grants, and a form or a link can't
send it at all. A `Sec-Fetch-Site` that a browser does send must still say `same-origin`. Over
HTTPS and on loopback nothing stands in for it. A proxy in front passes both headers through as
the browser sent them, and adds neither.

### Worker limits

Tier 2 runs in workerd children of the server, in its container, as the dev runner
runs it ([ADR-0012](adr/ADR-0012-credential-free-execution-service.md#self-hosted-boundary)
says what that boundary is). The in-process supervisor takes
`execution.residency.processes`, `execution.residency.bytes` and
`execution.process.rss` from the deployment configuration. Under a cgroup v2
memory limit, the smallest among the server's own cgroup and the ancestors it can
see, the server keeps 512 MiB; the workers get the rest as their aggregate RSS, one
process per 128 MiB of it, and each process the registry's 512 MiB, or the whole
aggregate when that is smaller, so one process at its limit always fits. A 2 GiB
container gets exactly the registry's defaults; 4 GiB gives 28 processes in
3.5 GiB. With no limit the registry's defaults apply. `PATCHY_LIMITS_JSON`'s entries
go over the derived ones, and start-up logs the limits it took.

A self-hosted server needs at least 768 MiB: its 512 MiB, and room for one worker
at the registry's smallest per-process RSS limit, 256 MiB. Below that no worker
limits fit, so the workers get the 768 MiB ones (two processes in 256 MiB) and
start-up logs one line saying the limit is below what Patchy supports.

### The heartbeat

Only an instance configured with a receiver sends a heartbeat. Once a UTC day it reports that it exists
and roughly how much it is used, and nothing about who uses it (`apps/server/src/Heartbeat.ts`). It
is one PostHog event, `instance.heartbeat`, posted to PostHog's capture v1,
`<address>/i/v1/analytics/events`, at the configured receiver
([the image](#the-image)). Its sender, the event's `distinct_id`, is the instance's install id: a
random UUID made the first time it is needed and kept in `install-id` in the data directory, beside
`secrets/`. It is neither a secret nor a setting: nothing in the environment replaces it, and losing
it only counts the instance as a new one. Its fields are these, and no others:

| Field              | What it holds                                                                                                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release`          | the release the instance runs, as `/api/release` reports it, such as `0.51.0`                                                                                                                                                                 |
| `people`           | the people who can sign in: every user not deactivated                                                                                                                                                                                        |
| `patches`          | live patches, neither retired nor deleted, by the tier of the version each serves: `{"tier1": 3, "tier2": 1}`, with `tier1` and `tier2` always there                                                                                          |
| `agentConnections` | agent connections not revoked, of people not deactivated                                                                                                                                                                                      |
| `integrations`     | connected integrations by kind, such as `{"postgres": 1, "attio": 1}`; a kind with none is left out                                                                                                                                           |
| `invocations`      | the handler calls pages and agents started in the 24 hours before, by kind, `query`, `mutation` and `action`, each as its order of magnitude: `0`, `1-9`, `10-99` and so on up to `1000000+`. A handler's own calls of another aren't counted |

The counts of people, patches, agent connections and integrations are exact, so a rare mix of
integrations or an unusual size could match a company someone at Patchy already knows.

Beside the fields go PostHog's own: the options `process_person_profile: false`, so the install
gets no person profile, and `disable_skew_correction: true`, so PostHog keeps the timestamp as sent;
and the properties `$geoip_disable: true`, so no location is looked up, and `$ip: "0.0.0.0"`, which
asks PostHog to keep that placeholder rather than the address the request came from. PostHog keeps
the request's `PostHog-Sdk-Info`, `patchy-self-hosted/1`, as the event's `$lib` and `$lib_version`.
The event carries no name, email, host name or company name, no id of a person, a patch or the
company, and nothing from a patch's content. PostHog's servers see the address each request comes
from, as any server does; besides the event asking that it not be kept, the receiving project
must be configured to discard client IP data (PostHog's Settings › Project › IP data capture).

A heartbeat belongs to a UTC day. The server checks every hour from when it starts, as its sweeps
do, and sends one when none has been accepted for today. It counts as accepted only when PostHog
answers 200 within five seconds with the result `ok` or `warning` for the event's uuid, the two that
[capture v1](https://posthog.com/docs/api/capture-v1) documents as stored. Anything else is not
accepted: no way out, another status, a redirect, which is never followed, a body that isn't
capture's, such as a proxy's error page, `drop` or a 402 when a project's quota leaves it unstored,
`retry`, and five seconds without an answer. Accepted, the day is kept in `heartbeat-sent` in the
data directory, so a restart sends nothing new, and the container's log gets
`Patchy accepted the heartbeat for <day>:` and the fields it sent. Not accepted, it goes again at
the next hour's check. One thing no answer tells: a well-formed key that matches no PostHog project
is answered `ok` as well, and nothing is stored. PostHog's legacy single-event endpoint can't tell a
quota either, answering success for an event a project's quota discards, which is why the heartbeat
uses capture v1.

A day's heartbeat can still go twice: when PostHog took it and the answer was lost, when the day
couldn't be written to `heartbeat-sent`, or when two server processes share the data volume. Nothing
locks against that; a repeat is the same event instead. Every send of a day's heartbeat carries the
day's start as its `timestamp`, such as `2026-12-01T00:00:00.000Z`, and the same `uuid`: the UUID
v5 (RFC 9562) of `instance.heartbeat/<day>` in the install id's namespace. PostHog treats events that
share a uuid, an event name, a distinct id and the UTC day of their timestamp as duplicates and
keeps only the later, but only eventually ([event deduplication](https://posthog.com/docs/data/events)):
until a background merge runs, usually within minutes, both copies are stored and counted. So
Patchy's team counts instances by install and day, which a repeat never doubles, whether or not
PostHog has merged it yet:

```sql
SELECT day, count() AS instances, sum(people) AS people
FROM (
  SELECT toDate(toTimeZone(timestamp, 'UTC')) AS day, distinct_id, any(toInt(properties.people)) AS people
  FROM events
  WHERE event = 'instance.heartbeat'
  GROUP BY day, distinct_id
)
GROUP BY day
ORDER BY day
```

The counts are one statement over the platform database: the runtime log's top-level rows of the
day before, through its index on company and start, and the query rollups' runs, which that index
doesn't cover, so that one table is read whole, once a day. A day's counts are held while its
heartbeat is refused, so an instance that can't reach the receiver counts once a day too, and again
after a restart. The query above reads each event's day in UTC, whatever the project's time zone.
PostHog moves a timestamp more than 23 hours ahead of its own clock to the time it received the
event, so an instance whose clock runs days fast is counted on the day PostHog heard from it.

| Setting            | What it does                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PATCHY_TELEMETRY` | `on` by default; `off` sends no heartbeat; `full`, for Patchy's own test instances, also sends everything Patchy Cloud's own reporting sends, below. Any other value stops the start |
| `DO_NOT_TRACK`     | set to anything but empty, `0` or `false`, sends no heartbeat, whatever `PATCHY_TELEMETRY` says                                                                                      |

Start-up logs one line
saying which state the instance is in: on, full, or off and what turned it off, `DO_NOT_TRACK`,
`PATCHY_TELEMETRY=off` or an instance with no receiver key, which sends nothing at all; on and
full say how to turn it off. `full` is for Patchy's own test instances: the instance then sends the
receiver everything Patchy Cloud's own reporting sends to its PostHog, every
[wide event](#wide-events) and [business event](#business-events), with the ids they carry: of
people, the company, patches, machine tokens and more. The two settings that reporting reads,
`PATCHY_POSTHOG_API_KEY` and `PATCHY_POSTHOG_HOST`, are never taken from a self-hosted instance's
environment: under `full` they are the receiver's key and address, and otherwise they are unset, so
that reporting sends nothing. Under every setting, wide events go to the container's log as before.

The switches stop the heartbeat, not the way it is sent: `Receiver.send`
(`packages/analytics/src/Receiver.ts`) sends one event with exactly the fields it is given, under
the install id, and answers whether PostHog stored it within five seconds; fields JSON can't hold,
such as a number that isn't finite, answer false and send nothing. It never goes through the
analytics client Patchy Cloud's events use, which names the person and the company. Tests point it
at the recording receiver in `@patchy/analytics/testing`, a loopback capture v1 that keeps every
event it is sent, refuses a request without a header capture v1 requires, and can answer as PostHog
does over a quota, refuse, redirect, answer with a proxy's page, hang up or stay silent; nothing ever
sends to a real project from a test.

### Requests and feedback

On an instance configured with a receiver, what its people and their agents send to Patchy's team, with Tell Patchy,
`patchy request`, `patchy feedback` or `tell_patchy`, reaches the team. Nothing else connects an
instance to Patchy, so it is on by default. The instance stores each submission in its own
database, as Patchy Cloud does, then passes it on through the receiver as an event of its own
(`Feedback.Relay` in `packages/feedback/src/Feedback.ts`, set by `selfhost.ts`). It never goes
through the analytics client Patchy Cloud's events use, which names the person and the company,
and turning requests and feedback on sends no wide events or business events.

| Setting           | What it does                                                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCHY_FEEDBACK` | `on` by default; `off` turns requests and feedback off: no Tell Patchy, What you sent or Ask on the portal, no `tell_patchy`, and an API that refuses them in a sentence. Any other value stops the start |

Without the receiver key they are off. Start-up logs one line saying
whether they are on, with how to turn them off, or what turned them off. No page offers the
setting. `PATCHY_TELEMETRY` and `DO_NOT_TRACK` leave requests and feedback alone: a person or their agent chooses
to send each one.

A submission is one PostHog event, `instance.submission`, sent the way the heartbeat is: to capture
v1 at the receiver, under the install id as its `distinct_id`, with the same PostHog options and
properties beside its fields. Its fields are these, and no others:

| Field          | What it holds                                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`         | `request` or `feedback`                                                                                                                                                                          |
| `text`         | a request's title, or the feedback's note, as stored: trimmed, a title on one line                                                                                                               |
| `why`          | a request's why, or null when it has none; feedback's is always null                                                                                                                             |
| `surface`      | `cli`, `mcp` or `dashboard`                                                                                                                                                                      |
| `agent`        | the coding agent, by the id the CLI detects it as, such as `claude-code`; `other` for any other, the CLI detecting none included, and for an MCP client by another name; null from the dashboard |
| `release`      | the release the instance runs, as `/api/release` reports it                                                                                                                                      |
| `submissionId` | the submission's id on the instance, `req_…` or `fbk_…`                                                                                                                                          |

An MCP client's name counts as a detected agent when it reads as one's id, so "Claude Code" is
`claude-code`. Text is made well-formed before it is sent: half of a split character, which
PostHog's capture refuses, becomes U+FFFD, as the instance's database keeps it. The words are the
sender's own and can say anything; the secret check refuses a credential shape before anything is
stored or sent. Nothing else goes: no name, email or id of the person, no name or id of the
company, no patch, no host name, and nothing of what a request is linked to or why. Linking and
unlinking stay on the instance and send nothing. Under `PATCHY_TELEMETRY=full`, which is for Patchy's
own test instances and sends everything Patchy Cloud's own reporting sends with ids, a submission's
event can be matched to the person who sent it through those events.

Its `uuid` is the UUID v5 of `instance.submission/<submission id>` in the install id's namespace,
so any repeat of it is the same event, and its `timestamp` is when it was sent. The instance starts
sending it as the submission commits, in a step nothing interrupts, so a request that goes away
while it commits still sends it and one that rolls back sends nothing, and waits up to five seconds
for the answer, as the heartbeat's is judged. Confirmed, every surface says what it says on Patchy
Cloud. Otherwise the submission stays on the instance, the answer says it is saved there and the
instance couldn't confirm it reached Patchy's team, and nothing sends it again. The answer a
person gets at once is what Patchy's analytics said. The instance then records it on the
submission, in `reached_patchys_team`, and a request's receipt page reads what the instance last
recorded there. That is nothing when the write failed, ran out after three seconds, or never ran
because the instance stopped first, and the receipt then reads as not confirmed. Patchy Cloud's is
always empty. The API's answer carries
`reachedPatchysTeam`, `confirmed` or `unconfirmed`, which Patchy Cloud's leave out
([API](API.md#feedback)); `tell_patchy` carries it too. Two cases no answer tells apart: a
well-formed key that matches no project is answered as stored, and a wait that runs out can
follow an event PostHog did store.

Withdrawing deletes the submission on the instance, as on Patchy Cloud, and as that commits asks
Patchy's team to drop it with one `instance.withdrawal` event whose only field is `submissionId`,
keyed by that id as well. The team's query below hides the submission once Patchy's analytics
has the withdrawal, and the answer says whether Patchy's analytics confirmed it stored it. It
removes nothing from Patchy's analytics: the event the submission was sent as stays there. Patchy's team reads submissions with this query, which
leaves out every one a withdrawal names, and counts a repeat once whether or not PostHog has
merged it yet:

```sql
SELECT
  properties.submissionId AS id,
  any(distinct_id) AS install,
  min(timestamp) AS sent,
  any(properties.kind) AS kind,
  any(properties.text) AS text,
  any(properties.why) AS why,
  any(properties.surface) AS surface,
  any(properties.agent) AS agent,
  any(properties.release) AS release
FROM events
WHERE event = 'instance.submission'
  AND properties.submissionId NOT IN (
    SELECT properties.submissionId FROM events WHERE event = 'instance.withdrawal'
  )
GROUP BY id
ORDER BY sent DESC
```

A self-hosted instance has no general requests, which are Patchy's team's on Patchy Cloud: a
request matches only its company's own, and every status is the instance's own, `open`.

### The image

`node scripts/build-server-image.mjs --target self-hosted --tag patchy-self-hosted:local`
builds it by the same recipe as Patchy Cloud's, then `docker load --input` the tar it
writes. Its command is `bun dist/selfhost.js`, it carries its build revision as
`PATCHY_DEPLOYMENT_REVISION`, and it never holds [the display font](#the-display-font),
whose file this repository doesn't carry: its titles are Geist. It sets no
`PATCHY_STORAGE_DIR`, so patch files follow the data directory. The default target,
`hosted`, builds Patchy Cloud's image exactly as before. CI's `self-hosted` job, in
`server-image.yml`, builds the self-hosted image and runs
`scripts/self-hosted-smoke.mjs`: the compose file on new volumes with only its two
generated passwords, `/healthz/deep` answering `ok` with the revision, the server
signing in as the three logins with no superuser's password in its environment, the
logins holding what [Postgres roles](#postgres-roles) lists and no more, neither
password in either container's log, the superuser refused over TCP without its password
on the Postgres container's own loopback, a stop and start keeping both secrets, the
start-up line under a 1 GiB memory limit reporting worker limits that follow it with a
`PATCHY_LIMITS_JSON` entry over them, and the server exiting against Postgres 16 with
the message naming the minimum. Then it runs
`scripts/self-hosted-journey.mjs` on the same image, which does what a company does,
from setup to an MCP client reading a row
([the self-hosted journey](DEVELOPMENT.md#the-self-hosted-journey)). Each run
uses compose projects of its own and removes only those. `PATCHY_IMAGE` names the
image the compose file runs.

Local builds include no receiver key by default. The release workflow alone
passes `--public-project-token` to the self-hosted builder, which puts it in
`PATCHY_RECEIVER_KEY` in the image. No application credentials or receiver
settings are inherited from the build environment. Tests can point the server
at a recording receiver with `PATCHY_RECEIVER_HOST` and a test key at runtime.

### Publishing the image

Before the first public release, settle the license and confirm the repository,
installation guide and release downloads will be publicly readable. Use the
existing US PostHog project if its token can be public and the project can
discard client IPs. If Cloud needs private ingestion or different IP settings,
use a separate project. Disable IP capture, set a usage limit and check that
a test heartbeat and a feedback submission appear in the intended project. Set the GitHub Actions repository
variable `SELF_HOSTED_POSTHOG_PROJECT_TOKEN` to its **public** project token
(`phc_…`). Anyone with the image can read it and submit events, so monitor
usage and treat reports as untrusted. Keep Patchy Cloud credentials separate.
Publishing refuses a missing or malformed token and checks the archive against
the configured token before pushing.

Deploy records an explicit request in the run title only for a normal release
of the exact main head at dispatch. On success, the separate **Publish self-hosted
image** workflow checks the Deploy workflow, event, branch, title and full SHA,
then checks that What's new advanced from that commit's first parent and matches
the CLI version. An opted-in deploy with no bump fails publication. Other deploys
skip it. Release numbers can have gaps.

The build job has read access only. It builds that commit without cloud credentials
and checks its revision, release and bundled Postgres setup. A serialized writer
uses the trusted workflow revision, verifies the archive labels and publishes
the tested bytes to the Compose repository. A numbered tag can only be reused
with its original digest. An older rerun cannot move `latest` back.

After the push, a separate job first pulls the numbered image without credentials.
The first push can create a private package. In that case the job stops before
announcing it. Once cleared for distribution, make the GHCR package public and
rerun the failed job. Check a fresh anonymous install from the guide.

The job attaches `patchy-self-hosted.tar.gz` (Compose, installer and updater
from the same commit) to the GitHub release at that SHA. The title and notes
label the public beta. Keep the regular numeric tag and release type so the
latest-release API and download link both find it. Its notes come from the
build's What's new, including the machine-readable
changes that instances check. The announcement includes only whole changes
that fit, with a pointer to What’s new for the rest. If even the newest release
exceeds the machine-readable budget, instances still offer its version and
update command without a change list. A rerun accepts an existing tag only at the same
commit and never marks an older announcement as the latest.

A publication failure leaves production alone. Open the failed publish run and
rerun its failed jobs, or all jobs if its artifact expired. This reuses the
original Deploy event and commit. Never redeploy production just to retry.
`node scripts/self-hosted-publish-rules.mjs` exercises the rules against a
throwaway registry bound to loopback. It never writes to GHCR.

### Updating

Admins see **Update available** under What's new when a newer GitHub release
exists. The check runs once per UTC day. GitHub sees the caller's IP address.
Set `PATCHY_UPDATE_CHECK=off` in `.env.instance` to disable it, or use
`PATCHY_UPDATE_CHECK_URL` for a mirror of the latest release API.

From the installation folder on the Linux Docker host, run the following
with both services running. The update needs local Docker, Compose, standard
Linux utilities including `flock`, and room for both databases and a copy of
the data volume. Keep other writers and Docker operations off the project
until it finishes.

```sh
sh update.sh
```

The updater locks the resolved project, checks the standard roles, database
addresses and volumes, and pulls the requested image before stopping the
server. A pinned `PATCHY_IMAGE` stays pinned. To follow the newest image
again, remove that pin from `.env` before updating. An identical image is a
no-op and a downgrade is refused.

Run `sh update.sh --backup` at any time on the running instance to take the same
verified backup without pulling or changing the image. Both commands interrupt
access while copying the data. Backup alone restarts the same container.

With the server stopped, the updater dumps the platform and company databases
from the bundled Postgres and archives all of `/data`. It reads each dump and
the archive back, checks the inventory and SHA-256 sums, then writes the
manifest last. Keep the whole backup folder private. It contains password
hashes, patch files and the secrets for reading stored credentials. Store a
copy off the machine. Back up `.env` and `.env.instance` separately.

A pull failure leaves the server running. A backup error restarts the previous
server. If the replacement fails, the updater stops it and prints the backup
path. An abrupt machine shutdown can interrupt any step. Inspect the services
and use a verified backup before attempting recovery. A newer server may already
have migrated the data, so keep the original volumes and leave that project stopped.

### Restoring a backup

From the installation folder, or on another host with the three installation
files and the backup folder, run the following with a trusted backup.

```sh
sh update.sh --restore backups/<folder>
```

The script verifies the backup before restoring, then creates a new folder
and Compose project named `patchy-restore-<id>` with fresh volumes and new
database passwords. It refuses an existing target. A published image is
restored by its recorded digest. For a local build, keep the original image
available on the target Docker host. The server starts only after the databases
and files are restored. The previous project is untouched.

The restored project uses loopback on port 8470 unless you pass a free
`PATCHY_PORT` when restoring. It copies `.env.instance` if present. Review
integration and proxy settings, then reapply the public URL and bind address
in the new `.env` before switching traffic. Keep only one instance serving
users. Once verified, run the instance's CLI installer on each client and
`pnpm patchy refresh` in each patch repo.

### Updating by hand

For external Postgres or custom mounts, pull and pin the new image first.
Stop all writers. Use your database provider's tools to back up the platform
database, every company database and their owners and grants. Archive the
entire data directory, including secrets, and save the current image digest
and runtime settings. Test the backup in an isolated environment before
starting the new server. Verify `/healthz/deep`, `/api/release` and a patch
with stored data. If startup fails, stop it. Restore the matching databases
and files into new storage and start the previous image against those copies.
