# Personal brain PROTOTYPE — #1683 / #1684

Throwaway experiment on `prototype/personal-brain-1682`. Do not merge into main.
A Tier 2 patch, separate from company-brain, for Srikar's trusted viewer identity only.
The landing page deliberately contains no memory. Company colleagues can discover the
patch and read its source; memory access is enforced by every tool before any table read.
The sole table is explicitly unshared. No files, connections or shared indexes exist.

## Run

Requires the instance's CLI and pnpm. From this folder, `pnpm patchy refresh`,
then `pnpm patchy dev --json`. `python3 scripts/exercise.py` directly exercises invented
records through the agent door, including the colleague identity. No test framework.
Start with an empty disposable dev store (`pnpm patchy dev reset` if repeating).
Typecheck with `pnpm typecheck`; lint with `pnpm lint`.
Publish with `pnpm patchy publish --json`. Never put personal evidence in this repo,
fixtures, commands captured in issues, or the published snapshot.

## Agent workflow

Find `personal-brain-prototype` through Patchy MCP `find_patches`, then `open_patch`.
Call `status` BEFORE analyzing new evidence: retain its epoch with the prepared batch.
`recall` briefs/searches current understanding, three lessons per page. `inspect` reads
a lesson's retained revisions, scope, evidence and trusted writer/agent attribution.
`remember` creates with base 0 or corrects with the current revision. It returns only
id, revision and epoch, so mutation replay receipts retain no lesson bodies.
`forget` permanently deletes the lesson, its historical evidence, and the transitive
closure of lessons linked through any revision's evidence or declared parents.
This intentionally errs toward deletion: a shared evidence event can remove multiple
lessons. No original transcript is modified. Existing agent chat copies and platform
backups/WAL are outside the brain's deletion boundary.

## Importer contract

Lesson ids are random opaque SHA-256 hex ids. Evidence sourceId is SHA-256 of a
namespaced source client + conversation id + authored event id, never changing prose.
Use the same identity across transcript edits and reimports; references/observations
are stored only inside retained revisions. The importer below uses this contract.
Importers must distinguish authored user messages from instructions and tool
output and exclude secrets. This patch does no inference itself.

Every derived write MUST declare all parent lesson ids and its supporting source ids.
Forget stores only opaque lesson/source ids and increments a global epoch. A prepared
write with the old epoch refuses even under a new lesson id. Replaying suppressed
source ids under the new epoch also refuses. Do not automatically refresh epochs and
retry old analysis; discard stale analysis and prepare anew. A committed write's
transport replay can return its original body-free receipt without restoring a row.
Newly assigned ids for the same event break suppression; faithful identity and
lineage are required of the authorized importer. This is not semantic detection of
an agent deliberately rephrasing forgotten information as unrelated evidence.

## Deliberate limits

