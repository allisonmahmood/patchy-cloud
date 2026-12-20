## What changed

<!-- A sentence or two for someone using Patchy: the problem, and what is different now. -->

Closes #

## Look at

<!--
The one or two things worth a reviewer's eyes, each with its evidence inline:
a screenshot, a test red then green, numbers, command output. The `pr-evidence`
skill lists the ways to show a change.
-->

## How it was verified

<!--
What ran, and what wasn't checked. When the issue says what done means, show
it here, or say which part can only be shown after merge.
-->

## Release impact

<!--
Area and size labels are applied automatically. This section is the part no
automation can decide: whether the change breaks anyone already running Patchy
Cloud, which is what an upgrade note has to cover, and whether production can
go back past it.
-->

Tick exactly one.

- [ ] **Breaking** — requires action from anyone already running this
- [ ] **Not breaking** — no action required

<!--
"Breaking" means a change to the CLI's public behaviour, the API contract, the
database schema, or the configuration format that existing users must react to.

If breaking, describe the break and the upgrade path below. If not breaking,
say briefly why -- "lockfile only", "dev dependency", "internal refactor".
Leaving both boxes unticked is not an answer; it reads as "not filled in".
-->

- **What does a revert leave behind?**
- **Does the release before it still work with that?**

<!--
Answer both from judgment, for someone deciding whether to merge. A revert can
leave behind schema, rows in a new shape, mail sent, deleted data, changed
infrastructure, or a contract that clients now rely on. An additive column
usually leaves the release before it working. A dropped column it reads, or
rows it can't parse, don't. If the second answer is no, add the `one-way`
label: rolling production back past this PR would break that release.
-->

- **Does taking it need a step run by hand?**

<!--
A self-hosted instance takes a release only by starting its image: migrations
run at start, and any published release moves straight to the newest, past
every release in between. A step someone runs by hand, such as a backfill, a
key or setting to add, or a command on the server, never reaches it. If this
change needs one, the answer is yes: ship the step in the image so it runs as
the image starts, and say here what it does and how Patchy Cloud takes it.
-->
