# Patchy Cloud Development

Pull, change, check, see it work, ship. Everything here runs offline against
this worktree; nothing needs an account. Running the server outside `pnpm dev`,
the execution fleet and the spike deploy live in [Operations](OPERATIONS.md).

## Setup

Use Node 22.22.0+ (`mise.toml` pins 24) and the pnpm version in `package.json`:

```sh
pnpm install
pnpm exec playwright install --with-deps chromium firefox   # browser and packed suites
pnpm exec playwright install webkit                         # on a Mac, the WebKit suite
```

Install pins `workerd`, embedded Postgres and Bun per platform; nothing is
installed globally. In T3 Code, `t3.json` runs the install for each new worktree
and offers start, stop, environment and **Check** actions; import them once from
**From t3.json** in the project actions menu.

## Checks

| Command                 | Runs                                                                                                                       | When                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `pnpm check`            | format, lint, typecheck (tests included), the infrastructure synth and the offline tests                                   | while working; a few minutes          |
| `pnpm verify`           | `check`, then every acceptance suite CI requires except live Clerk, `server-image`, `self-hosted` and `rollback-rehearsal` | before calling a change ready to ship |
| `pnpm verify --changed` | the same, skipping the acceptance suites when only docs, agent files or the runner changed                                 | docs and runner changes               |

