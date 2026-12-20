# Run Patchy for one company

**Public beta.** Start with test data. Keep a backup on another machine and try
restoring it before you rely on the instance. You run the server and choose
when to update. You need no Patchy Cloud account or application keys.

Use a Linux x64 host with Docker, Compose 2.30 or newer, `curl`, `tar` and
`flock`. Budget 2 GiB for the Patchy container plus memory for Postgres and
disk space for your data and backups. The default install runs both services
and binds only to `127.0.0.1:8470`.

**Before you install**, review the defaults. The official image sends daily usage counts to Patchy,
lets people and agents send feedback, and checks GitHub for updates.
[Each has its own switch](#what-leaves-the-instance). To disable any of them
from day one, create `.env.instance` before running the installer.

## Install

From a private directory outside any code checkout, download the three files
from the [latest release](https://github.com/allisonmahmood/patchy-cloud/releases/latest).
Until the first public release, use a [local build](DEVELOPMENT.md#the-self-hosted-journey).

```sh
mkdir -m 700 patchy && cd patchy
curl -fL https://github.com/allisonmahmood/patchy-cloud/releases/latest/download/patchy-self-hosted.tar.gz -o patchy-self-hosted.tar.gz
tar -xzf patchy-self-hosted.tar.gz
sh install.sh
```

The installer pulls the images first. If a download fails, fix the connection
and run `sh install.sh` again in the same folder.

It then creates a private `.env` with two random database passwords, starts
both containers and prints a setup link. **Anyone with the link can claim the
instance.** Keep it and the logs private. If you lose the link before finishing,
run `docker compose logs patchy`. To restart later, keep this folder and run
`docker compose up -d --pull never`.

1. On the host, open the printed link. For a remote server, run
   `ssh -N -L 8470:127.0.0.1:8470 user@server` on your computer, leave it
   running and open the same link there.
2. Enter a company name, your name, email and a new password. You land on Home
   as the first admin. This instance holds just this company.
3. Use **Final step** to give your agent the setup prompt. It reads your
   instance's `/llms.txt`. Confirm the matching terminal code in your browser.
   Ask it to publish a page for your company and open the link it returns.

### Publish a page yourself

On macOS or Linux with Node.js 22.22.0 or newer and npm, run the following in a
fresh directory. Use the same origin as the browser. The installer installs
this instance's CLI and agent skill for your OS user. If you already use another
Patchy instance, the installer replaces the CLI and signing in changes the
default instance. Clear any exported `PATCHY_API_URL` and `PATCHY_API_TOKEN` first.

```sh
base=http://127.0.0.1:8470
work=$(mktemp -d)
export PATH="$HOME/.local/bin:$PATH"
curl -fsS "$base/install.mjs" -o "$work/install.mjs" && node "$work/install.mjs"
patchy login --api-url "$base"
```

Confirm the code in your browser. If the CLI prints a completion command,
run it. Check that `whoami` names your company before publishing.

```sh
patchy whoami --api-url "$base"
printf '%s\n' '<!doctype html><title>Launch plan</title><h1>Ship on Friday</h1>' > plan.html
patchy publish ./plan.html --api-url "$base" --name launch-plan --icon receipt
```

Open the returned address. You should see **Ship on Friday**. You can retire
the patch from its menu. See the [CLI guide](../packages/patchy/README.md)
for Windows, machine logins and building a patch from a repository.

## Give the team access

Use a dedicated host name and HTTPS, including on a private network. Keep the
server on loopback. Run your proxy on the host outside Patchy's Compose project.
Point your private DNS at the server, or use a public DNS name and certificate
for an internet-facing instance. See the [Caddy example and proxy settings](OPERATIONS.md#its-address)
for private certificates, streaming, upload sizes and forwarding the original host.

1. In `.env`, add `PATCHY_PUBLIC_BASE_URL=https://patchy.example.com` with
   your actual origin, including the port if unusual.
2. In `.env.instance`, set `PATCHY_TRUST_PROXY` to the proxy address seen by
   the container. For a host proxy, look up the gateway with
   `docker network inspect patchy_default`. Have the proxy add the caller's
   address to `X-Forwarded-For`. Keep setup, invite and reset queries out of logs.
3. Run `docker compose up -d --pull never`. Sign in at the new address. In
   **People**, create an invite link and send it privately. Patchy sends no
   mail. Revoke unused links there. Inviting someone makes them a company member.

Use **Change password** to sign out other browsers. A reset link from People
signs out all browsers and disconnects that person's CLI and MCP logins.
Both preserve published patches and company integrations. A [locked-out sole
admin](OPERATIONS.md#a-locked-out-sole-admin) can get a link from the host.

### Let an agent use a patch

The instance serves its own CLI and SDK. To try a tier 2 patch, ask your
signed-in coding agent to build and publish a shared notes app with a table
and a read-only agent tool that lists its notes. Open the patch and add a note.
Add `https://patchy.example.com/mcp` to an MCP client using your instance's
origin, sign in and approve access. Ask the agent to find the patch and read
back the note. It can only open patches that account can use. Disconnect it
from **Your agents**.

The agent must be able to reach the instance. MCP sign-in can need outbound HTTPS to read the
client's public registration document. A private instance can work without
being publicly reachable. A fully disconnected network can prevent MCP sign-in.

## Configure the instance

Keep both settings files private (mode 600). Use raw `NAME=value` lines without
quotes in `.env.instance`. Apply edits with `docker compose up -d --pull never`.

- **Host.** `.env` holds the Compose project, passwords, port, bind address,
  optional image and public origin. To choose another port at install time, run
  `PATCHY_PORT=8471 sh install.sh`. See [all settings](OPERATIONS.md#its-settings).
- **Integrations.** Admins add their own credentials in Integrations. To enable
  GitHub, register your own GitHub App for this origin and put its app ID,
  slug, client ID, client secret and private key in `.env.instance` using the
  [five settings and callback URLs](OPERATIONS.md#integration-settings).
  To enable model providers, add `PATCHY_MODELS=true`. Keep secrets out of
  image builds. Test each provider you intend to use with a test account.
- **Internal sources.** Set `PATCHY_PRIVATE_ADDRESSES=allow` only if you trust
  admins to connect to internal Postgres, IMAP and OpenAI-compatible servers.
  Supply a route and [trusted TLS certificate](OPERATIONS.md#integration-settings).
  Remove the setting to return to public addresses only.
- **Workers.** Tier 2 handlers run in credential-free workerd processes in
  the server container. Use one instance per trusted company. The server and
  workers share the machine and its resources. A container memory limit sets
  the [worker budget](OPERATIONS.md#worker-limits) automatically. The server
  needs at least 768 MiB. `PATCHY_LIMITS_JSON` overrides individual limits.
- **Your own Postgres.** To replace the bundled database, use PostgreSQL 17+
  and set up [the three roles](OPERATIONS.md#postgres-roles). This is separate
  from connecting a source for patches to query. Custom storage and database
  layouts require [manual backup and updates](OPERATIONS.md#updating-by-hand).

## What leaves the instance

The official image enables these independently. Add any of these lines to
`.env.instance` to opt out. Remove a line to turn that feature back on.

```dotenv
PATCHY_TELEMETRY=off
PATCHY_FEEDBACK=off
PATCHY_UPDATE_CHECK=off
```

- **Usage.** Once per UTC day Patchy's PostHog project gets a random persistent
  install ID, release, counts of active people, live patches by tier, agent
  connections and integrations by kind, and ranges for the last day's query,
  mutation and action counts. Exact counts can identify an unusual installation.
  [All event fields](OPERATIONS.md#the-heartbeat) include no patch contents,
  names, emails or user IDs. `DO_NOT_TRACK=1` also disables usage reporting.
- **Feedback.** A person or agent can send a request or feedback. Patchy gets
  the install ID, kind, text, reason if supplied, surface, agent type, release
  and submission ID. Keep secrets and personal data out of the message. A
  withdrawal sends the submission ID and hides it from the team's results.
  [The original event remains in PostHog](OPERATIONS.md#requests-and-feedback).
- **Updates.** A daily GitHub release lookup sends no installation details.
  Network services can see your IP address. This check installs nothing.

Integrations and MCP sign-in can still make requests with all three switches
off. Local builds omit the reporting key by default.

## Back up, update and recover

For the bundled setup, run commands from the installation directory with both
services running. Allow downtime and enough space for both databases and a
copy of the data volume. Keep other writers and Docker commands off this project.

- Run `sh update.sh --backup` regularly. It stops Patchy, verifies the dumps and
  data archive, then restarts the same container. Copy the complete printed
  `backups/…` folder and the three installation files off the machine. Save
  `.env` and `.env.instance` separately. Encrypt these copies. They include
  passwords, files and the secrets for reading saved credentials. For a local
  build, save the original image with `docker save` as well.
- Admins see **Update available** below What's new. Run `sh update.sh` to pull
  the image, make the same backup and start the new version. A pinned
  `PATCHY_IMAGE` stays pinned. After updating, rerun the CLI installer and
  `pnpm patchy refresh` in each patch repo.
- If an update fails after migration, leave the original project stopped.
  Never start an older image on those volumes. Recover into a fresh project.

To restore, put the three files, the backup folder and your reviewed
`.env.instance` in a private directory on the destination. For a local build,
use `docker load` first. Use a trusted backup and a free port, for example

```sh
PATCHY_PORT=8471 sh update.sh --restore backups/REPLACE_WITH_FOLDER_NAME
```

The script checks the backup, creates a new `patchy-restore-…` directory and
volumes, generates new database passwords and starts the original image.
Use that new directory from now on. Sign in at `http://127.0.0.1:8471`, check
your people and patch data and refresh a saved connection. Reapply your public
origin and proxy settings, then switch traffic. Keep only one instance serving
users. Remove the restored image pin from the new `.env` before the next
`sh update.sh`. See [recovery details](OPERATIONS.md#restoring-a-backup).
