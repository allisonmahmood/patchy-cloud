# Patches

What the company holds and how it is published: patches and versions, user ownership, sharing, visits and members' opens, owner quotas and the lifecycle. Product decisions live in [the product](../../docs/product.md#patches).

## Language

**Patch**:
A built unit in a company's cloud, owned by one user and published as immutable versions. Shared with the company by default, with public sharing available below tier 2.
_Avoid_: draft, page or tool for every patch (its two kinds, by tier), app (one possible patch), project, document (the HTML a version holds)

**Name**:
The human-readable label unique within a company's patch namespace, forming the patch's address rather than its identity. Retire and delete reserve its names until reclamation; renaming keeps the former name as a redirect until another patch takes it.
_Avoid_: id (the stable identity), title (the document's display text), slug

**Tier**:
Where a patch's code runs, counted from 1. Tier 1 runs in the reader's browser and reaches only its own patch; tier 2 adds request-scoped server handlers while a viewer has the patch open or their worker agent is calling it, and only tier 2 declares connections, shared sources or the member directory. It is not a pricing plan. In what a person reads, a tier 1 patch is a **page** and a tier 2 patch is a **tool**, the kinds All patches filters by.
_Avoid_: runtime (the thing a tier names), level, plan (tiers are capability, not pricing)

**Owner**:
The one user in a company a patch belongs to, and the only one who publishes to it. Any machine token acting as that user can manage the patch; an admin may manage an ordinary company patch in the portal or reassign it to an active company member, but cannot publish without becoming its owner.
_Avoid_: creator (a version has a creating machine; ownership belongs to the user), editor, author

**Reassignment**:
An admin changing a patch's owner to an active member of the same company, including themselves. The patch keeps its identity and every version's publisher attribution.
_Avoid_: transfer (a patch never moves companies), republish, claim

**Personal Brain**:
One protected tier 2 patch per person within their company, designated at its first publish with an initial template version. Its immutable personal audience admits only its active owner; administrators and guests gain no access. Owned resources never export cross-patch. Retirement, deletion and account deactivation preserve its identity through the existing recovery/reclamation lifecycle.
_Avoid_: one-person team, title-based identity, memory registry

**Sharing scope**:
The patch audience as clients released before team audiences read it: `company` for a Company or team audience, `public` for Public, and `personal` for a Personal Brain. Only the wire carries it; code reads the patch audience.
_Avoid_: visibility, token scope (a publishing key does not grant reading access)

**Guest grant**:
One person's access to one patch of another company, written by Share, the owner's or an admin's, and kept when it ends, whether the sharer removes them or they remove it themselves, so history still names them; sharing again restores it. It admits them only while the patch is live, tier 1 or tier 2 reading no other patch's shared table or store and declaring no connection that [blocks guests](../integrations/GLOSSARY.md), and at its current version (`GuestGrants.unavailable` says why not, as `@patchy/api`'s `GuestReason` code, which `guestReasonText` words), survives public scope and retirement, and goes with the patch's reclamation.
_Avoid_: invitation (no acceptance step), membership, permission (a grant has none)

**Openable patch**:
A patch in the credential's company, within its sharing reach and neither disabled nor gone, eligible for discovery and inventory reads in any lifecycle state. The persisted audience and current membership determine that reach; roles do not grant content access; personal audience explicitly requires the active owner. Openability grants neither ownership nor permission to serve an off patch.
_Avoid_: serving (requires live), publishable (requires the live patch's owner), manageable (owner or admin)

**Patch repo**:
The local working copy for one patch: its source tree, definitions, declarations, explicit tier and target instance. Once published, its identity ties later publishes to that same patch.
_Avoid_: project, workspace, source (a repo holds the source; it is also the unit)

**Publish**:
The act that puts a patch up: a new version, live at once to everyone the patch is shared with. There is no unpublished patch or working copy in the cloud.
_Avoid_: deploy, upload (moving bytes, not publishing), release, promote

**Primitive**:
A capability the cloud provides because a patch declared the need, belonging either to that patch or to its company. Patch-owned tables and file stores are defined in the manifest and provisioned additively at publish; their language belongs to [Primitives](../primitives/GLOSSARY.md).
_Avoid_: resource, service, addon

**Extension**:
A future patch that plugs into another patch. The composition model is not yet designed.
_Avoid_: plugin, module

**Retire**:
Taking a live patch off its address indefinitely with everything kept, restorable by its owner or an admin.
_Avoid_: unpublish, archive, disable (the operator's take-down), deactivate (a user's state)

**Delete**:
Taking a live or retired patch off for a fixed recovery window, with its address and contents kept until the deletion sweep reclaims them. The owner or an admin may restore it before that window ends.
_Avoid_: destroy, purge, retire (the shelf, with no clock)

**Restore**:
Bringing a retired or deleted patch back live at its reserved address, by its owner or an admin, warning when its current version's shared sources are off.
_Avoid_: undelete, republish (restore makes no version)

**Recovery window**:
The 30 days after a delete during which the patch can be restored; when it runs out the deletion sweep reclaims the patch, its versions, resources and names.
_Avoid_: grace period, trash (the state, not the clock)

**Rollback**:
Moving a live patch's current version to any retained version, without creating a version or changing its data, provisioning, sharing, description or name.
_Avoid_: revert, redeploy, undo

**Dependant**:
A live, enabled patch that declares one of this patch's shared tables or file stores in any retained version, even when its current version dropped that declaration. Lifecycle warnings identify distinct dependant patches and their owners; discovery also associates each openable dependant with the tables or stores it reads.
_Avoid_: consumer (a runtime word), subscriber

**Description**:
One paragraph saying what a patch does, written by the building agent and editable by its owner or an admin. It is local-owned with [description sync](../patchy/GLOSSARY.md): publish sends the repo's text, and newer cloud edits pull back into the repo with a notice.
_Avoid_: purpose (the agent instruction, kept separately), title (the document's `<title>`), summary

**Version**:
One immutable publication of a patch: its HTML and optional server artifact, manifest, release and contract versions, publishing machine token and provenance. Numbered from 1 per patch; revoking its publishing key or changing sharing does not change its content.
_Avoid_: revision, upload (the act, not the record)

**Publish contract**:
The promise that a successful publish leaves both a version and its content, while a refused publish leaves no version and content from failed or refused attempts is durably queued for reclamation. An uncertain outcome preserves committed content while unreferenced bytes are eventually reclaimed; retrying the same attempt returns its original result, even when the instance's current release has changed.
_Avoid_: two-phase commit, saga

**Manifest**:
The serializable description of one version's name, release, tier, owned resources, declared connections, shared tables, shared stores and member directory, server handler contracts and SDK imports. It describes the patch's contract rather than executing its source.
_Avoid_: config (the source from which a manifest is produced), inventory (the cumulative provisioned definitions)

**Inventory**:
The cumulative provisioned definitions, company-readable through the openable gate rather than ownership and preserved when a current version omits them. Unavailable inventory is unknown, not empty; see **Inventory** in [Company database](../company-database/GLOSSARY.md), its owning glossary.
_Avoid_: manifest, current schema

**Unused definition**:
A provisioned definition omitted from one version's manifest without removing its resource or data. Older versions that still define it retain access.
_Avoid_: dropped resource, deleted definition

**Publish key**:
The owner-scoped identity of one publish attempt. Resending its unchanged payload recovers the original result; a changed payload under the same key is a conflict, not another version.
_Avoid_: patch id, machine token, version id

**Bundle**:
A self-contained artifact of one version: the HTML content or the closed server module. A single HTML file publishes as a tier 1 bundle, checked for embedded resources as a repo's built page is. HTML runs only inside the sandbox.
_Avoid_: source tree, manifest, patch (the entity that holds versions)

**Repo snapshot**:
The files of the patch repo one version was published from, without managed files or what `.gitignore` excludes, kept with that version so anyone who can open the patch can get the repo back. It is never served and never public; a page published from one file has none and reads back as that file.
_Avoid_: source (shared-resource and connected sources already use it), backup, archive, checkout

**Deletion sweep**:
The reclamation of deleted patches past their recovery window, including their versions, resources and names, and unreferenced content left by failed publishes. Content awaiting removal stays durably queued until removal succeeds.
_Avoid_: cleanup job, garbage collection, reaper, purge

**Visit**:
One successful serving of a patch from the instance, at its latest or a version URL. Recording its count is best-effort and never costs the reader the page if it fails; it is never an analytics event.
_Avoid_: view, hit, page load (a visit is a serving that succeeded, not a request that arrived)

**Open**:
One person's record of opening a live patch's address while signed in: when they last opened it and a score where each open counts 1 and halves every week. Reopening it within ten minutes of the last open adds nothing to the score but still moves the last open, so flipping between two patches counts each about once. Only the current version counts, so reading an older version leaves a newer one unread. It exists to build that person's own Home: it ranks Your usual, and having none for a colleague's live patch is what the dot after its name says on Home's Tools, Pages and Shared with you; nobody else reads it, and owners and admins see only the visit count. The first one a member records for someone else's patch is also reported to Patchy's own analytics as `patch.first_opened`, by ids, to count [activation](../analytics/GLOSSARY.md), and is shown to nobody. A member signed in records one on their company's public patches too, and a [guest](../companies/GLOSSARY.md) on a patch shared with them, which is never reported; a public page read signed out, or by anyone else outside the company, records none.
_Avoid_: view history, recently viewed, tracking (it records a person's own use for that person)

**Live patch**:
A patch that has been neither retired nor deleted. A separate operator take-down can prevent it serving without changing its lifecycle state.
_Avoid_: active patch, published patch (every patch is published)

**Patch quota**:
The ceiling on non-deleted, non-disabled patches one owner user may hold, surviving a restart and a replacement machine token. Retired patches still count; it is separate from the per-machine rate limit on creating patches. It gates creating patches only: restoring or reassigning one can leave an owner above it.
_Avoid_: patch limit (the per-minute one), storage quota (this counts patches, not bytes)

**Patch event**:
A committed publish, update or owner deletion, attributed to the user who acted; reclamation belongs to the instance. Events contain ids, sizes, counts and states, never content, a filename, a URL or an address.
_Avoid_: audit log, activity feed

**Patch audience**:
Who may open a patch: everyone at its company, anyone with the link to its current version (Public, for a page), or the people on any of one to 100 [teams](../companies/GLOSSARY.md). It must include the owner. A first publish commits it with the version and defaults to Company; later publishes keep it. The owner, or an admin, changes it without publishing, on a live, retired or recently deleted patch. A Personal Brain instead has an immutable personal audience that admits only its active owner; only create-only Brain setup can establish it. Guest grants add to ordinary audiences and never to personal. Roles do not bypass admission.
_Avoid_: scope (the wire's compatibility reading, with personal reported explicitly), visibility, permissions

**Content access**:
Opening a patch: its page, description, versions, log, `pull` and agent tools. Only its audience and guest grants give it.
_Avoid_: management (what admins have without it)

**Management access**:
What an admin has to ordinary patches of their company, and an owner to theirs while they can open it (Personal Brains remain owner-only): its title, owner, audience, state, guests and dependants, and changing its owner, audience, sharing and lifecycle. Its flows show the act's impact on the sources and connections the patch uses, by their identities, states and reach counts, never their content. Serving another version needs content access. An admin gets content access as anyone does, by joining one of its teams.
_Avoid_: oversight view, recovery view (one card serves both)

**Stuck owner**:
An owner who can no longer open their patch, so can neither publish to it nor manage it. They still see it and are told to ask an admin, who reassigns it to someone who can open it.
_Avoid_: orphaned patch (it still has an owner)

**Owner history**:
On a patch's card, for its owner and admins: every audience change someone other than the owner made, and every admin added, by anyone, to a team its audience named at that moment. Each entry is kept as it happened, so a later demotion or audience change never hides it.
_Avoid_: audit log

**Pin**:
One person’s saved shortcut to a patch, keyed by person and patch identity. Pins keep their original order and survive a rename or temporary loss of access; navigation includes only live, currently openable patches. Pinning grants no access. Reclamation removes a patch’s pins.
_Avoid_: bookmark, favorite