`pnpm verify` mirrors CI's jobs: `test (bun)` (`pnpm test:bun`, the offline
tests on Bun, the runtime production runs the server on, leaving out the files
`vitest.bun.config.ts` names as Node-only), `postgres-concurrency`, `cli-smoke` (a
one-second check that the packed harness reaps orphaned processes, the packed CLI
end to end, and the packed Preact runtime), `install` (the installer and CLI on
this machine: each platform's install line, a Node switch, an earlier install
moving, setup's links, a saved key and a file publish against a stub, and the
old-Node refusal), `tier2-smoke` (the packed tier 2 journey), `browser` (tier 1
and 2 pages in desktop Chromium) and `browser-firefox` (the same pages in Firefox). CI runs `install` on Linux, macOS and Windows against
one release packed on Linux, switching between Node 22.22.0 and 26.13.1. Locally
it needs only Node and the release `pnpm --filter patchy build` packs, and it
uses this Node for both sides, so its switch changes only the npm prefix; pass
`--node-a` and `--node-b` to switch Nodes too. It keeps
going after a failure and prints a summary. CI also runs `pnpm test` on Node
22.22.0, 24.22.3 and 26.13.1, `cli-smoke` again on Node 26.13.1, and `clerk-live`
on pushes to `main` and same-repository PRs. The server those suites start runs on
Bun, as production runs it; the CLI runs on Node, as people run it. CI's `server-image`
job, in `server-image.yml`, builds the production image and runs it with
`scripts/server-image-smoke.mjs`, and its `self-hosted` job builds the self-hosted
image, starts `self-hosted/compose.yaml` with `scripts/self-hosted-smoke.mjs`, then
runs [the self-hosted journey](#the-self-hosted-journey) on the same image.
Both need Docker, so `pnpm verify` leaves them out.
It leaves out `browser-webkit` too, which isn't a required check.

On pull requests CI also runs `rollback-rehearsal`. When the PR changes a
capability's `src/migrations.ts`, the handler descriptor schemas
(`packages/api/src/handlers.ts`) or the CLI code that writes descriptors, it
deploys the PR onto data the live release seeded, rolls back to the live
release and forward again, and fails naming the step that broke; otherwise it
passes at once.
Once the PR's CLI writes read-only actions, the PR publishes a tier 2 patch with
one and an agent tool, and the live release must serve it and enforce both. The
live release also ends credentials, by deactivation and Disconnect everything,
and back at the PR the agent connections it ended must stay ended.
[Rolling back](OPERATIONS.md#rolling-back) says what it covers. `pnpm verify`
leaves it out, because it rehearses commits against the commit production runs. `pnpm test:rollback-rehearsal` runs it on HEAD, reading
the Deploy runs with `gh`; `--live <sha>` rehearses against another commit.

CI pins every job to a runner image, `ubuntu-24.04` except `install`'s
`macos-15` and `windows-2025` and `browser-webkit`'s `macos-15`, and every job
that runs the repository's code to an exact Node patch. Bump the patches by
hand in every workflow under `.github/workflows/` that pins one. The server
image's Node is the exact version `scripts/build-server-image.mjs` requires, and
moves with the `node:24-slim` digest in `apps/server/Dockerfile`. Deploy and
`server-image.yml` pin none: `scripts/image-builder-node.sh` reads that version,
so Deploy builds each commit on its own Node.
Bun is pinned once, as the `bun: runtime:<version>` devDependency in
`package.json`, and `pnpm install` downloads it with the lockfile's hashes. It is a
devDependency rather than `devEngines.runtime` because npm, which the packed CLI
tests run from the repository root, refuses a `devEngines.runtime` that isn't Node.
Dependabot doesn't bump it, and pnpm's one-day `minimumReleaseAge` doesn't cover
runtime downloads. To bump it, pick a release at least a day old (`gh release view
bun-v<version> -R oven-sh/bun --json publishedAt`), change the version there and
run `pnpm install` to rewrite the lockfile. Production runs the same Bun, so move
the `oven/bun:<version>-slim` runner in `apps/server/Dockerfile` with it, pinned to
`crane digest --platform linux/amd64 oven/bun:<version>-slim`; the image build
refuses a runner of another version, or one whose `bun` isn't the lockfile's binary.

Format is `bun fmt`, which reads `prettier.config.js` and `.prettierignore` and
checks the whole repo in a fraction of a second. The pre-commit hook is still
`pnpm exec lint-staged`, now running `bun fmt` on what you stage: every worktree of
a clone shares one `.git/hooks`, so the hook's text stays the same across branches
from before and after the switch.
Lint is Oxlint, with its type-aware rules run by `oxlint-tsgolint`; it keeps no
cache and checks the whole repo in seconds.

TypeScript is 7, the native compiler. Builds and `pnpm typecheck` run
`effect-tsgo tsc` (`@effect/tsgo`), the same compiler with the Effect rules in
`tsconfig.base.json` built in; a plain `pnpm exec tsc` compiles without them.
`@effect/tsgo` ships Effect-patched builds of exact TypeScript versions, so a
TypeScript bump waits for a checker release that supports it. For Effect
diagnostics in an editor, point its TypeScript 7 language server at the
patched build: `pnpm exec effect-tsgo get-exe-path` prints it.

For a focused loop:

- `pnpm exec vitest run <files or folders>`; `*.postgres.test.ts` files need
  `--config vitest.postgres.config.ts`.
- `pnpm typecheck:tests` checks every test and harness file in one program,
  about three seconds when warm. Package `src` is checked by `pnpm typecheck`.
- `pnpm exec playwright test -c playwright.tier1.config.ts --project=chromium <spec>`
  runs one browser spec; `--project=firefox` runs it in Firefox, and `--project=webkit` in
  WebKit on a Mac.
- The tier 1 config has three projects, `chromium` (`pnpm test:browser`), `firefox`
  (`pnpm test:browser:firefox`) and `webkit` (`pnpm test:browser:webkit`), and every spec
  runs in each. The `firefox` project turns Fission isolation on, as Firefox ships it. The
  `webkit` project exists only on macOS, where WebKit is Safari's engine: Linux WebKit's
  network stack never notices a dropped HTTP/2 stream, so live updates hang there, and its
  keyboard isn't Safari's. CI runs the three side by side as the `browser`, `browser-firefox`
  and `browser-webkit` jobs, each building what it runs, so each browser passes or fails by
  itself; `pnpm verify` runs Chromium then Firefox. `browser-webkit` runs on a macOS runner
  and isn't a required check: a failure shows red on the pull request and on `main`
  without blocking a merge.

Every vitest run builds core's browser scripts and the shell broker and stages
the packed CLI release once before its workers start; `pnpm dev` builds the same
scripts before it starts the server. The release build reuses its last output when nothing
it reads changed (`PATCHY_PACKAGE_REBUILD=1` forces it), so a single test file
takes seconds.

### Writing tests

- Tests are offline. A fetch guard fails any suite that reached the network,
  even when the code caught the error.
- A package with tests has a `vitest.config.ts` re-exporting `test/`'s config.
  Without one, `pnpm --filter <pkg> test` runs with no Postgres and no guard.
- Cases that launch processes or boot PGlite get a 30-second budget scoped to
  them; pure cases keep vitest's five seconds.
- PGlite has one connection, so locking, contention and cancellation need real
  Postgres: put those in `*.postgres.test.ts`, which `pnpm test:postgres-concurrency` runs.
- Each Playwright worker in the tier 1 browser suite runs one Postgres cluster, and
  every test gets a fresh `patchy` database cloned from a template that the worker
  migrated and seeded once. Teardown drops that database and every company database
  it placed. If a database, role, role setting or connection outlives its test, the
  next test fails, so a spec closes any client it opens itself.
- The tier 1 browser suite's `chromium` project runs desktop Chromium in new headless mode
  (`channel: "chromium"`). Playwright's default headless build, `chrome-headless-shell`,
  keeps a patch's sandboxed frame in the shell's process, so focus and keyboard checks
  can pass there and fail in Chrome. A script that launches its own browser for such a
  check passes the same channel.
- A browser spec passes in every project. Where browsers rightly differ, the spec says how
  beside the line that differs. A skip names what the other browser lacks, as the steps
  that drive Chromium's DevTools protocol do (another layout's keys, an input method, a
  dragged touch, the accessibility tree); "unsupported" is never the reason.
- `tsconfig.test.json` keeps Effect's correctness rules and turns off the style
  rules that steer production code toward Effect services.
- A test that fails with no code cause is flaky. CI does not retry, and a test
  that only passes on rerun is still a flake: every Monday the issue labelled
  `flake-report` lists the tests that failed in CI that week and how often they
  passed on a rerun of the same commit (`scripts/flake-report.ts`). Check it and
  the open issues labelled `flaky` before treating a red check as yours; open a
  `flaky` issue for a new flake with the failing run, and fix the cause, not the
  timeout.

### Live tiers

`pnpm test:clerk` runs the Backend-API and Playwright tiers against your Clerk
development application. They create run-scoped Clerk users and **send real
invitation mail**; teardown deletes the users. `--browser <spec> --headed` runs
one browser spec visibly, and `CLERK_TEST_RUN_ID=<printed id> pnpm test:clerk --cleanup`
sweeps a killed run. Keys come from [your `dev.env`](#clerk-keys); CI uses the
**patchy-cloud-ci** application's keys from repository secrets only. The live
content store suite needs Neon credentials; see
[Operations](OPERATIONS.md#the-live-content-store-suite).

### The self-hosted journey

`scripts/self-hosted-journey.mjs` does what a company does with a
[self-hosted instance](OPERATIONS.md#self-hosted-instances), on an image and new
volumes: setup from the logged link, sign-out and sign-in, an invite link, the
instance's own CLI installed from Home's setup line and logged in, a tier 1 page and
a tier 2 patch opened by two people in their own Chromium contexts, a live query
update, a file upload, sharing narrowed to a team and widened, then a restart, after
which both sign in again and find everything, the admin reads the patch's log with
`patchy logs`, and an MCP client connects over OAuth and reads a row. Each step
prints one line; a failure names the step, what it expected and what came back,
prints the server's last log lines, and saves a screenshot of every open page and
the server's whole log in `.local/self-hosted-journey/` (`--artifacts`), which CI
uploads.

Its checks hold the product to what a person would notice. The live update must
reach the page already open: Chromium's own records show the same patch frame
document, nothing from the page that could fetch the row another way (a runtime
call, a subscribe or replace, or a new stream), and the row in a snapshot of the
page's own live query, sent after the click on the stream its shell already held
for that document. The shell sends none of those on a timer once its queries are
answered, so a healthy page never trips this. While the patch is narrowed to a
team, the teammate outside it gets the 404 page and the admin on it still reads it;
widened, the teammate reads it again. `patchy logs` must answer for the patch asked
for, with the successful calls this run made, and the agent's read must be an entry
that wasn't in the log before it. None of this goes by time, since with Docker in a
virtual machine the server's clock can lag yours.

To run it on an image you built:

```sh
node scripts/build-server-image.mjs --target self-hosted --tag patchy-self-hosted:local --output .local/self-hosted.tar
docker load --input .local/self-hosted.tar
pnpm exec playwright install chromium
node scripts/self-hosted-journey.mjs --image patchy-self-hosted:local
```

To try that build by hand, copy `self-hosted/{compose.yaml,install.sh,update.sh}`
to a new private directory outside the checkout. In that directory put
`PATCHY_UPDATE_CHECK=off` in `.env.instance`, then run
`COMPOSE_PROJECT_NAME=patchy-trial PATCHY_PORT=8471 PATCHY_IMAGE=patchy-self-hosted:local sh install.sh`.
Use the printed link and follow the [operator guide](SELF_HOSTING.md#install)
using port 8471. Local builds omit the reporting key. When finished, run
`docker compose down -v` only in that disposable project to delete its test data.

The image build needs Linux x64, the Node that `scripts/image-builder-node.sh`
prints, pnpm from `packageManager`, GNU tar and crane v0.22.1, which the
`self-hosted` job in `server-image.yml` downloads and checks against its pinned
checksum; `node scripts/build-server-image.mjs --help` lists them. The journey needs
Docker with compose, curl, pnpm and the npm registry, which the tier 2 repo installs
from, and takes a little over a minute, more than half of it the tier 2 repo's first
install.

The CLI can reach only the instance the journey started. It runs outside any
checkout with `--api-url` on every call, and Home's install line runs in a shell
only once it is exactly the line that instance is meant to give; then `patchy
status`, given no address, must find the instance in the state the login saved.
Every child gets a small environment of its own instead of yours: the CLI, pnpm and
the install line a throwaway home, state directory, npm prefix and temporary
directory, all inside one directory the run removes, and none of your `PATCHY_`,
npm, pnpm, Node, proxy or curl settings; Compose reads its own private env file and a copy of the
shipped configuration, away from any local operator settings. Playwright runs in the journey's own process, so your `DEBUG`,
`DEBUG_FILE`, `PWDEBUG` and `SELENIUM_REMOTE_URL` are cleared before it loads. The
compose project gets a random name and is taken down with its volumes, tried again
after a takedown that fails or times out even when nothing is left right after it.
The journey disables telemetry, feedback and update checks. Setup and login codes, invite and setup line
secrets, OAuth codes and tokens and passwords are masked in everything it prints or
saves, and a page that shows one gets no screenshot.

Connecting an agent makes the instance fetch the client's metadata document, and
only from a public address, so the MCP client presents its own,
`scripts/self-hosted-journey-client.json`, from this repository's `main` branch on
GitHub: a change to it reaches the journey once it lands there, and
`ClientDocuments.test.ts` checks the committed one against the instance's rules.
`--client-document <url>` presents another public document, one listing a
`http://127.0.0.1` redirect.

While the stack is open, its PR jobs pass `--client-document` with the first-party
document on `ci/self-hosted-journey-client`. Keep that branch through the final
stack checks. Once the main document is live, remove the temporary document and
the `JOURNEY_CLIENT` override together.

### Upgrading and restoring a self-hosted instance

```sh
node scripts/self-hosted-upgrade.mjs --image patchy-self-hosted:local --base HEAD^
```

This runs the journey in two halves. `--keep` leaves both patches, a file,
two users and a logged-in CLI. The updater runs on that install. `--resume`
checks the new image revision, upgrades the CLI and repeats the browser,
file, log and MCP reads. The test restores the backup into another project
and repeats the reads with the original image and CLI. It refuses a corrupt
archive and an existing restore target.

Use `--previous IMAGE` instead of `--base REF` for a prebuilt baseline.
Before the first published image, CI builds the first parent. When that
commit predates the split journey, the candidate supplies the journey and
updater. The two builds can have the same release number. For the first
upgrade between published versions, set `UPGRADE_SOURCE` to `published` in
`server-image.yml` once an older numbered image exists. That makes main and
manual runs require the registry. A listing, login or pull failure fails
the job. PRs keep using their base without package access.

## The local instance: `pnpm dev`

`pnpm dev` runs a complete Patchy Cloud for this worktree: embedded Postgres,
migrations, the seeded **Patchy Dev** company, the packed `patchy` release and
the server. It returns when `/healthz` answers and prints the plan:

```
Patchy Cloud dev instance for /home/you/patchy-cloud
  API       http://127.0.0.1:29276  (PATCHY_API_TOKEN=patchy-dev-token)
  Sign in   http://127.0.0.1:29276/dev/sign-in  (dev personas, any email)
  Postgres  postgresql://postgres:postgres@127.0.0.1:29277/patchy
  State     /home/you/patchy-cloud/.local/dev  (env, plan.json, dev.log)
  Pids      supervisor 80419, server 80457, postgres 80443
```

Starting is idempotent and the processes outlive the shell, so an agent starts
once and keeps using the instance. Ports come from a hash of the worktree path,
so worktrees run side by side; use the printed URL, not a remembered port. The
server is not watched: after a code change, `pnpm dev stop && pnpm dev`.

The runner, its supervisor and the server run on the Bun that `package.json`
pins, as production's server does. The CLI runs on Node, as on people's
machines, and so do the release builds. They take the first `node` on `PATH`,
which must be Node, not Bun: an environment's `bin/node` links to it, and its
workspace's `mise.toml` pins its version.

| Command                                       | What it does                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                    | Start (or confirm) this worktree's instance and print the plan; `--json` for scripts.              |
| `pnpm dev --clerk`                            | The same, signing people in through Clerk; see [Signing in with Clerk](#signing-in-with-clerk).    |
| `pnpm dev --dry-run --json`                   | Print the plan this worktree would run with; touches nothing.                                      |
| `pnpm dev status`                             | Exit 0 only when the recorded processes are alive and `/healthz` answers.                          |
| `pnpm dev stop`                               | Stop the instance; its data stays.                                                                 |
| `pnpm dev logs`                               | Print `dev.log`: every process's lines, wide events and startup failures.                          |
| `pnpm dev reset`                              | Stop, wipe `.local/dev/` and start fresh.                                                          |
| `pnpm dev up [scenario]`                      | An environment: a scenario's company, people and patches, a logged-in CLI and an agent workspace.  |
| `pnpm dev open <person>`                      | A browser window with its own profile, signed in as one of the environment's people.               |
| `pnpm dev shot <person> [path]`               | A full-page PNG of a page as one person, with its HTTP status and browser errors.                  |
| `pnpm dev mcp-token <person> --client <name>` | An agent connection for one person, minted into this instance's database, and its access token.    |
| `pnpm dev compare <person> <path>...`         | Pages before and after as one person, from throwaway instances at both commits, laid out for a PR. |
| `pnpm dev film <person> <flow>`               | A Playwright flow recorded before and after, as captioned mp4s side by side, for a PR.             |
| `pnpm dev transcript <script>`                | CLI lines run before and after as the scenario's signed-in CLI, compared line by line, for a PR.   |
| `pnpm dev trial "<task>"`                     | A fresh agent tries a task before and after, as the scenario's publisher, logged for a PR.         |
| `pnpm dev eval --only-head`                   | Sandboxed builders take the eval suite's tasks; what they publish is graded into a scorecard.      |
| `pnpm dev down`                               | Stop everything the instance or environment started and delete what it made.                       |

`pnpm --silent dev … --json` keeps pnpm's echo out of the JSON. One
`relation "schema_migrations" does not exist` line in a fresh `dev.log` is
expected. `reset` deletes
the database and published content: use it when a baseline migration was
rewritten under an existing instance or the data is suspect, never to repair a
live database.

The platform migrations were squashed before launch into one baseline per
capability, ids 1 to 8. An instance created before the squash refuses to start:
its ledger disagrees with the record, and the migration error says to run
`pnpm dev reset`, which wipes its data. Any failed migration, such as a
duplicate id or a step's SQL error, stops the start: `pnpm dev` prints which
step failed and why, and `dev.log` keeps it.

### Signing in and the CLI

People sign in as **dev personas**: `/dev/sign-in` lists everyone, and
`/dev/sign-in?as=<email>&return=<path>` signs in as any email, including one
that was only invited. Invitations are recorded, never mailed. Personas run
only in development on a loopback origin, and the server then listens on
`127.0.0.1` only. A switch that another site sends the browser to
(`Sec-Fetch-Site: cross-site` or `same-site`) is refused, so a page can't
change who you are mid-consent. Opening the URL yourself, `curl`, and
`pnpm dev open`, `shot`, `film` and `compare` send `none` or no header and
keep working. An instance whose `.local/dev/personas.env` also holds
`PATCHY_DEV_PERSONAS_KEY`, as `pnpm dev eval`'s does, opens `/dev/sign-in`
only with `key=<it>` and otherwise answers 403 without naming anyone.

The seed's dev user and every scenario person start past the **terms prompt**,
as if they had signed up under the current terms, except a scenario person
marked `termsPending`: `team`'s Cleo gets it on her first page in a browser and
keeps getting it until she accepts. A persona with a new email records the
acceptance when it creates or joins a company. The prompt answers only a
browser's page load, so `curl` and the CLI never see it, while `shot`, `film`
and `compare` do.

`pnpm patchy` runs the CLI from source and finds this worktree's
`.local/dev/env` from any directory beneath it. A command uses
`PATCHY_API_TOKEN`, then a stored login for the instance, then the seed's
**Dev Machine** key, which publishes as `dev@patchy.local`, the admin of
**Patchy Dev** (`patchy-dev`). `--api-url` bypasses discovery and the seed. Set
`PATCHY_STATE_DIR` to keep a check's logins out of your shared `~/.patchy`.
For `curl` or `psql`, load the env in a separate shell:
`set -a; . .local/dev/env; set +a`.

**Agent connections without consent.** `pnpm dev mcp-token <person> --client <name>`
mints an agent connection for one person straight into this instance's
database and prints its access token, for launchers that take a pasted token.
`<person>` is any email of someone in the database, or an environment person's
key or first name; `--json` adds the connection's id, name and site. The token
is the `work` credential, so the CLI's API answers it 401. It lasts a year
instead of an hour, and the connection ends as any other does: disconnected,
after 30 days without a call, or when its person's credentials end. Nothing
else mints one without consent, and no route does. Agents use it at the door,
`<url>/mcp`, where `<url>` is the plan's API URL: the door answers only its own
`Host`, so an environment's door is at its `<label>.localhost` host, never the
`127.0.0.1` alias, and a browser page may call it only from that origin. An
environment's `worker-codex` launcher mints one for you and hands it to Codex;
`--enable mcp_2026_07_28` switches Codex to the newest MCP revision.

**Connecting through consent.** An MCP client opens the consent page at
`/oauth/authorize` with its client id, a redirect its document lists, an S256
PKCE challenge and its state. The instance fetches the client's metadata
document from the internet: Claude Code's is
`https://claude.ai/oauth/claude-code-client-metadata`, whose redirect is
`http://127.0.0.1:<any port>/callback`. Turn agent access on in Settings first,
or the page says it's off; a scenario can start with it on. An environment's
`worker-claude` launcher is Claude Code connecting this way. Allow sends `code`, `state` and `iss` to the
redirect, and the code exchanges at `/oauth/token` on `127.0.0.1`; Deny sends
`error=access_denied`. The page and its answers are limited to 10 a minute per
address once signed in.

**The desktop app's window.** Start the runner with
`PATCHY_DESKTOP_CLIENT_ID=<client document URL>` (`pnpm dev` or `pnpm dev up`;
a running instance takes it once stopped with `pnpm dev stop` and started again) and the instance treats that
client as the desktop app: any document on the internet whose redirect is a
loopback one will do, the real app's
`https://patchyhq.com/desktop/client.json` included. Its consent page says its
window will be signed in, the metadata at
`/.well-known/oauth-authorization-server` names it, and its code exchange with
`resource=<url>/mcp` also answers `patchy_browser_sign_in`, an address at
`/dev/browser-sign-in` that signs a fresh browser in as the code's person once,
within a minute, and lands on Home. OPERATIONS' **Desktop app** has the rest.

**Beta links.** With the env loaded,
`PATCHY_PUBLIC_BASE_URL=$PATCHY_API_URL pnpm beta-links create --for Acme` prints
a link on this instance, and `pnpm beta-links list` follows it. Entering an
email on its page records the invitation instead of mailing it; sign in as that
email (`/dev/sign-in?as=<it>`) to reach create-or-join with Acme filled in.
`resend` and `revoke` ask Clerk with `CLERK_SECRET_KEY`, so they exercise only
on a `--clerk` instance, where the page's invitations are real too.

The seed holds identity rows only; a fresh portal shows the guide to a first patch.
`pnpm seed:dev` publishes two single-file pages, one with a script.

### Seeing what a person sees

Company pages answer a cookie-free request with the sign-in door, so read them
as a person. Two `curl` calls do it for server-rendered pages:

```sh
url=http://127.0.0.1:29276   # the plan's API URL
curl -s -c /tmp/jar -o /dev/null "$url/dev/sign-in?as=dev@patchy.local&return=/"
curl -s -b /tmp/jar -i "$url/patchy-dev/plan"
```

A patch's own content renders in a sandboxed frame, so use a browser for it:
`pnpm dev shot <person> <path>` writes a full-page PNG under `.local/shots/`
and prints the final URL, status and every console error and uncaught
exception from the page and its frames. `<person>` is any email, or an
environment person's key or first name.

First-party pages compose core's UI system: tokens, helpers and five page
templates (`.agents/skills/ui-consistency/SKILL.md`). The local instance serves
its gallery at `/~ui`, every helper in its states and one page per template at
`/~ui/<template>`, only while personas sign people in; production has none.
`pnpm dev shot <person> /~ui` captures it. `pnpm check` holds pages to the
system: its tests fail a colour, type role, corner, shadow or control height
the app's stylesheet writes outside its token block, and a helper core exports
that the gallery doesn't draw, and `pnpm lint` fails a page module that styles
itself or draws a button, badge, notice or field by hand. `pnpm ui:report`
lists the stylesheet's values off the tokens, by chunk, while you fix them.

### Titles' typeface

Production sets titles in Cabinet Grotesk, which isn't in the repository: its
file comes from a private bucket ([Operations](OPERATIONS.md#the-display-font)).
Without it, as in CI, evidence instances and most checkouts, titles are Geist
and pages declare no face for it, so nothing is fetched and nothing fails.
Someone with read access to the bucket, as Patchy's administrators have, can
put the file where the server looks, beside the committed fonts, and restart:

```sh
aws s3 cp "s3://patchy-fonts-$(aws sts get-caller-identity --query Account --output text)/$(jq -r .sha256 packages/core/fonts/display-font.json)/CabinetGrotesk-Extrabold.woff2" packages/core/fonts/
pnpm dev stop && pnpm dev
```

The file is ignored by git; keep it out of commits and anywhere else that is
shared. The server refuses to start if its bytes aren't the pinned ones, and
the `/~ui` gallery names the face titles are drawn in. Tests don't depend on
it.

### Environments: `pnpm dev up`

A scenario patch can specify `teams: ["design"]` using existing scenario team keys; its owner must belong to one of them. `up` publishes the first version with that audience. Brightline’s `design-review` demonstrates this: Allison owns it, Priya (Design) can open it, and Marcus (Engineering only) cannot.

An environment is this instance plus what a multi-person check or demo needs:

- **People** from the scenario, signed in with `pnpm dev open <person>`,
  `pnpm dev shot` or the personas page.
- **Its own host**, `http://<label>.localhost:<port>`, where the label is the
  worktree's folder plus a hash of its path, so cookies never mix between
  worktrees.
- **A CLI that already publishes**, installed from the instance's release in its
  own folder and logged in as the scenario's publisher. `~/.patchy` is untouched.
- **An agent workspace** under `$XDG_DATA_HOME/patchy-dev/<label>/`, outside the
  worktree so this repo's `CLAUDE.md` never loads there. Its `agent` launcher
  starts Claude Code as a Patchy user who has already set up: the Patchy skill,
  the environment's CLI first on `PATH`, and pre-approved `patchy` and `pnpm`
  commands; arguments pass through, e.g. `…/agent -p "<task>"`. It loads no
  `CLAUDE.md`, `AGENTS.md` or rules from the folders above the workspace, your
  HOME's included, and ignores your shell's `PATCHY_API_TOKEN`, so it publishes
  here as the scenario's publisher.

  The workspace's own `CLAUDE.md` says "Make each new patch or page directly in
  this folder", so the agent's new work lands beside the scenario's repos, where
  `down` removes it, and never in your `~/Patchy`. `up` writes it when it is
  missing and never over one that exists. The launcher sets `PATCHY_API_URL` to
  this instance: a command in a repo bound to another one, production included,
  is refused with an instance mismatch before anything is sent. It's a guard,
  not a sandbox: an explicit `--api-url` still wins, and so does the
  `.local/dev/env` of another checkout running `pnpm dev`, which only ever names
  a local instance. Each session starts clean, with auto memory off and a temp
  folder of its own, made in `$TMPDIR` or `/tmp`; a later launch deletes it once
  that session has ended. Sessions can run side by side; one builder agent per
  patch is the norm, and nothing enforces it.

  Its commands still run as you, with your HOME and npm prefix, so never give it
  the portal's setup line or have it run `patchy setup`. The setup line replaces
  your global `patchy` with this instance's release, and both replace the Patchy
  skill your own agents load from `~/.patchy/skills`, `~/.agents/skills` and
  `~/.claude/skills`. `down` undoes none of it. To watch an agent set Patchy up,
  give it a throwaway machine: see **Front door and onboarding** under
  [What to exercise for a change](#what-to-exercise-for-a-change).

- **Worker agents**: people's own agents using the environment's patches
  through Patchy MCP at `<url>/mcp`, as a person's Claude Code or Codex would.
  A patch's agent area is what they reach, so they need a tier 2 patch with an
  `agent/` folder and agent access on in Settings; `brightline` has both. The two
  launchers sit beside `agent` and start in the environment's `workers/`, an
  empty folder of their own, behind the same guard and with a temp folder per
  session. Their CLI state never logs in, so they reach Patchy only through the
  door. Both name the door `patchy-dev-<hash>`, the hash of this worktree's path,
  and pass your arguments through.

  `…/worker-claude` is Claude Code connecting through consent. Run `/mcp`, pick
  the server and Authenticate; the consent page opens in your browser, where you
  sign in as one of the scenario's people and Allow. It loads only that server
  and none of your settings, skills, plugins, connectors or instruction files,
  with auto memory off and Claude Code's default permissions, so it asks before
  every call. Claude Code keeps the sign-in in your own
  `~/.claude/.credentials.json`, whatever the config, keyed by the server's name
  and address: one entry for this worktree's address, which the next sign-in
  there replaces. `down` leaves it: your running
  Claude Code sessions rewrite that file when they refresh, and a second writer
  could lose a refresh and sign you out. Before `down`, `/mcp` › the server ›
  Clear authentication removes it. Trusting the `workers/` folder is recorded in
  your `~/.claude.json`, as for any folder.

  `…/worker-codex <person>` is Codex as that person, a key, email or first
  name. Each launch mints a new agent connection with
  `pnpm dev mcp-token <person> --client Codex`, listed on that person's Your
  machines, and hands its token to Codex in its environment only. Codex runs on
  a home of its own: `CODEX_HOME` is the environment's, whose `config.toml`
  names only the door and turns off your account's apps and plugins, and
  `HOME` is the session's temp folder, so your `~/.codex` config and
  `AGENTS.md`, your skills (`~/.agents/skills` included) and your shell profile
  never load. Your Codex login is linked in, so a refresh is written to it as
  another session of yours would write it; with no login of yours, Codex signs
  in inside the environment and `down` deletes it. One task without a person:
  `…/worker-codex jordan exec --skip-git-repo-check "<task>" < /dev/null`.
  `exec` can't ask before a change, so it refuses `change_patch` unless you add
  `-c 'mcp_servers.patchy-dev-<hash>.tools.change_patch.approval_mode="approve"'`.

[`scenarios/`](../scenarios/README.md) lists the scenarios: `team` (the default)
is three people, one yet to accept the terms, and no patches; `brightline` is a five-person agency with tier 2
patches and a single-file tier 1 page, agent areas on two of its tier 2 ones and agent access on, and takes
about a minute; `dense` is Brightline Studio at full size, for first-party pages in every state:
patches owned across the studio with their history, retired and deleted ones, guests both ways,
deactivated and invited people, and every integration's connections written offline in each state,
in about three and a half minutes; `pidgeon` is Lumen Bikes with `pidgeon/support` connected to a
new Pidgeon test inbox holding customer mail, and a tier 2 Support desk whose
actions answer it; `patchy dev` in its workspace reads that inbox's mail through
this instance and simulates its sends; `attio` is Northwind Sales with
`attio/crm` connected to Patchy's probe workspace on Attio; `github` is Northwind
Platform with `github/platform` seeded from the developer's development GitHub App;
`notion` is Brightline Studio with `notion/wiki` written offline, a canned Tasks
and Projects schema and no token; `imap` is Fernhill
Supplies with `imap/invoices` connected to a dev mailbox in Docker on this machine,
holding the scenario's supplier mail; `models` is Juniper Works with an OpenAI
and an Anthropic provider, a decision role on the first and a text role on the
second, seeded offline, and a tier 2 Request triage whose one action calls both,
against the dev runner's fake provider; `model-roles` is the same two roles with
no patches and agent access on, for eval tasks that call a role;
`guests` is Harbor Works
with a tier 1 and a tier 2 patch, both shared with Jo at a second company, Pine
Studio, and brightline shares Kudos with Taylor at Cedar Works. `up` shares a
patch's `guests` through the CLI as the publisher. `up` is idempotent and resumes a
failed run. Run on a plain personas instance, it turns that instance into the
environment, keeping its data but moving it to the environment's host; a
`--clerk` instance has to go `down` first.
`down` stops the workspace's patch dev sessions and the persons' browsers
before deleting anything.

### Showing a change in a PR

`pnpm dev compare`, `pnpm dev film`, `pnpm dev transcript` and `pnpm dev trial`
show a change before and after, for a PR body. All four run on **evidence
instances**, never this worktree's own: two shared
clones of the repository under `$XDG_DATA_HOME/patchy-dev/<label>.evidence/`,
one at the base and one at `HEAD`, each brought up by its own runner on fresh
scenario data. When the command ends, however it ends, both are taken down and
their data deleted; the checkouts and their `node_modules` stay, so the next
run skips the clone. One run at a time per worktree: a second fails at once,
and so does `pnpm dev down`, which otherwise deletes the checkouts too.

- **Before** is where `HEAD` left `origin/main`, or the PR's base branch with
  `--pr`, or `--base <ref>`. **After** is `HEAD`. Uncommitted changes and new
  files aren't included, and `--pr` refuses to run with them.
- **The scenario** is this worktree's environment's, or `team`; `--scenario`
  picks another. A base that can't set it up, or lacks the person, shows after
  only and says why.
- **Output** lands in `.local/shots/<run>/`: the PNGs or videos, and the PR
  section as markdown. `--pr <number>` puts the section in that PR's body and
  uploads the files it references; its head must be `HEAD`. Without `--pr`
  the command prints the `gh pr edit` line that would. `--json` prints the
  commits, files, statuses and section.
- **Prerequisites:** Playwright's Chromium, from
  `pnpm exec playwright install chromium`, for `compare`, `film` and a
  scenario whose patches load sample data, such as `brightline`; for `film`, an
  `ffmpeg` built with libx264; for `--pr`, gh 2.102 or later, signed in with
  write access to the repository. Each command checks its own before anything
  starts; a missing Chromium fails a scenario's sample data as its side comes
  up.

`pnpm dev transcript <script>` runs a script of shell lines on each side as
the scenario publisher's signed-in CLI. Each non-blank line is a command, and a
`#` line captions the commands after it. Each line runs in its own `bash -c`,
stdin closed, from the side's agent workspace, with the runner's closed
environment: the side's `bin` first on `PATH`, its `PATCHY_STATE_DIR` set, and
nothing else from your shell, so an exported `PATCHY_API_TOKEN` or
`PATCHY_API_URL` can't steer it. Only files carry between lines; chain with
`&&` on one line. A non-zero exit is recorded and the script goes on. A line
past `--timeout` (60 seconds) is killed and recorded; on `HEAD` that fails the
command and publishes nothing. A line that runs `patchy setup` or installs
globally is refused before anything starts, since lines run as you; the check
catches the plain forms, not every way to write them.

Before comparing, each side's origin becomes `<origin>`, its environment
folder `<env>`, its checkout `<checkout>` and your home folder `~`, each also
in its resolved, `~/…` and `~<user>` forms; every other difference stays. One sanitizer redacts what it collected before anything is
written: the values in each side's CLI state, read before the run, while each
line runs and after it (so a login code a later `patchy logout` clears is still
known), anything shaped like a machine token (`pp_…`) or a login code, any
email address outside the reserved domains the scenarios use (`.example`,
`patchy.local`), written with `@` or `%40`, and secret-named variables the
runner passes. A headers variable, any named `…_HEADERS` such as
`ANTHROPIC_CUSTOM_HEADERS`, is redacted whole and header by header: one
`Name: value` a line, as Claude Code reads them, each value everything after
its line's first colon. The model provider's address, `ANTHROPIC_BASE_URL`, is
redacted whole, with any credentials in it, and by its host with and without
its port, unless that host is this machine's own; a bare name with no dot,
like `gpubox`, only with its port. The section says which matched. Redaction is a backstop, not a guarantee; read the section before publishing.

`pnpm dev trial "<task>"` gives a task, in a person's words, to a fresh agent
on each side: the `agent` launcher, run without a person. The task goes
in on stdin to Claude Code's `-p`, with its stream-json events, `--max-turns`
(30), `--no-session-persistence` and auto memory off, and the run is stopped
after `--minutes` (10). Both sides run at once. `--model` passes through to
Claude Code; the default is `sonnet`. Its environment is the runner's closed
one, plus only what Claude Code needs to reach its models. Your model
provider, when you use one, comes as an eval's builders get it
(`ANTHROPIC_BASE_URL`, with `ANTHROPIC_AUTH_TOKEN` or
`ANTHROPIC_CUSTOM_HEADERS`, from the environment, `dev.env` or the `env` of
Claude Code's `settings.json`), since the launcher loads none of your
settings. It signs in as your own Claude Code does: your HOME, which holds
its login, is already there, and `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY` and
`CLAUDE_CODE_OAUTH_TOKEN` pass when set. The launcher's limits hold: its
commands run as you, so a task that mentions `patchy setup` or the portal's
setup line is refused, and `patchy setup` and global `pnpm add`s are denied to
the agent. The launcher pre-approves only some commands, and with no one there
to approve the rest, those are denied and the log says so. Both sides run
this checkout's launcher and workspace `CLAUDE.md`, written over each side's
own, so whatever commit built a side, its agent has the same limits: new work
in the side's workspace, `PATCHY_API_URL` at the side's instance and a temp
folder of its own. The launcher isn't a sandbox: `node`, which it
pre-approves, can read whatever you can.

Of the agent's event stream only a filtered log is kept: whether it finished
and its final answer cut to a sentence or two, each tool call with commands'
exit codes, one line per failure, and the counts of commands, failures and
help lookups. Its reasoning, what its commands printed and the session itself
are never written. The sanitizer reads each side's CLI state every 100ms while
the agents run and after each tool call, and redacts and normalizes every
string before it is written. It also redacts who the agents act as: the email
of the Claude account they sign in with, from `claude auth status`, which
Claude Code puts in its agent's context, and git's `user.email`. An agent on `HEAD` that errors or exits without
a result publishes nothing and fails the command.

A cold run takes under a minute on `team` and about two on `brightline`, plus
a trial's model runs. The `patchy-dev-loop` skill says how to write a flow and
a script; the `pr-evidence` skill covers what each command shows.

### Measuring how agents build: `pnpm dev eval`

`pnpm dev eval` measures how well agents build on Patchy from what we hand
them: the global skill, the project skills, the `AGENTS.md` template and the
CLI's help and errors. A fixed suite of tasks, each a request in a person's
words, goes to each **builder** a number of times, and what the builder
publishes is graded. The builders are deliberately not the most capable
settings: Claude Code with Sonnet 5.5 at `--effort high` (`sonnet`) and Codex
with GPT-6.1 Terra at `model_reasoning_effort=high` (`terra`), each in its
real CLI, headless. It runs each task on both sides, the base commit and
`HEAD`, and shows each figure as base → head; `--only-head` runs `HEAD` alone.
The base is where `HEAD` left `origin/main`, or `--base <ref>`. After the
builds, two judges review what each run published.

- **The sandbox.** Each builder runs in `bwrap`: the system read-only, a
  private `/tmp`, and a HOME of the run's own at `/home/builder`. Nothing else
  of this machine is mounted: no home folder, no Patchy checkout, no tool
  installs, no personal agent settings, skills or instructions. Inside, each
  harness has every permission, so a failure measures Patchy rather than a
  permission prompt.
- **The network.** The sandbox has a network of its own with only loopback,
  so nothing on this machine's network is reachable: not the instance's
  Postgres, not other worktrees' instances, not the LAN. A bridge in the
  sandbox serves two Unix sockets on loopback: the instance's port, and a
  proxy (`HTTPS_PROXY`) to the public internet that refuses loopback, private,
  shared and link-local addresses. Your Claude Code and Codex model providers'
  endpoints, their hosts and ports, when you use them, are the only private
  addresses it lets through.
- **The instances.** One evidence instance per side, on `team`, each with its
  own network, builder home and database, whose personas door is keyed: only
  the grader can sign anyone in, so builders verify through `patchy dev`'s own
  viewers, as builders can in production. Both sides must come up, and a side
  whose door signs one of its people in without the key, or with a wrong one
  (a commit from before the keyed door), stops the suite before any setup.
  Each side first builds one uncounted run, repeat 0, so neither side's
  measured runs pay its cold start; it is kept in `runs/` and left out of the
  scorecard, and a warm-up that couldn't run, twice, stops the suite. So a
  suite starts more builds than it scores: one warm-up per side, of the first
  task the side runs with the first builder, and a second try of every `infra`
  run, a warm-up's included. Neither can be skipped, so budget each builder's
  model provider for them. Runs
  alternate sides, and which side goes first alternates by repeat. Tasks,
  fixtures and checks come from this checkout for both sides, so they're
  graded alike.
- **A builder's HOME.** A template per side, set up as a person sets up:
  Node from its release tarball, pnpm, Claude Code and Codex from npm (pinned
  to the versions this machine has, `latest` for one it lacks, and recorded),
  the instance's `install.mjs` (which runs `patchy setup`, so the skill is
  where each harness looks), and a tier 1 and a tier 2 `patchy init` to warm
  its pnpm store, published by an identity seeded from this checkout's `team`
  and retired afterwards. Base installs exactly the versions head did, and a
  difference stops the suite. Each run gets a copy-on-write copy, logged in as
  its own publisher.
- **A run's identities.** Each run seeds its task's scenario again, every
  company handle suffixed with the run's id and every email plus-addressed with
  it, so runs share the instance without seeing each other's patches or
  colliding on names. Its people all start past the terms prompt, `termsPending`
  or not, and are deactivated once it is graded.
- **A run's model roles.** A task scenario's `models` are seeded into each
  run's company as `up` seeds them: its providers with invented keys, sealed
  with the side's own keys from its state, and each role on its provider. A side
  gives its runs roles only when both hold: its own discovery, asked once as the
  eval's boot identity, offers `models`, and its running supervisor's fake model
  provider keeps a record of itself on loopback (`models.jsonl` in the side's
  state, whose first line names that supervisor), as the fake that supervisor
  hands its server as the only place model calls go. A side without either,
  such as a base from before the record or one whose instance had the live
  providers, runs no task whose scenario has roles, and the scorecard says
  which didn't run there and why. Before the builder starts, the run's
  publisher lists its connections with its own CLI; a role it doesn't see
  connected fails the run's setup, so it is `infra`, never the builder's. The
  keys stay in the runner's process, and a builder reaches the fake only
  through its side's instance, as any caller does. Model-role tasks name
  `model-roles`, whose patches declare no connections.
- **The unattended line.** Every task ends with the same sentence telling the
  builder nobody will answer questions. A run that ends on a question without
  publishing is `asked`.
- **Grading** reads what was published, not the builder's folder: the most
  recently published patch in the run's company has to be served, its
  published source (pulled into the run's HOME) has to pass `pnpm typecheck`,
  a colleague has to see it render with no console errors or failed calls
  during grading, and the task's own checks run as the run's people. Desktop
  and phone screenshots are kept. Grading's own commands run in the sandbox
  with the run's HOME and network alone, never a harness's variables or
  credentials, since they run the builder's code. Every run on a side reaches
  its instance from one address, so builds and grading would share that
  address's protected API budget, 60 attempts a minute by default, and a
  builder throttled by its siblings would spend turns on it or give up, which
  the eval isn't measuring. So each side's runner starts its server with
  `PATCHY_PROTECTED_API_RATE_LIMIT_PER_MINUTE` raised to 6,000, which the
  supervisor hands the server only when it was started with it, so the limit
  doesn't trip in a run; a base from before that keeps the default, and an
  ordinary dev instance keeps 60. A check can also run an agent tool
  through `patchy dev agent` in the published source, as its builder would,
  its calls in one command that starts `patchy dev` once and stops it after,
  and read a step's model calls: Patchy's journal for the run's company, each
  call with the handler call it was made in, and the fake provider's own
  record of the requests that came with the run's own provider keys (each
  entry marks its key, never holds it) and carry the check's `[fake:tag=…]`,
  with what it answered each. It reads once they settle: nothing pending or
  running, the journal's answered and rate-refused calls matching the fake's
  answers and 429s for the run exactly, and nothing new for 2 s once every
  tagged request was served and none refused, or 12 s otherwise, past the
  fake's `retryAfter`. A page still working 90 s after the step fails its
  check as never stopping, and so does one the barrier waits on that never
  stops writing; records that disagree, a call stuck past its deadline, or a
  record that can't be read are `infra`, never a verdict. A refusal the check
  expected excuses its handler call, as `handler_error` or as the `failure` a
  relayed refusal is journaled as, and, for a relayed one alone, the browser's
  own 429 line for it, one allowance per expected refusal in the check.
  Model-role checks grade what each request got, and a page's text only where
  it shows an answer only the fake could have chosen.
- **Outcomes.** `built`, `asked`, `gave-up`, `timed-out`, or `infra` when setup
  or the model provider failed: retried once, and never counted against a
  builder. A run passes when it built and every check passed.
- **Judges.** Opus 5.5 at `xhigh` in Claude Code and GPT-6.1 Sol at `xhigh` in
  Codex review every run that published, in the same sandbox, on a network
  that reaches their model providers and nothing else, with their harnesses'
  web tools off: no instance, and not the public repo that holds the skills. The scoring pass is blind: the task's words and
  rubric, the published source without its agent instructions and with its
  instance renamed, the screenshots, the check results, and this checkout for
  how Patchy works, the same for both sides, with every skill folder, release
  archive, build cache and agent file masked wherever it is, its git history,
  local state and the calibration labels too. It is staged under an anonymous name, so no
  path says the side or the builder. Each judge scores fit, platform,
  correctness, UX and code from 1 to 5, with findings. For findings of medium
  severity or worse, an attribution pass reads the skills the builder had and
  its log and says which text plausibly led there, or what was missing: a
  hypothesis for the next edit, never a score. A pass with no answer is tried
  once more; a judge that still can't answer is noted on its run, and the
  suite and its scorecard stand without it. The scorecard shows each
  dimension's mean, base → head, the verdicts it rests on, and the runs whose
  judges are 2 or more apart. Judging a change to the platform itself reads
  `HEAD`'s code for both sides.
- **Calibration.** `pnpm dev eval --calibrate` has both judges score the
  labelled builds in `scripts/dev/eval-calibration/`, blind, as in a suite,
  and fails unless each ranks every pairing in its `expectations.json` the
  labelled way. Run it after changing the judges' prompts, a rubric or the
  labels.

**Tasks** each name a scenario, the request in a person's words, and a
target: a new repo patch or page, or one of the scenario's patches to change.
For those, before the builder starts and untimed, the run's publisher
publishes the scenario's patches into the run's company through the run's own
CLI, as `pnpm dev up` does, with their sample data and guests; the builder
finds only the target's repo in `~/Patchy`, and grading needs a version newer
than the staged one. Checks act as the run's people in a browser and, through
Patchy MCP, as their agents; to try a rule against the server, a check holds
back a change one person's page sends and sends it as another first. A
check can act as the run's guests at the scenario's other companies too, and
since a builder can't look someone up at another company, a task's words
write `{email:<key>}` for that person's address in the run; the judges read
it as "<key>'s email". The suite: `cheers` (one shared count),
`spend-approvals` (tier 2: receipts, and only admins decide),
`broken-handler` (fix `kit-room`'s failing Kit loans), `kudos-agents`
(agent tools on `brightline`'s Kudos), `war-room`, the reference for the
hardest builds: a live incident room on `brightline` where only the commander
or an admin resolves, Taylor at Cedar Works works incidents as a guest, and
agents never resolve a SEV1, and two on `model-roles`, whose requests each
carry a tag and a pick (`[fake:pick=<n>]`), so the fake answers each its own
way. `triage-one` is a single call: an agent tool that routes a support
request through the company's decision role, given two requests with
`patchy dev agent` and two through Ben's agent on the published patch; it
passes when the fake decided each on at least two questions, its team and
how urgent it is, and the tool's answer to each carries both. A refusal of
the check's arguments by the tool's schema is `infra`; the patch's own
refusal is the tool's answer. `triage-rows` is a call per row: a page that
collects requests and triages every waiting one with a button. Ben adds
three, one carrying the fake's rate marker, and presses it, the barrier down
and the page open until the calls settle, since a page can run its loop over
the rows itself. It passes when the fake decided each ordinary request on its
team and urgency and only refused the marked one 429, each answer shows on its
own row after a reload, and the refused row reads differently from before the
press without showing another request's decision; then a second press sends
nothing already answered, and a second press it can't find to try is said in
the note. A refused handler call is excused only when its every call was the
marked request's refused one and it failed with a declared error of its own,
any code, or by relaying `source_rate_limited`; a crash isn't. A yes-or-no
answer counts as a question, and shows when two requests the fake answered
differently read differently. How many calls each request took, to which
roles and in how many handler calls is a number in the check's note, never the
grade. Known limits, left to the judges, who read the code: two questions
unrelated to the team and the urgency pass the two-question check; a label
that renames an option to an unrelated word, a key whose words are too short
to match, or a question asked but not shown fails the show check, and two
calls asking under one question name count as one; a tool answer listing every
option carries every request's answer; a 429 allowance is per check, not per
call; a page showing every option beside each row passes the reload check
whatever it saved; a banner repeating a request, or a relative time, can lend
a row words it didn't change; a patch that rewrites a request before deciding
it loses its tag and reads as never reaching the model; a row that is itself
a button, or a batch button in a section with one waiting row, can read as a
per-row control; a required standalone checkbox on the add form isn't ticked;
a build that decides urgency by a yes-or-no it never shows passes the show
check when the two requests' teams already differ; a comparison whose base is
an earlier commit of this branch loses that side's receipts, since the key
mark's format changed (a base on `main` is from before this, where model tasks
don't run, or after it); a run tells its Bedrock roles from another run's only
by their access key ids, which the seeder gives all runs alike, though neither
task uses Bedrock; and the fake's record grows for the instance's life and is
read on each poll.
The tasks' header comments keep the same lists.

Flags: `--base <ref>` or `--only-head`, `--tasks` (comma-separated ids; every
task that isn't held out by default), `--builders` (`sonnet,terra`),
`--repeats` (3), `--concurrency` (4, for builds and then judgings),
`--no-judge`, `--calibrate`, `--json`. A base that is the same commit
as `HEAD` is allowed and says so: its differences are noise between runs. Tasks are modules under `scripts/dev/src/eval/tasks/`, listed in its
`index.ts`; `task.ts` says what one holds. Everything lands in
`.local/evals/<suite>/`: per run its raw stream, its HOME (the working folder
and the published source), screenshots and `run.json`, then `scorecard.md` and
`scorecard.json`. The raw streams, homes and `run.json` (the builder's
commands and answer) stay on this machine; the scorecard carries outcomes,
checks, metrics and a summary of each log, redacted.

Prerequisites: bubblewrap; Claude Code and Codex signed in on this machine
(their installs here only set the versions builders get); Playwright's
Chromium. Setting up the template downloads Node and the npm packages through
the sandbox's proxy, a minute or two per suite. Claude Code builders get your
model provider, when you use one (`ANTHROPIC_BASE_URL`, with
`ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_CUSTOM_HEADERS`), and sign in with
`CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`.
Each is read from the environment, `~/.config/patchy-cloud/dev.env` or the
`env` of Claude Code's `settings.json`. A provider's `ANTHROPIC_AUTH_TOKEN`
signs in too; with no token at all, its credentials file is mounted read-only,
which lasts as long as its current
access token. Codex builders get a fresh `~/.codex/config.toml` with your model
provider, when you use one, or a copy of your `auth.json` per run, so a builder
can never write to your own login. Judges sign in the same way. The suite holds the
evidence lock, so no `compare`, `film`, `transcript` or `trial` runs beside it.
Each run is a model run: a cheers build takes about two minutes.

### Signing in with Clerk

`pnpm dev --clerk` starts a fresh instance that signs people in through your
Clerk development application, for work on sign-in itself. An instance keeps
the way it signs in: `pnpm dev down` before switching. Instances started before
personas became the default still use Clerk.

#### Clerk keys

The server's settings are closed: exported Clerk keys, database URLs and
storage settings in your shell do not reach it. Its keys,
`CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`, come from one file per
developer, shared by every worktree and never in the repo:
`${XDG_CONFIG_HOME:-~/.config}/patchy-cloud/dev.env`. With the Clerk CLI signed
in to the **Patchy Cloud** development application:

```sh
clerk env pull --app app_3ImZuFeZJb8038U0oFds84rupA2 --file "${XDG_CONFIG_HOME:-$HOME/.config}/patchy-cloud/dev.env"
```

Or copy both keys from the dashboard as `KEY=value` lines. Use development
keys, not the CI application's, and keep values out of output, chat and git.
A Clerk application of your own needs the session claims in
[Operations: Clerk](OPERATIONS.md#clerk).
The same file may set `CLERK_JWT_KEY` (a quoted PEM, which skips the JWKS fetch)
and `PATCHY_DEV_CLERK_USER_ID=user_...`, which binds the seeded admin to your
Clerk user before your first sign-in (restart after changing it; a healthy
instance does not reseed). Leave `CLERK_AUTHORIZED_PARTIES` unset
locally: a port-specific origin makes worktrees evict each other's sessions.

Sign in at `/join`; without the user binding you create or join a company there.
Then log the CLI in with `PATCHY_API_TOKEN` unset: an agent runs
`pnpm patchy login --json`, gives the person `verificationUrl` and `userCode`,
and after they confirm runs the returned `next` command
(`pnpm patchy login --complete <userCode>`). `pnpm patchy whoami` then names
their machine, not **Dev Machine**. **Inviting from a Clerk instance sends real
email**; use `+clerk_test` addresses and revoke test invitations. The emailed
link signs the person up on Clerk's page, which cannot send them back to this
worktree, so they open `/join` here afterwards.

## A patch repo against this worktree

The cloud (`pnpm dev`) supplies release bytes, identity and metadata; a patch's
local runtime (`patchy dev`) runs its handlers over PGlite and invented fixtures.
PostHog, Pidgeon, Attio, IMAP, GitHub and Notion declarations have no fixture: `patchy dev` reads the real
connection through the cloud's dev read door, as the CLI's machine key
([ADR-0013](adr/ADR-0013-dev-bindings-per-integration.md)), so the connection must
exist on this instance. Pidgeon's sends, replies and triage and Notion's writes
are simulated in the dev process, never sent: `patchy dev logs` names each one,
a send with its recipients and subject, a Notion write with its data source, row
and property names. A model role's `decide` and `generate` go through the
cloud's dev model door and are made for real, as the machine key's person, on
the role's provider, which on this instance is the dev runner's fake; each
person has `models.dev.calls.daily` of them a UTC day.
With the cloud healthy, initialize beneath this checkout so discovery finds it:

```sh
export PATCHY_STATE_DIR="$PWD/.local/patch-cli"
pnpm patchy init .local/my-patch --purpose "Describe the tool being checked" --json   # add --tier 2 for handlers
cd .local/my-patch
pnpm typecheck
pnpm patchy dev --json
```

`init` already installed the release. Open the returned `url` as the machine's
user, `colleagueUrl` as a fixed non-admin colleague on a second origin, and
`guestUrl` as the patch's guest from another company on a third: in the patch's
company, never its admin, starting only `guest: true` handlers on tier 2, with no
agent door. Writes and subscriptions are shared between them. Each keeps their own
single-key shortcut setting in `shortcuts.json` beside the daemon's record, so a restart keeps
it: their frame is named with it as a hosted shell names it, and the sheet's row changes it
through Patchy's dialog and `POST /api/me/shortcuts` on that origin. Config and fixture edits need
`pnpm patchy dev stop` and a start; `src/` edits rebuild and reload the shell,
and `server/` and `agent/` edits rebind without a reload. A tier 2 repo's agent
tools answer `pnpm patchy dev agent`, which prints what `open_patch` would, and
`pnpm patchy dev agent <tool> '<json>'`, which calls one as the machine's user, or
as the colleague with `--colleague`, the way people's agents call it through Patchy
MCP. [The CLI's README](../packages/patchy/README.md) covers fixtures, logs and the
dev contract.

To run this worktree's runtime source instead of the installed release, from
the patch repo:

```sh
cloud=/absolute/path/to/this/checkout
node --import "$cloud/node_modules/tsx/dist/loader.mjs" --conditions=development \
  "$cloud/packages/patchy/src/index.ts" dev --foreground
```

To check the packed release after a package change, restart the cloud and
initialize a new repo with a fresh pnpm store **and** metadata cache, since the
release URL is unchanged and pnpm would reuse the old tarball:

```sh
cache=$(mktemp -d)
pnpm_config_store_dir="$cache/store" pnpm_config_cache_dir="$cache/cache" \
  pnpm patchy init .local/packed-check --purpose "Verify the current packed release" --json
```

Stop patch sessions with `pnpm patchy dev stop` before stopping the cloud.

## What to exercise for a change

The tests prove the contracts; this is what to watch work for real before
calling a change done. Done means you observed the behaviour you changed and
can quote it.

- **Serving and sharing.** Publish with the CLI and fetch with and without a
  session. A cookie-free company page answers 401 with the sign-in door,
  `x-patchy-sign-in-url` and `Cache-Control: private, no-store`, and no
  `Location`. Only the current version of a public patch answers 200 with
  `public, max-age=60`, `Vary: Cookie` and no `Set-Cookie`; older versions keep
  the door. A member's session gets the same public page with their switcher
  and session on top, `private, no-store`; anyone else's gets it bare. Cover `share … public`, a new publish and `share … company`, and a
  reader from another company, who gets the same 404 as a missing patch.
- **Consent.** Open the consent page as a member and as an admin, with agent
  access on and off, for a hosted redirect and a `127.0.0.1` one, at desktop
  and phone widths. Allow and exchange the code, Deny, answer after switching
  persona in another tab (asked again, 409), and answer from another origin
  (403). Nothing reaches the client's redirect except Allow and Deny.
- **Terms prompt.** On `team`, `pnpm dev shot cleo /` and a patch's address
  both show the prompt, which links the dated terms and privacy pages; Accept
  goes on to that page with its query, and nobody else is asked. Its frame, a
  public patch, `curl` and the CLI are never asked. Accept after switching
  persona in another tab asks again (409) and records nothing.
- **Patchy MCP.** `pnpm dev up brightline`, then connect Claude Code through
  consent with the environment's `worker-claude` and Codex with
  `worker-codex <person>`, never with your own config. Have each find the
  person's patches, page through them (more than 50, or `detail: "tools"` over
  large tool descriptions), open one and read and change through it, as a
  member and an admin, meeting the patches' rules (a member can't approve their
  own spend; Proposal needs a value and an owner). With agent access off, a call
  names the admins. Your own `~/Patchy`, `~/.codex/config.toml` and
  `~/.claude/settings.json` gain nothing.
- **Portal and lifecycle.** Sign in as an owner, an admin and a member: Home at
  `/` (open a few patches first, so Your usual and the not-opened-yet dot have
  something to show; `pnpm dev shot <person> /<company>/<patch>` records an open), a search on
  it, `/patches` and its tabs, `/guide` and `/patches/<name>`, then `retire`,
  `delete --yes` and `restore` through the CLI
  and the notices at the patch's address. A source with a published consumer
  refuses retirement with `has_dependants` until `--force`.
- **First-party pages.** Look at a change to core's helpers or styles in
  `/~ui` first, then on the pages it reaches with `pnpm dev shot`, at desktop
  and 390px and with a coarse pointer (44px controls), and without script: a
  dialog is a page, Show stays hidden, a live hint shows what was drawn and a
  pending submit just submits.
- **Company management.** Invite, revoke, change roles, deactivate and
  reactivate from `/settings/people`; deactivation revokes the user's machine
  tokens and the last active admin cannot be demoted.
- **Front door and onboarding.** `pnpm test:packed-cli-e2e` runs the
  `/llms.txt` install line on a clean HOME and npm prefix. To watch an agent
  follow the portal's setup line, give it a throwaway machine, never the
  environment's agent: a folder under `/tmp`, outside your HOME so no
  `CLAUDE.md` above it loads, with its own HOME and npm prefix, no `PATCHY_*`,
  and a `PATH` of its `~/.local/bin`, Node's real directory (not a version
  manager's shim) and the system tools, with no other `patchy` on it. Keep its
  npm prefix: the installer removes a `patchy` it finds in npm's global prefix.

  ```sh
  url=http://127.0.0.1:29276   # the URL pnpm dev or up printed
  m=$(mktemp -d /tmp/patchy-machine.XXXXXX) && mkdir "$m/home" "$m/work"
  cat > "$m/env.sh" <<EOF
  export HOME='$m/home' npm_config_prefix='$m/npm' npm_config_cache='$m/npm-cache' npm_config_userconfig=/dev/null
  export PATH='$m/home/.local/bin:$(dirname "$(node -p process.execPath)")':/usr/bin:/bin
  unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME PATCHY_API_URL PATCHY_API_TOKEN PATCHY_STATE_DIR
  EOF
  (. "$m/env.sh"; command -v patchy)   # must print nothing
  cd "$m/work" && CLAUDE_ENV_FILE="$m/env.sh" claude --setting-sources project --strict-mcp-config "Set up Patchy using $url/llms.txt"
  ```

  `CLAUDE_ENV_FILE` applies `env.sh` to every command the agent runs, while
  Claude Code itself keeps your HOME and so your login; setting HOME on `claude`
  logs it out, and never copy its credentials file. The two flags leave out
  your own settings, skills and connectors. Installers before `~/.patchy/cli`
  put `patchy` beside Node, so if the check prints a path, your own earlier
  `patchy` is there: use a Node version without one. The installer should
  print paths inside `$m` and stop at the login handoff. To run the install line without an
  agent, paste it into `(. "$m/env.sh" && cd "$m/work" && <line>)`. `rm -rf "$m"`
  removes the machine.

- **Tier 1 and tier 2 runtime.** Publish a patch repo to the instance and use
  its generated client in two personas' browsers; `pnpm test:browser` and
  `pnpm test:packed-tier2-e2e` assemble the same journeys. Company calls need a
  browser session, never the seed's machine key. For mutations, check replay
  with the same key and rollback after a handler error; contention,
  serialization and dropped clients need the `*.postgres.test.ts` suites.
- **Integrations.** The connector refuses local and private addresses even on a
  dev instance, so the integrations suites exercise discovery and reads against
  disposable Postgres, and patch repos read `fixtures/postgres-<handle>.sql`.
  PostHog only reaches PostHog Cloud, so its suites inject a PostHog double
  (`packages/integrations/src/test/posthog.ts`) and never contact a real project.
  Dev reads run the patch repo's binding against the real dev read door over that
  double (`DevReads.test.ts`); in `patchy dev` they appear on the connection's
  page as Dev calls. Connecting PostHog on a local instance needs a real key and
  project, so check those by hand only with a disposable project. Pidgeon's dev
  reads go through the same door, offline over the scripted Pidgeon in the same
  suite and live in the live tier (`PidgeonDev.live.ts`); its simulated writes
  reach neither.
  Pidgeon is Pidgeon itself, in test mode, where a test key's mail never leaves
  Pidgeon. `pnpm dev up pidgeon` makes a new test inbox on pidgeon.email with the
  test admin key, `PIDGEON_TEST_ADMIN_KEY` from the environment or from
  `~/.config/patchy-cloud/dev.env` as Clerk's keys are, and delivers the
  scenario's mail to it as mail from outside, through Pidgeon's `POST
/email/test/inbound` (which carries no attachments), with the desk's replies
  sent from the inbox, a customer's follow-up threaded by the first message's
  RFC Message-ID from the event log, and its labels and statuses. Then it
  connects `pidgeon/support` to it through the connect page in a browser with
  the Send test key, `PIDGEON_TEST_SEND_KEY` (the admin key without one), as an
  admin pastes a key from Pidgeon's dashboard, so its snapshot holds the labels.
  Pidgeon doesn't dedupe, so the environment records whether an inbox's mail all
  arrived: a resumed `up` delivers nothing to one whose did, and deletes one
  whose didn't and makes a new one, at a new address, filled from the start.
  Without the admin key, or with a key that isn't a test key, it says so and
  skips Pidgeon and the patches that declare it. `up` records each test inbox's
  name in the environment folder before asking Pidgeon for it, and `pnpm dev
down` and `reset` delete those inboxes with the test key, needing no instance,
  then wipe; they never touch another of the account's inboxes. If that fails,
  for want of the key or a refusal from Pidgeon, they name the inboxes and remove
  nothing; fix that and run them again. An inbox connected by hand isn't
  recorded, and `down` leaves it. `compare`, `film` and `transcript` hand the
  keys in their environment to their instances' `up` and `down` alone. The
  offline suites need no Pidgeon: they run over the scripted double in
  `packages/integrations/src/test/pidgeon.ts`, two inboxes under one key with
  held mail, drafts and injected faults. What Pidgeon does is the live tier's,
  `pnpm test:pidgeon` with `PIDGEON_TEST_ADMIN_KEY` set, and
  `PIDGEON_TEST_SEND_KEY` and `PIDGEON_TEST_READ_KEY` for the checks that need a
  Send or Read key, which skip without them (`node
--env-file=$HOME/.config/patchy-cloud/pidgeon-test.env node_modules/vitest/vitest.mjs run --config vitest.pidgeon-live.config.ts`),
  never in `pnpm test` or `pnpm verify`; CI runs it when the repository has the
  admin key's secret. It refuses any key that isn't a test key before changing
  anything, makes only inboxes of its own named with its run, records each id as
  it's made, deletes them when it ends, and asserts only on what it made: the
  account holds an inbox that isn't ours. Every run and every developer's dev
  environment share that account's budget, so the suite paces its calls, waits
  out a 429, and stops using Pidgeon 20 minutes after it starts. Lost answers are
  an offline matter: the new API has no fault header. Before it starts it sweeps
  what nobody can still be using, run-tagged inboxes older than an hour; when it
  ends, its own, however it ended, failing the run, with how many, when any of
  its own is left. Every live file shares the run's tag, as CI gives them one,
  and Pidgeon never gives a deleted address out again, so each file's inbox names
  carry the file (`connect-desk`, `ops-desk`). The sweep never touches anything
  else. CI runs
  it in its own workflow, `Pidgeon live`: `pidgeon-changes` decides whether it
  runs, `pidgeon-suite` runs it one run at a time, queued and never cancelled,
  then `pnpm test:pidgeon:sweep` however it ended, and `pidgeon-live`, the check
  to require, passes only when the suite passed or had no reason or no key to run.
  Attio is Attio itself: Patchy's probe workspace, seeded with synthetic CRM
  data and read with its read-only key, `ATTIO_TEST_READ_KEY` from the
  environment or `~/.config/patchy-cloud/dev.env`. `pnpm dev up attio` connects
  `attio/crm` through the connect page with it, and skips the connection without
  it; it only reads, so `down` has nothing to take down in Attio. The offline
  suites carry correctness over a scripted Attio
  (`packages/integrations/src/test/attio.ts`) answering in the shapes Attio
  answered the probe with, hand-written, never its raw output, which holds a
  member's name and email: the key check's every refusal, discovery's bounds,
  budget and deadline, the write-scope disconnect, Replace key, admission and
  every error class. The live tier, `pnpm test:attio` with the read key set,
  only catches Attio drifting: the key check, discovery of the probe workspace
  within its bounds and deadline, and Replace key with the same key. Runs share
  the workspace's 100 reads a second, so it paces itself to about 20 requests a
  second and sits out a 429 outside the call's deadline. The workspace's Pro
  trial ends around 2026-11-10; on Attio's Free plan it keeps companies, people,
  deals and lists but no custom object, and a case about one skips. CI runs it in
  its own workflow, `Attio live`, on main and on this repository's pull requests
  that touch Attio, one run at a time and never cancelled; `attio-live` is
  informational and never a required check.
  Notion's offline suites run over a scripted Notion
  (`packages/integrations/src/test/notion.ts`): the token check's refusals,
  discovery, admission and every error class. `pnpm dev up notion` writes
  `notion/wiki` offline, with a canned schema and no token. The live tier,
  `pnpm test:notion` with `NOTION_TEST_INTERNAL_TOKEN` set from the probe
  workspace's internal connection, discovers that workspace and its Tasks
  schema; it only reads.
  IMAP needs no account or secret: its mail servers run in Docker here. The
  offline suites carry correctness over a scripted IMAP server on loopback
  (`packages/integrations/src/test/imap.ts`), through the network seam
  (`imap/Network.ts`) with a disposable CA: every refusal before login with
  nothing sent, DNS rebinding, the certificate cases, a TLS 1.1 server, STARTTLS,
  the exact login-pause classifier, and the pause no second process logs in past.
  `pnpm test:imap` starts Dovecot (TLS on 993, STARTTLS on 143) and GreenMail (no
  SPECIAL-USE, BINARY or STARTTLS) in Docker on random loopback ports, connects,
  tests, refreshes and deletes a mailbox on each, and removes them; set
  `PATCHY_IMAP_LIVE_PREFIX` to name the containers on a shared machine. CI runs
  it in `IMAP live` on every pull request that touches IMAP, forks included.
  `pnpm dev up imap` starts the environment's own Dovecot mailbox under
  `mail.fernhill.test`, its certificate signed by a CA kept in the environment
  folder, puts `mail.json`'s folders and messages in it over IMAP, and lists it
  in `.local/dev/mailboxes.json`. The dev instance's server runs from
  `scripts/dev/src/server.ts`, which reaches the listed mailboxes on loopback;
  Patchy Cloud's `start.ts` never includes that network. `up` skips the connection
  when Docker isn't answering, restarts a stopped mailbox, and `down` and `reset`
  remove it.
  Model calls go to a fake provider: the dev runner's supervisor starts it on
  loopback (`packages/integrations/src/models/Fake.ts`) and hands its address to
  `scripts/dev/src/server.ts` as `PATCHY_DEV_MODELS_URL`, so no dev instance
  reaches a real provider, and exempts loopback from any proxy in the server's
  environment, since Bun's fetch would otherwise send even a loopback call
  through one; Patchy Cloud's `start.ts` brings each provider at its own
  address, Azure OpenAI's made from each company's resource and Bedrock's in
  the region its admin chose, and has no way to another. The fake answers
  OpenAI's and Azure OpenAI's Responses and Decisions calls, Anthropic's
  Messages calls, Bedrock's Converse calls, in every region and checking only
  the signature's shape, and OpenRouter's Chat Completions and Decisions calls,
  in their documented shapes, each at its own path under one origin, from the
  input, and a marker in the input, such as `[fake:hang]` or `[fake:rate]`,
  asks for each other way a call ends. It answers the Models page's free reads
  too, a key's check and a role's suggestions, where a marker
  in the key, such as `[fake:key]`, asks for a refusal;
  the module's header lists them, among them `[fake:tag=<word>]`, which names a
  request in the fake's record, and `[fake:pick=<n>]`, which has a decision
  answer its n-th options. Each entry marks the key the request came with
  (`keyMark`), never the key, so a reader can tell whose it was. An
  OpenAI-compatible provider's address
  reaches the fake's gateway beside it, a TLS listener on loopback answering
  under `llm.juniperworks.example` with a certificate made for that name each
  run: the supervisor hands it to the server as `PATCHY_DEV_MODELS_GATEWAY`,
  and the dev network resolves that name to it and refuses every other, so an
  address typed in a dev instance, a real one included, is never dialled
  (connect one at `https://llm.juniperworks.example/v1` with any key). The
  gateway's certificate is made with `openssl`; without it the instance starts
  all the same, says so in `dev.log`, and only that provider can't be
  connected. The offline suites start the same gateway, so its tests need
  `openssl` too. A scenario's `openai-compatible` provider is seeded at the
  gateway. Each request is a `[models]` line in `dev.log` and a line of the
  fake's own record, `models.jsonl` beside it, without its content. The
  offline suites use the same fake: the
  test server sends model calls to a loopback port nothing listens on unless a
  suite starts it, and `apps/server/src/ModelCalls.test.ts` runs calls through
  workerd to the page: answers, the fake's failures, the model pool's `busy`,
  and the execution task's own `busy` and `too_large`. `pnpm dev up models` seeds the
  provider and roles straight into the database, as the store writes them,
  with an invented key.
  GitHub is GitHub itself, through the development App, "Patchy Cloud Dev". Its
  five `PATCHY_GITHUB_APP_*` settings go in `~/.config/patchy-cloud/dev.env`, and
  the dev runner hands them to the instance's server in either sign-in mode;
  without them GitHub isn't offered, and `pnpm dev` says so when it starts. The
  browser flow signs in on GitHub, which sends the browser back only to a callback
  URL the App registers, so it runs only in the worktree whose instance URL (its
  ports are fixed by the worktree's path; `pnpm dev status` prints it) is
  registered as the dev App's callback and setup URLs. Other worktrees use the
  seed: `pnpm dev up github` reads `GITHUB_DEV_INSTALLATION_ID`, one of the dev
  App's installations, and `GITHUB_DEV_REPOSITORY_IDS`, comma-separated
  repository ids in it, from the environment or dev.env, checks and discovers
  them live through the App and saves `github/platform` as the publisher's; it
  skips the connection without them, and only reads, so `down` has nothing to
  take down on GitHub. The offline suites carry correctness over a scripted
  GitHub (`packages/integrations/src/test/github.ts`) answering in the shapes the
  probe on #1439 was answered with, hand-written: signing in and its replays, who
  may connect what, the one-company claim, each row of the probe's access table,
  reconciliation, the guard against a stale failure, and limit answers, and the
  reads: the set check before GitHub hears anything, a run or job of another
  repository, an answer naming another repository, each `complete` at its cap,
  cursors, a refused cached or fresh token, and a job log whose store ignores the
  range, changes between its two requests, redirects, answers short or sits on
  another host. `pnpm test:github` is the live tier: it reads a Patchy-owned test
  repository through the CI App, "Patchy Cloud CI", from `PATCHY_GITHUB_APP_*`,
  `PATCHY_GITHUB_LIVE_INSTALLATION_ID` and `PATCHY_GITHUB_LIVE_REPOSITORY_IDS` in the
  environment, and skips without them. It notices a by-id route or the
  log host changing only when it runs; it is not monitoring and not a required
  check.
- **Models.** On in the dev instance and in tests: the dev runner starts the
  instance's server with `PATCHY_MODELS=true`, as the vitest server and page
  harnesses do, so the store keeps model providers and the roles mapped to them.
  Production leaves the [switch](OPERATIONS.md#models) off. `patchy dev` in the
  `models` scenario's workspace calls its roles through the dev model door, which
  sends them to the fake; `packages/integrations/src/models/DevCalls.test.ts` runs
  a repo's dev binding against that door, ordered by barriers on the host's queue,
  the provider transport and the event sink, and timed by a clock the suite moves:
  answers and what the final request carried, the daily and per-minute limits and
  the day's rollover, a builder without access, changes while a call waits, a call
  that expires waiting or arrives too late, the ingress cap, a client that goes,
  and refusals from before the door. With the switch off,
  `apps/server/src/DevModelDoor.test.ts` shows the door answering as a host without it.
  A change a person or a builder's agent sees runs on `pnpm dev up models`: the
  Models page as its admin (`pnpm dev shot allison /settings/integrations/models`;
  `sam`, a member, gets the 404 of a host without it); from the environment's CLI
  in a new tier 2 repo, `patchy list connections` and `patchy add models/triage`,
  which writes the role's client, its context and `.agents/skills/patchy-models/`;
  `patchy dev` there, calling the role through the dev door to the fake; and
  Request triage's page, whose fake markers exercise the providers' outcomes, not
  every way a call ends. Each request that reached the fake is a `[models]` line
  in `dev.log`. The skill's Bounds section comes from the registry: after a
  change to any limit it uses, `pnpm --filter @patchy/limits render-docs`
  rewrites it, and the limits suite fails until it does. `pnpm exec vitest run packages/integrations/src/models`
  is the store's, the Models page's and the providers' suite. It covers the
  switch off, a CLI from before Models decoding a host's answers with that
  release's frozen codecs, and the store limited to that release's integrations,
  which approximates an older host's reads without running its code. No provider
  is ever called.
- **Execution engine and fleet.** `pnpm exec vitest run packages/execution` runs
  real workerd. Fleet hosting offline is in
  [Operations](OPERATIONS.md#exercising-the-fleet-offline); local execution
  proves engine compatibility, not Fargate containment.
- **Company databases and primitives.** The real-Postgres and PGlite suites in
  `packages/company-database` and `packages/primitives`; a primitive-free page
  publish never touches a company database.
- **Migrations.** Add the migration to its capability's `src/migrations.ts`
  with the next id in landing order, and never edit a landed one: a database
  that applied it would not see the edit. `apps/server/src/migrations.ts`
  composes them for the server, the dev runner and the test template, and its
  test fails on a duplicate or skipped id. Existing dev instances need
  `pnpm dev reset` when a baseline was rewritten; startup refuses a ledger with
  another history and says so. Production holds data it must keep, so a
  migration that changes kept state comes with an upgrade test, as
  `0009_whats_new_seen` does in `packages/companies/src/migrations.test.ts`.
  Company inventory, which `Inventory.initialize` creates, has no upgrade path
  yet: the first change to an existing inventory structure adds one, with its
  tests.
  Commit, then `pnpm test:rollback-rehearsal` checks that the live release
  still starts and serves on the schema your commit leaves.
- **The dev runner.** `pnpm exec vitest run scripts/dev`, then the real loop:
  `pnpm dev`, `up`, `shot`, `compare`, `film`, `transcript` and `down` in
  this worktree, and the `agent`, `worker-claude` and `worker-codex` launchers.
  `trial` is part of the loop too, at a model run per side.

## How the runner works

`scripts/dev/` is an Effect program. `start` writes `.local/dev/plan.json` and
spawns a detached supervisor that owns one scope holding Postgres and the
server, so either exiting tears the other down. The supervisor migrates, applies
the shared seed (`@patchy/auth/seed`, which the test template also applies),
seeds an environment's scenario, stages the CLI release and starts the server
from `scripts/dev/src/server.ts`, which provides the development deployment
([Deployments](OPERATIONS.md#deployments)), with a closed environment: the plan,
`NODE_ENV=development`, a keyring generated once per worktree in
`.local/dev/dev.env`, and either the personas secret or Clerk's keys. Development
instances execute tier 2 handlers with the local workerd executor; Patchy Cloud's
deployment refuses it.

### Integration catalogs

Integration membership is declared once in `scripts/integration-manifest.mjs`. After adding an integration's own files, run `pnpm integrations:generate`; `pnpm integrations:check` verifies that the committed catalogs match. The generator writes one catalog per boundary, so provider services stay out of browser and shell bundles. See ADR-0017 for the files an integration owns and the compatibility rules. The dev runner's invented connection seeds live under `scripts/dev/src/providers/` and register through the same manifest.

## Self-hosted image publication

Run `node scripts/self-hosted-publish-rules.mjs` with Docker and the image
builder's pinned crane to check the workflow shell steps, release gate,
immutable version tags and retries on a local registry. See
[Publishing the image](OPERATIONS.md#publishing-the-image).
