# Hosting

The vocabulary of Patchy Cloud's hosting boundaries. Capability ownership and package relationships are in the [context map](../../GLOSSARY-MAP.md).

## Language

**Self-hosted instance**:
One company's own [installation of Patchy](../../docs/SELF_HOSTING.md). Its operator runs the server and workers, supplies integration settings and handles backups and updates. Its admins manage people and connections in the portal.

**Deployment**:
What a server runs as, which its entrypoint provides and nothing it reads chooses: Patchy Cloud (`start.ts`), a self-hosted instance, one company's own Patchy from the self-hosted image (`selfhost.ts`), or development (`development.ts`, the dev runner's entrypoint and the test layers). Each place that differs asks it a question: whether the public origin may be plain HTTP, whether its pages work on plain HTTP away from loopback, where browsers send no Fetch Metadata, whether patch bytes must go to object storage, whether patch code may run on the server's own machine, whether dev personas may sign people in, whether Clerk may, and with it what only Clerk serves (its waitlist, beta links, the demo link and its session script), whether what people tell Patchy reaches Patchy's team, which is whether anything offers Tell Patchy, whether Patchy runs it on its own machines, which What's new asks to leave out its news about them and Patchy Cloud's terms ask, being the terms of the service Patchy runs, and whether it holds many companies, without which it holds one, made at first-run setup, and nothing makes another. The entrypoint also chooses who signs people in, and a self-hosted one fills in the settings it can derive, checks its database before serving and migrates it there, refusing one a newer release has run, asks daily whether a newer release is out and, until its company exists, prints the link to first-run setup. A new deployment is a new answer to the same questions, not a new check at each place.
_Avoid_: environment, `NODE_ENV` (neither chooses it), `PATCHY_ENVIRONMENT` (a label on a Patchy Cloud host, such as staging, read for Clerk's keys alone; production and staging are the same deployment), deployment revision (the build a host runs)

**API guard**:
The boundary ahead of every API route: protected requests require a valid machine token before revealing malformed or unknown targets. Release discovery and device-login starts and polls are public; Runtime owns its browser-session admission and per-viewer limits instead of using the bearer guard.
_Avoid_: firewall, auth middleware (that is the bearer middleware, which the guard sits ahead of)

**Protected-API limit**:
The per-address ceiling on attempts against protected API routes, including attempts refused later. It uses the client's address established by the trusted-proxy boundary, not an untrusted forwarded claim.
_Avoid_: global rate limit (device login has separate limits)

**Started release**:
The newest release that has started on a self-hosted instance's platform database, in `started_release`. A self-hosted image records it as it migrates, and refuses to start on a database whose started release is newer than its own, unless `PATCHY_ALLOW_OLDER_IMAGE=true`. Patchy Cloud and development never read or write it.
_Avoid_: schema version, database version (the ledger records migrations, not releases)

**Update check**:
A self-hosted instance's daily question to this repository's latest GitHub release: which release is newest, and what changed in each release since its own. It sends nothing about the instance, and its answer is for the instance's admins only: while a newer release is out, they see Update available at the foot of the sidebar. Nothing updates itself: whoever runs the instance runs `update.sh`.
_Avoid_: auto-update, update notifier
