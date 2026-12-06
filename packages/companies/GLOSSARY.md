# Companies

The tenant and who is in it: companies, users, roles, invitations, deactivation and reactivation, and the company's look. The future language of groups, verified domains, SSO and the operator is defined here; its product decisions live in [the product](../../docs/product.md#companies), while caller identity belongs to [Auth](../auth/GLOSSARY.md) and patch ownership to [Patches](../patches/GLOSSARY.md).

## Language

**Company**:
The tenant every user and patch belongs to: exactly one company each, with nothing crossing that line except a patch made public. A company has a display name, a globally unique handle and at least one active admin.
_Avoid_: organization, workspace, team, tenant (this document's word for the concept, never the product's)

**Handle**:
A company's globally unique short name, fixed once created. It uses 3–32 lowercase letters, digits or hyphens, with no leading or trailing hyphen and a reserved set of platform names.
_Avoid_: slug, subdomain, namespace (what the handle opens, not the handle)

**User**:
One individual's Patchy account in exactly one company, carrying the member or admin role. Every active user can build; their machines act for them through [machine tokens](../auth/GLOSSARY.md), and their agents through agent connections. A user's name is never blank: someone whose sign-in carries none is named by their email's local part until it does.
_Avoid_: account, person (a user is the account, not the human), builder (every user is one)

**Single-key shortcuts**:
A user's own setting for whether patches' page-wide single-character [hotkeys](../patchy/GLOSSARY.md) fire for them, so speech input can't set one off by accident. It is on until they turn it off, follows them to every device, and a guest's is their own. Only the person changes it, from their signed-in browser: the account menu's switch, or the [shell](../serving/GLOSSARY.md)'s own dialog that a patch's shortcuts sheet asks for. The same switch turns it back on. The shell carries it into each patch it opens for them; a public patch's shell has no viewer, so its shortcuts stay on.
_Avoid_: hotkeys setting, keyboard mode, accessibility mode