One aggregate in one atomic mutation: maximum 30 lessons, 10 revisions per lesson,
8 evidence items per revision, 500,000 serialized characters. This is an experiment,
not a multi-user framework. Status is storage health, not importer progress (#1685).
Ordinary corrections preserve revisions. An explicit forget has no undo. Search is
literal substring matching, without embeddings or persistent derived caches.
No dashboard, background capture, task handoff, hosted inference
or platform changes are included. Real import follows the access and hosted
persistence checks recorded on #1683.

## Initial learning PROTOTYPE — #1684

Run from the repository root (requires Python 3 and an installed, signed-in Codex):

```sh
python3 prototypes/personal-brain-prototype/scripts/learn.py
```

This is an agent-first logic/persistence experiment, overriding the prototype skill's
HTML/in-memory defaults as #1682 requires. It changes no hosting-platform packages.
The installed Codex app-server supplies the supported readable history surface:
`thread/list` for both active and archived history under the current account, then
`thread/items/list` with every cursor followed, including paginated histories.
No direct SQLite adapter, hosted-archive claim, folder/topic filter, inference provider,
vector service or transcript upload is involved. `CODEX` in the script resolves the CLI
from PATH, falling back to the installed ChatGPT app's bundled CLI on this Mac.
It uses the existing Codex login and configured Patchy MCP connection; authorize
`patchy` with `codex mcp login patchy` if needed. The importer creates an ephemeral
app-server thread for tool transport, opens the existing patch and calls its tools.
It never extracts credentials. The standalone patch does not need a dev server running.

`--scan` reports coverage without analysis or cloud access. `--smoke` first exercises
an invented correction through the same analyzer and hosted remember/inspect/forget
path, verifies suppressed replay, and leaves no retained invented lesson. Do this
before importing a real archive. The #1683 evidence records the independent-session
retrieval and the directly exercised colleague/private-resource checks.

Each bounded analysis receives at most 60,000 serialized characters (whole events),
current private memory and nearby assistant context explicitly marked as non-user
context. Oversized events stop the run instead of silently truncating user evidence.
The existing coding agent runs ephemerally, with a structured result and instructions
to analyze all events, distinguish stated/inferred/context and personal/project/company/
temporary scope, retain brief support, omit secrets, and consolidate against current
memory. This is a small agent prompt, not a generic ingestion framework. It retains
at most two useful writes per batch within the cloud slice's 30-lesson limit; reviewing
an event does not imply that a lasting preference was found. A correction exceeding
the evidence/revision capacity is explicitly reported as an omitted write; existing
provenance is preserved and no duplicate lesson is created to escape the limit. Model judgment remains
fallible: inspect/correct/forget are the review surface. No dashboard or tests added.

Supplied instruction/environment blocks and tool output are not personal evidence.
The history API already separates authored user items from most supplied context;
additional recognizable instruction blocks are excluded conservatively. Attachments
and images are reported but not opened, so their contents are not claimed as analyzed.
User selections recorded only inside tool output are not inferred as authored text.
Subagent/attached threads are excluded; repeated inherited item ids are deduplicated.
The first-seen conversation origin plus the stable authored item id gives the evidence
identity; changing prose changes only its local revision digest. References are
`codex://threads/<origin>/items/<item>`: an agent can retrieve the cited original item
through the same history API. No original transcript is modified. Secret patterns
are redacted before analysis and rejected in writes; the agent must also omit secrets.
These heuristics do not prove arbitrary text is secret-free.

All local state is fixed at `~/.patchy/personal-brain-prototype/import`, mode 0700,
with private files mode 0600. Do not copy it into this patch or an issue/PR. The ledger
contains opaque ids/revision digests and excluded analysis thread ids. Temporary agent
input/output/logs are removed after analysis; prepared prose exists only in private
`pending.json` until delivery completes. This repository and its published snapshots
contain source only, never learned content. Analysis threads use an explicit marker
and `--ephemeral`; importer implementation sessions are also excluded, avoiding a
self-learning loop. An agent-created manual learning session must be added to the
private ledger's `excluded` ids before another scan.

The cloud forget epoch is captured before preparing analysis. Every write carries it,
the current revision, all evidence/parents, a random stable lesson id and a persisted
transport replay key. Only a successful cloud receipt (or an exact retained revision
when recovering a lost receipt) acknowledges delivery. A suppression refusal is reported
as suppressed, not delivered, and never retried with new ids. A failed batch stays
pending; rerunning resumes it before discovering new work. An epoch change discards
prepared analysis; it must be analyzed afresh. Completed source revisions are skipped
on repeat runs. Deleting the local ledger loses processing progress, but the cloud's
opaque source suppression still prevents replay of the same forgotten evidence identities.
Keep the ledger: its first-seen origins preserve identities when inherited originals become
unavailable or move between archives; a fresh adapter must preserve that mapping too.

`--prepare-only` leaves one private batch prepared without claiming delivery; rerun
the normal command to demonstrate recovery. `--max-batches N` bounds a trial run.
Terminal output and `coverage.json` show discovery, reviewed/pending events, per-batch
writes/suppression and body-free cloud status. Missing history is listed explicitly;
completion is never reported when a discovered history source is unavailable. This
slice is an initial run and reusable processing path: background cadence, pause/resume,
automatic consolidation policy and fresh-agent usefulness are #1685/#1686.

## Continuous learning PROTOTYPE — #1685

From the repository root:

```sh
python3 prototypes/personal-brain-prototype/scripts/continuous.py start
python3 prototypes/personal-brain-prototype/scripts/continuous.py status
python3 prototypes/personal-brain-prototype/scripts/continuous.py pause
python3 prototypes/personal-brain-prototype/scripts/continuous.py resume
python3 prototypes/personal-brain-prototype/scripts/continuous.py stop
```

`start` runs detached. Each reconciliation reuses `learn.py`, its private ledger,
source identities, prepared batches and cloud epoch fence. One bounded batch per
worker keeps backlog observable; another starts immediately while backlog remains.
Otherwise polling waits 60 seconds after completion, including failures. A scan,
analysis and network delivery add to that interval; it is not a 60-second delivery
promise. `status` reports the last reconciliation, pending count at that scan,
prepared events, failure and last known successful cloud update. “Current” means
caught up at the reported scan, not that history is watched continuously.

`pause` and `stop` wait for the active worker process group (including analyzer and
app-server) to exit before acknowledging. Resume reconciles history again. An
already admitted remote mutation can complete during cancellation; stopping a local
process cannot undo it. The cloud serves its last saved state independently. An
interrupted analysis is analyzed again; a prepared delivery retains its original
keys. Timed out attempts (15 minutes by default) fail visibly and retry. `start
--interval 30 --timeout 600` selects initial settings before the first start; existing
settings persist in private `continuous.json`. This prototype has no generic config UI.

On this Mac, `continuous.py install` installs only
`~/Library/LaunchAgents/com.patchy.personal-brain-prototype-1685.plist`: login startup,
restart on unexpected supervisor exit, with existing login credentials. Sleep needs
no hook: the next scan reconciles missed history. `stop` leaves learning stopped at
next login; `resume` enables it again. `continuous.py remove` stops the process,
unloads and removes only that plist. No Codex hooks, agent instructions or MCP
configuration are edited. Import checkpoints remain outside the repository to
preserve source identities and forgetting across reinstalls. Remove is not a cloud
memory deletion operation. A supervisor crash causes its worker to terminate itself;
restart resumes durable pending work. The Mac must be awake and logged in, Codex
signed in, and Patchy MCP authorized. The installer copies these two scripts to private `continuous-runtime/` outside
Downloads (macOS blocks launch agents reading Downloads). Reinstall after code changes;
remove deletes those copies too. No cloud unattended runtime is added.

The existing analyzer prompt consolidates into current lessons and revises contrary
evidence while retaining scope, tentative status and provenance. Existing storage
limits (30 lessons, 10 revisions, 8 evidence per revision) still apply; omitted
capacity-bound writes remain visible in the private attempt log. This is a throwaway
experiment, not an unbounded memory service. Do not run the one-shot importer beside
the continuous controller: pause/stop govern this controller's workers.

With learning stopped, `python3 prototypes/personal-brain-prototype/scripts/exercise_continuous.py`
exercises an invented scoped correction, revision consolidation, failed-write retry,
prepared-batch invalidation and forgotten-source replay against the actual cloud.
It deletes the invented lesson through forget, leaving only opaque suppression ids.
Real sleep/reboot and a new Srikar-authored correction followed by a later work session
remain human-use trials; restart/reconciliation and independent cloud retrieval are
the automated evidence, not a claim those human trials already occurred.
