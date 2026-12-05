# Self-hosted Patchy (prototype)

Throwaway. This folder and every line marked `PROTOTYPE(self-hosted)` exist to find what a
self-hosted Patchy needs. Nothing here is supported, tested or meant to ship as is.

One `docker compose up` runs Patchy and a stock Postgres for one company, with no Clerk, no S3,
no AWS and no PostHog:

- **Sign-in** is email and password through better-auth, behind Patchy's `Session` service
  (`packages/auth/src/SelfHosted.ts`). Patchy's own pages call it; better-auth mounts no routes.
- **One company.** `/setup` makes it and its first admin on the first run. After that, nobody
  can create another: `/setup` and `/join` say the instance is for that company.
- **Invitations are links.** Inviting from People mails nothing; the admin copies the link from
  the invitation's row and sends it however they like. The link sets a password and joins.
- **Tier 2** runs on the in-process workerd executor `pnpm dev` uses, inside the Patchy container.
- **Patch files** go to the `/data` volume, beside the generated secrets.

The image is the repository's own server image; `apps/server/src/selfhost.ts` is its entrypoint.
It needs only `DATABASE_URL` and `PATCHY_PUBLIC_BASE_URL`, and generates the credential keyring and
better-auth's secret into `/data/secrets` on the first run.

## Try it

Linux x64 with Docker. From the repository root:

```sh
cd self-hosted-prototype
docker compose up -d          # builds patchy-selfhost-proto-server:local the first time (slow)
```

Open <http://127.0.0.1:38470>. Set `PATCHY_PORT` to use another port. Postgres is 18 (17 or newer
is required) and has no published port.

1. **Setup.** The first visit goes to `/setup`: company name, your name, email and password.
2. **Sign out and in** from the account menu, at `/sign-in`.
3. **Invite.** Settings › People › Invite people. Copy the link on the invitation's row and open
   it in another browser profile: set a name and password, and that person is in.
4. **CLI.** Follow `http://127.0.0.1:38470/llms.txt`: it installs this instance's `patchy`, then
   `patchy login --api-url http://127.0.0.1:38470`, confirmed in the browser. Then
   `patchy publish examples/plan.html` and, in a new folder, `patchy init counter --tier 2` and
   `patchy publish`. Use a throwaway `HOME` if you don't want it to replace your own `patchy`.
5. **Agents.** Turn on Settings › Agent access, then connect an MCP client to
   `http://127.0.0.1:38470/mcp` (Claude Code: `claude mcp add --transport http patchy-proto
http://127.0.0.1:38470/mcp`, then `/mcp` › Authenticate). Consent fetches the client's metadata
   document from the internet, so the container needs outbound HTTPS.

**Faster rebuilds while changing code:** stage the runtime on the host and build a thin image from
it, instead of the full in-Docker install.

```sh
node scripts/build-server-image.mjs --stage /tmp/patchy-stage   # Node 24.22.3, pnpm 12.24.0, a new folder
docker build -f self-hosted-prototype/Dockerfile.staged -t patchy-selfhost-proto-server:local /tmp/patchy-stage
docker compose -f self-hosted-prototype/compose.yaml up -d --force-recreate patchy
```

## Stop and remove

```sh
docker compose down           # stops and removes the containers and network; data stays
docker compose down -v        # also deletes both volumes: the database, patch files and secrets
docker image rm patchy-selfhost-proto-server:local
```

Everything it creates is named `patchy-selfhost-proto*`: the containers
`patchy-selfhost-proto-server` and `patchy-selfhost-proto-postgres`, the network
`patchy-selfhost-proto`, and the volumes `patchy-selfhost-proto-postgres` and
`patchy-selfhost-proto-data`.
