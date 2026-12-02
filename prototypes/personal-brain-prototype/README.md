# Personal brain PROTOTYPE — #1683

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
are stored only inside retained revisions. For this slice, all evidence is invented.
Later importers must distinguish authored user messages from instructions and tool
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
No dashboard, history importer, background capture, task handoff, hosted inference
or platform changes are included. Real import waits for the access and hosted
persistence checks required by #1683.