**Member**:
The role every user has who is not an admin. A member builds — publishes patches with no gate — and reads the company's users, roles, states, pending invites, guests, connection metadata and look without management actions.
_Avoid_: viewer (the [Auth](../auth/GLOSSARY.md) identity, whatever the user's role), builder (a description, not a role), guest

**Admin**:
A user with the role that manages the company's invitations, roles, deactivation, reactivation, guests, teams, [connections](../integrations/GLOSSARY.md), look and agent access, and every [patch](../patches/GLOSSARY.md) in the company except publishing it. Managing a patch is not opening it: its content stays behind its audience. A company always has at least one active admin, and the last one can neither be demoted nor deactivated.
_Avoid_: owner (patches have owners; companies have admins), operator (Patchy, never a company role), superadmin

**Guest**:
A user of another company whom this company has shared one [patch](../patches/GLOSSARY.md) with, by a guest grant. They open it as themselves in this company, never its admin, and gain no membership or other patch. The company's directory names them as a guest while they hold any of its grants, ended ones included, but shows their email only in a patch whose grant is active, and shows them active there only while their account is too; that patch's pickers and member columns offer and accept them while their grant is active. People's Guests tab lists them, with what they hold, while any grant is active, and an admin can end all their grants in the company there at once. Not the [Runtime](../runtime/GLOSSARY.md)'s sandboxed patch code, which "guest time" and the guest wire name.
_Avoid_: outside person, external member, visitor, collaborator

**Terms revision**:
The "Last updated" date the terms or the privacy notice prints, naming the dated page whose words never change. Each document has its own; a release holds the current pair, and later is greater, so a release on older revisions asks nobody again.
_Avoid_: terms version, policy version, look revision

**Terms acceptance**:
A user's record of accepting a pair of terms revisions: who, which revisions, when and how. Sign-up records the pair in force when their user is created; the [terms prompt](../auth/GLOSSARY.md) records later ones. Each person accepts for themselves, guests included, and records are only ever added; one outlives the account it names. The terms are those of the service Patchy runs, so a self-hosted instance records none, at first-run setup or later.
_Avoid_: consent (an agent's consent, in Auth), agreement (the terms themselves), signature

**Directory revision**:
The company's durable record that its directory has changed, advanced with each join, departure, reactivation or change to a user's name, email or role, with each guest grant that starts, ends or goes with its patch, and with each team change. It lets readers detect changes to [candidates and resolved users](../primitives/GLOSSARY.md#language), including changes whose notification they missed, and a team's roster save is held to the revision its review was drawn at.
_Avoid_: roster version, membership timestamp

**Look**:
A company's default appearance for its patches: the fifteen named tokens and element styles of `look.css`, the brief in `LOOK.md` and an optional logo. Any active member reads it and only admins change it. A patch starts from it but may ignore or override it, and a company may have none.
_Avoid_: brand, theme, design system, style (a patch's own CSS, which may override the look)

**Patchy look**:
Patchy's own look, shipped with the release in this package, which stands in while a company has none: generation writes it into patch repos, and the look read hands it out for single-file pages. It is no company's revision: it carries no logo and no revision stamp.
_Avoid_: default theme, fallback style

**Look revision**:
One published look, numbered in order within its company with its author, time and note; its files never change. The company points at one revision as current, or at none, and restoring moves that pointer to an earlier revision without copying it. A restored revision keeps its own author, time and note; the **look restore** says who brought it back.
_Avoid_: look version (patches have versions), theme update

**Look restore**:
The company's record of its latest restore: the admin who moved the pointer, when, and an optional note why. It is one record, not a history: a later restore replaces it and a publish clears it, since the new revision's own author, time and note then describe the look. The look read carries it as `restored` and generation writes it into `index.json` as `lookRestore`.
_Avoid_: rollback (patches roll back), restore history

**Specimen**:
The fixed page Patchy owns that shows a look on plain elements: text, buttons, cards, a badge per status, a table, a form, an empty state, their states and the colour swatches, styled only by `look.css`. It checks the tokens and element styles, not the brief's recipes, and ships with the release so every agent shows the same page.
_Avoid_: sample page, style guide, preview (the file `patchy look preview` writes from it)

**Sample tool**:
A throwaway page an agent builds while capturing a look, from the candidate's `look.css`, the brief's recipes and the logo, so the person approves how their tools will look rather than only the specimen. It stays local and is never published; a gap it finds in the brief is fixed in the brief.
_Avoid_: mockup, demo patch

**Team**:
A named, company-owned set of people, with a stable identity across renames. People may belong to several teams. Admins manage every membership, other admins' and their own included. Members see every team and its roster, read-only. Teams own no patches or connections. An admin deletes a team only while no patch or connection audience names it, in any state; its memberships go with it and its membership changes stay. There is no restore: the way back is a new team.
_Avoid_: group, department, role, space

**Team membership**:
One company person belonging to one team. Removing it leaves their other memberships intact; adding it again joins the same team. Membership requires a recorded assignment for every role, admins included. An inactive person has no effective team membership.
_Avoid_: team role, ownership

**Membership change**:
An attributable addition or removal of one person from one team, by any admin, themselves included. The change and its authority revision become effective together; repeating an existing state creates no new change. It keeps the team's name, so it outlives the team.
_Avoid_: access log, patch history

**Invite**:
An invitation for one email address to join a company with a role: Clerk sends the email and Patchy owns the invitation, which expires after Clerk's default 30 days unless revoked or consumed sooner; resend replaces the emailed invitation and renews its expiry, while expired invitations remain visible for admins to resend or revoke. Several companies may invite the same address, each at most once while pending (including expired invitations), matched case-insensitively at sign-in; an email already belonging to a user is refused as already in a company.
_Avoid_: add user, share the company

**Invite link**:
How an invite reaches its person on a self-hosted instance, which sends no email: a link the admin copies and hands over, carrying a random token the invite keeps only as a hash, so it is shown once, when it is made. **New link** makes another and ends the earlier one, renewing the expiry; revoking, using or expiring the invite ends it too. Opening it is where the invited person makes their account and joins with the invite's role. A link is made only for an address an account can be made for.
_Avoid_: resend, invite code, magic link

**Reset link**:
How someone on a self-hosted instance, which sends no email, gets back into an account whose password they lost: a link an admin makes for them from their menu on People and hands over, carrying a random token kept only as a hash, so it is shown once, when it is made. It works once, for 24 hours; making another ends the earlier one, and revoking it, using it or deactivating its person ends it too. Using it sets a new password and ends every browser session the person has, in one step, then sends them to sign in; their CLI logins and agent connections keep working. An admin changes their own password instead; for an admin with no other admin, whoever runs the instance makes one with `reset-password` in its container.
_Avoid_: password reset email, magic link, recovery code, forgot-password link

**Create-or-join**:
The choice a signed-in person without a company makes: accept a live invitation for their email or, without an invitation, name a company and choose its handle as its first admin. The person becomes a user in the chosen company at that moment. A self-hosted instance offers neither: it holds one company, made at first-run setup.
_Avoid_: onboarding wizard, organization picker

**First-run setup**:
How a self-hosted instance, which holds one company, gets it: `/setup`, opened with the link each start prints until the company exists, makes the company, its first admin and their account in one transaction, then signs them in. The link carries the **first-run code**, made once and kept on the data volume until setup is done, so a link from before a restart still works; opening it exchanges the code at once for a cookie only `/setup` receives, so no page carries it in a URL, and without either the page makes nothing. Until setup every other page leads to `/setup` and the API, Patchy MCP and OAuth refuse; afterwards it says the company is set up, and nothing makes another.
_Avoid_: setup link and setup code (the Final step's line and the device login's code, in [Auth](../auth/GLOSSARY.md)), onboarding (what an agent walks a person through after login), bootstrap, install

**Verified domain**:
A company's proven work-email domain, reserved for domain-based joining and SSO. The future verification and access rules live in [the product](../../docs/product.md#getting-into-a-company).
_Avoid_: allowed domain, auto-join (the effect, not the thing)

**SSO**:
Company sign-in through its own identity provider instead of the ordinary sign-in choices. Its future domain enforcement and setup are recorded in [the product](../../docs/product.md#signing-in).
_Avoid_: enterprise connection (Clerk's word), SAML (one of the two shapes)

**Agent access**:
A company's switch, off until an admin turns it on, that lets its people's worker agents use the company's patches through Patchy MCP. Off refuses every agent's calls and new connections and cancels consents in progress, but ends no agent connection; on again, the same connections work. Admins turn it on and off on its own page, Agent access, which shows every member the state, who made the latest change and when, and who the admins are.
_Avoid_: MCP enabled, agent permission, agent mode

**Deactivation**:
An admin ending a user's company access and revoking every machine token, agent connection and approval not yet collected while keeping their data, reversible except that the last active admin cannot be deactivated. The pick page offers to keep their patches live or retire some or all in the same act, with confirmation of what breaks outside the selection.
_Avoid_: ban, suspend (the operator's act on a company), delete (the later act)

**Reactivation**:
An admin restoring a deactivated user's access to the same company and data, with a pick page offering to keep their patches retired or restore some or all, warned about sources that stay off. The user needs fresh machine tokens and agent connections; reassigned patches stay with their new owners and deleted patches stay deleted.
_Avoid_: un-revoke, restore token

**Suspension**:
The operator's future act of stopping a whole company's serving and publishing while keeping its data. The product's company-level lifecycle is recorded in [the product](../../docs/product.md#the-operator).
_Avoid_: freeze, lock, deactivate (an admin's act on a user)

**Operator**:
Patchy, running the platform, rather than a role inside a company or the driver of the CLI. Its future surfaces are its own login and dashboards, outside the company product and the `patchy` CLI.
_Avoid_: admin (a company role), superuser, staff, the CLI's user

Outside guests hold named grants on individual patches. Companies' roles and team memberships apply to people inside the company.
