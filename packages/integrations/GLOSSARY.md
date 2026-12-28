# Integrations

The company capability for connecting outside systems without handing credentials to patches. Postgres, PostHog, Pidgeon, Attio, Email, GitHub and Notion connections and their discovered metadata are managed here, and, behind the **Models switch**, model providers and the model roles mapped to them; the `connections` API group exposes their safe metadata to active members. [Companies](../companies/GLOSSARY.md) owns membership and teams, and [Runtime](../runtime/GLOSSARY.md) uses the initiating viewer as the effective principal for connection calls, which also check that the patch's owner may build with the connection.

## Language

**Integration**:
A capability Patchy ships for reaching an outside system, the same capability for every company. Postgres, PostHog, Pidgeon, Attio, Email, GitHub and Notion connections are built; OAuth integrations such as Salesforce and Gmail remain future work.
_Avoid_: connector, app (Zapier's word), resource (Retool and Windmill's word), toolkit

**Wire row**:
One integration operation's service-free contract in `@patchy/api`: its name, alias-free input, guest arguments, public output, read or write access and argument limit id. Read rows may opt into live dev reads and snapshot revisions. Runtime and dev inventories derive from the integration's wire table; execution stays in the integration.
_Avoid_: handler (the runtime adapter), endpoint (the transport)

**Runnable row**:
The implementation paired with a wire row: planning against the declaration's snapshot, or a check that needs none, provider execution, result encoding and Recent calls parts. Every write row also supplies its offline `simulate(snapshot, input)` result. A wire row without an implementation, or a write without simulation, fails to compile.
_Avoid_: hook, callback registry

**Call envelope**:
`Call.run`: the shared order around a runnable row. The door admits its caller; the envelope runs the row's snapshot-free check before anything else can refuse the call, loads without secrets, plans, holds a place, rechecks the caller and current connection, checks write access, then exposes credentials lazily and runs the row. Pidgeon, Notion, Attio, PostHog, GitHub, IMAP and Postgres use it. Published input drops the declared alias before reaching the row.
_Avoid_: provider runner, transport

**Place**:
The non-secret identity whose capacity a call holds, derived from the current connection display rather than a generated snapshot or decrypted key. Pidgeon's is its inbox id. A place or target changed while waiting refuses `connection_changed` before anything is sent.
_Avoid_: credential, snapshot key

**Hold**:
The integration's way to lend its place for one call and run the envelope's admission after the wait. Request APIs use `slotted`, which makes the integration's place and hold from one key, so the slot and the check after the wait never disagree: Attio workspace, PostHog region and project together, or GitHub installation. GitHub checks its cooldown before the slot wait and again once admitted, so a call whose connection changed meanwhile hears that first; token recovery stays inside its runnable rows and opens the key only once the reloaded connection is still connected to the same installation. IMAP and Postgres retain their own pools behind the same interface, lending only the current credential revision and decrypting only when a new session is needed. IMAP admits again after login; Postgres checks again after connect and retries acquisition after a rotation. Local Postgres holds its PGlite fixture without credentials. `Held` carries the admitted connection, memoized credentials and sender or session. IMAP attachment staging releases the mailbox before creating its temporary Upload, keeps the attachment buffer until staging finishes, and declares `tracksEffect` despite its read access.
_Avoid_: shared pool, lease (a database connection's lifetime)

**Once**:
The write dispatch marker around the one request that changes the outside system. It marks `pending` at transport; a definite provider refusal marks `refused`, while success remains `pending` until a usable reply is prepared. Pidgeon's email marker wraps only the final send POST, with its ledger still enforcing one send per draft key.
_Avoid_: retry, idempotency (the send ledger's guarantee)

**Applied**:
`details.applied` on every failed integration write: `false` means this call changed nothing; `"unknown"` means the write may have applied, including an earlier attempt with the same draft key. Earlier attempts count for refusals made inside the call envelope, so there `false` also rules them out. The door's viewer, declaration and owner refusals, and the gateway's refusals before the handler, describe only this call. The sticky `uncertain` marker is set before recovering an earlier possibly sent request, and before anything can refuse a send whose draft key's row shows the same email may have left or another attempt holding it under a live claim. While a ledger lookup for an earlier attempt is under way the call is unresolved, which also answers `"unknown"`. Provider codes, details and recovery instructions remain the integration's.
_Avoid_: success (successful results keep their existing shape), sent (model calls' separate contract)

**Recent calls parts**:
The safe names and ids a row selects from unchecked arguments for its call text. Each part is bounded and checked separately, joined with a format marker into the existing `resource` column, then escaped once by each HTML reader. Stored lines without the marker retain their legacy formatting; bodies, values and credentials are never parts.
_Avoid_: payload log, audit body

**Connection**:
A credentialed instance of an integration, used by a patch rather than owned by it. Today's company connection carries a handle and an admin description and is shared company-wide; pausing preserves its identity and metadata while denying new use.
_Avoid_: data source, datasource, connected account, credential (what it holds, not what it is)

**Connection discovery**:
The member-readable list of the company's connections and their state, with declaration hints for connected ones and setup guidance for disconnected ones. Offered integrations are optional; drilling into one connection reveals its current immutable snapshot and taken-at time, or reports the snapshot unavailable.
_Avoid_: connection administration

**Catalogue**:
The integrations Patchy offers a company, each with its mark, a line on what it gives patches and how many connections the company already has, then a row to ask for another. Admins reach it from the Integrations page, which lists the company's connections, through Connect an integration; it is not that list. With nothing connected it is the Integrations page, the same rows at the same width.
_Avoid_: marketplace, app directory

**Connect frame**:
The one page every integration connects through, drawn from what the integration says, its connect spec: what to make in the other system first, the credential's fields, any sections a sign-in unlocks (GitHub's repositories), its example name, and what it reads, never does and one caveat. The frame owns the order, the Name section, the access list's platform facts, the actions and where refusals read, so a new integration adds data, never a layout. A **model provider** connects through it too, with no Name section, since patches name its roles instead, its submit Test and connect, since its **provider key check** runs before the key is kept.
_Avoid_: walkthrough, wizard, connector setup

**Pause / Resume**:
An admin's reversible stop of a connection, stored as disconnected: patches that declare it are refused until Resume, which tests the stored credentials first, reconnects it and keeps its identity, metadata and every declaration. The pages show it as Paused, a badge; the API and CLI keep `status: disconnected` and `reason: not_connected`.
_Avoid_: disconnect (what ending a connection is called), suspend, disable

**Disconnect**:
Ending a connection: Patchy forgets its credentials and frees its handle, keeping the snapshots patches were published against; stored as a delete. Refused while any stored version declares it, naming the live patches to remove it from and every other patch whose stored versions declare it. A Pidgeon one forgets its key, which stays valid in Pidgeon: Patchy can't revoke it, so the admin does, in Pidgeon.
_Avoid_: delete, revoke, remove

**Replace key**:
Giving a connection new credentials for the same target, keeping its identity. For Attio and Notion, Patchy discovers the new credentials’ reach and asks for confirmation if they would lose access to any object, list or data source in the current snapshot. Replace anyway names the missing items and the live patches that may be affected. The action is called Replace credentials for Postgres, Replace password for IMAP, Replace token for Notion, Replace key for the rest. Stored as a rotate.
_Avoid_: rotate, reconnect

**Needs attention**:
A connection Patchy stopped, or whose state waits on an admin, for its integration's own reason, shown with its fix: an Attio key a check found writable (paused by Patchy, fixed by Resume or Replace key), an IMAP **login pause** (fixed by Replace password or Test), a Pidgeon test key (fixed by Replace key with a live one), a GitHub App uninstalled (paused by Patchy, fixed by Reconnect), its permissions changed (paused by Patchy, fixed by Resume) or a repository **left** its installation (fixed by Refresh, Resume or Change repositories), and, for admins on Home, a connection disconnected while live patches declare it, a paused model role among them, and a paused model provider whose roles live patches declare, named once (each fixed by its Resume on the Models page). A GitHub connection **suspended on GitHub** shows that in place of Connected instead. Distinct from Paused, which an admin chose; Postgres and PostHog have no reason of their own.
_Avoid_: broken, error, unhealthy

**Unused**:
A connection no stored version of any company patch declares, which is exactly when it can be disconnected. A connection only older versions or retired, deleted or disabled patches declare is used by no live patch, but is not unused; its row reads "None live" with how many.
_Avoid_: idle (a statement about calls), orphaned

**Model role**:
A connection of the `models` integration, what a patch's action asks a model through: a fixed handle and a fixed kind, **decision** (fixed questions in, probabilities out) or **text**, a description, an audience and a block-guests setting, as any connection has. An admin maps it to one **model provider** of the same company and a model id there, which may hold a slash, and remaps it at any time; patches follow from their next call, since its snapshot holds only its kind. Its own state is an admin's: connected, or paused by its own Pause. Whether it is **available**, which is what patches and discovery get, also takes its provider: a connected role is unavailable while its provider is paused, or of an integration the running release doesn't know, and discovery and detail read it as paused then, while its own state stays connected and Resume of the provider brings it back. Builders find one wherever they find connections, by its audience: `list connections` gives its kind and, while it is available, the `patchy add models/<handle>` hint every connection gets, and Integrations lists it as a row, Paused while it isn't available, with no page of its own. Deleting one is refused while any stored version declares it, current or not, so pausing is how to stop one.
_Avoid_: model (what a provider serves), prompt, agent

**Model provider**:
The company's key for one model provider, OpenAI, Anthropic, Azure OpenAI, Amazon Bedrock, OpenRouter or an OpenAI-compatible endpoint: a connection of that provider's own integration (`openai`, `anthropic`, `azure-openai`, `bedrock`, `openrouter`, `openai-compatible`), its key sealed as every connection's credentials are, and refused unless a request header could carry it. An OpenAI-compatible one is a company's own gateway or hosted models at the address its admin typed, `https` on port 443 by a name, never an IP address, sealed with its key, which goes to that address alone, reached only through the **pinned dial**; Replace key keeps its address, and Change address, its own item, moves it with a key for the new one, checked there before anything is saved and reported as its own change. An Azure OpenAI one is the company's own resource there: its name, which makes the address and is never a typed host, sealed with one of its keys; Replace key keeps that resource, since another resource is another provider. Bedrock's key is three values sealed together, an AWS region code (never a host) and an IAM user's access key id and secret access key, refused unless they are in that form; its calls go to that region's endpoint, signed with that key, and Replace key keeps that region, since another region is another provider. Replace key shows a resource, region or address and asks only for the key, and refuses a provider whose stored credentials don't say which, or name one today's rules don't take, since no new key can keep it: a resource or region is a new provider's to replace, an address Change address's. Replace key and Change address each send nothing once the key or address their dialog showed has changed. Its key is checked on connect and on Replace key by its **provider key check**, and refused if the check fails. Only admins see one, on the **Models page**, and in Home's **Needs attention** while it is paused under roles live patches declare: no builder's listing, detail, offer, form, generation or declaration names one. Shown by its type; the first of a type is `main`, and a second takes a name. Pausing it stops every role on it at once, and resuming checks its key first and starts again its roles not paused on their own; Replace key keeps a paused one paused; deleting one is refused while a role points at it.
_Avoid_: model connection, API key (what it holds), vendor

**Provider key check**:
The read a model provider gives for free that shows it accepts a key, through the wire every call takes: OpenAI's and Anthropic's model lists, Azure OpenAI's at the resource, Bedrock's ListFoundationModels, OpenRouter's key, which refuses a management key and one whose guardrails allow only regional addresses, and an OpenAI-compatible endpoint's model list at its address, through the pinned dial, which refuses an address that doesn't resolve, or resolves to no public one. It says the key was accepted, never that calls will work, which only a call shows. Connect, Replace key, Change address, Check key and a provider's Resume ask it, each counting toward `models.checks.perMinute`; a key it refuses is refused there in Patchy's words, under the field it is about or above the button when no field is, and a Resume it refuses leaves the provider paused. Its last outcome is kept beside the provider for the key it read, in the order the checks began, and read only while that key is the provider's. A role's dialog suggests the models the provider lists, except Azure OpenAI's, whose deployments are the admin's own names; each read counts toward `models.suggestions.perMinute` and advises only: spent, failing or slow, it suggests nothing. No provider is asked about a model when a role is saved, since none documents an answer that tells a missing model from a missing path or an alias.
_Avoid_: key test, Attio's key check

**Pinned dial**:
How Patchy's host reaches an OpenAI-compatible provider's address, the one place it dials somewhere a company chose with a key attached, and only through it: at connect, the key check, suggestions, the test call, a dev model call and every published call. The address is admitted first, as IMAP's mail servers are: `https` on port 443 by a name, its name resolved once and every answer a public address, IPv4 first; then the call's final check, the last thing before the request, and its key goes only if it is still sealed with that address. The address is read for the key the call's first check read, so a provider moved, rekeyed or deleted since is `connection_changed` with nothing resolved, and a read or an admission that fails asks the final check before it answers, so a refusal of the caller's authority or the provider's state is never masked by one about the network; then one HTTP client made for that admitted address alone connects to it with the name for TLS, its certificate and `Host`, whatever `NODE_TLS_REJECT_UNAUTHORIZED` says, never pooled, never through a proxy, never following a redirect, sending nothing outside the address's base, every answer asked uncompressed. An address resolving, wholly or in part, to a private network's, loopback, link-local or a cloud's metadata address is refused before anything is sent.
_Avoid_: SSRF filter, allowlist

**Models page**:
The admins' page under Integrations, `/settings/integrations/models`, reached from Connect an integration: each model provider a section with its state and when its key was last checked, Add role or Resume, and Check key, Replace key, Change address for an OpenAI-compatible one, Pause and Delete, over a table of its roles with each one's last 7 days, Edit, Test call, Calls, Pause or Resume and Delete, the header giving the calls across every role for the same days; a role's count, and Calls, open its calls in a dialog: its latest calls, from any day, as every connection's Calls tab lists them with each call's tokens, a dev call marked Dev and an admin's test call Test; Add role and Edit suggest the models its provider lists to the key (**provider key check**), and a save asks no provider about its model; every change a dialog over the page, opened by a query on the page's own address. With nothing connected it lists the providers to connect. A refused Delete names what uses the record and offers Pause. A role's **test call** says exactly what it sends, a fixed question or instruction, to which model on which provider and that it spends on the company's key; it is a model call made as the admin, through both checks, the host's admission queue and the final check, which reads the admin's authority again with the role, and it answers as a receipt of the model, the time and the tokens, nothing of the answer, or a refusal with its code and Edit. It exists only while the Models switch is on, and anyone who can't use it, a member or someone signed out, gets what a host without it gives: the page, its dialogs and its providers' connect pages read as missing ones, and the posts under the page as no address at all.
_Avoid_: model settings, AI page

**Role day**:
One model role's count for one UTC day by the database's clock: its calls, those that returned no answer, a refusal before anything was sent included, the tokens in and out its providers reported, and, for each side, how many calls they reported no count for, so each total that is only part of the calls says so, a reported zero shows as zero, and a side none reported reads as unknown, never zero. Every attempt the host records as a `model` event for the role is counted once, a published call against the role its alias declares, a dev call against the role the door read for it, a test call once its company's minute admits it, where its row in recent calls begins; a call naming no role of the company counts nothing. The count is written off the call's path, after it settled, in the host's one lane of a few writers and a bounded backlog: a count dropped, cancelled at its deadline, refused, or still waiting when the host stops is lost, never the call, one whose write the stop cut off may be, and each is said as a `model_count` event. The Models page reads today's and the six days before; a company's older days are dropped as its next day's first count is written, and a role's days go with it. It keeps nothing a call sent or got back. Admins see it, on the Models page alone.
_Avoid_: usage (who declares a connection), spend, billing

**Decision call**:
`models.decide` on a decision role: fixed questions in, each a `choice` among described options, a `scale` of ordered levels or a `yesNo` statement, and probabilities out, never text. A question the model refused answers `null` while the others answer, and every answer is checked on the host against its question's options or levels and probability bounds. On OpenAI, Azure OpenAI and OpenRouter it is one Decisions API request; Anthropic and Bedrock have no decision endpoint, and an OpenAI-compatible endpoint's free check can't show that it answers one, so no decision role is made or remapped onto any of them.
_Avoid_: classification call, prompt

**Text call**:
`models.generate` on a text role: instructions and input in separate positions, a required `maxOutputTokens` the provider enforces, and a short text out, or a value of a typed `output`'s shape, checked on the host. Patchy decides how it ended from the provider's own answer before anything decodes it: a refusal, a cut-off at `maxOutputTokens` or another stop is never a success. A typed output goes as the provider's own structured output where it documents one for the model, and otherwise as a request for JSON in the instructions, never as a tool; on Azure OpenAI one past its 100 object properties or five levels of nesting, counted the careful way, and on OpenAI one past its limits on a schema's strings or nesting (`Models.capabilities`), is asked for as JSON too. On OpenAI it is one Responses API request, on Anthropic one Messages API request, where `maxOutputTokens` also counts the model's thinking, on Azure OpenAI one Responses API request to the resource, the role's model being a deployment's name, on Bedrock one Converse request in the provider's region, on OpenRouter one Chat Completions request, its cap binding, the plugins OpenRouter would apply off, and its answer the message's content and never the reasoning beside it, and on an OpenAI-compatible provider one Chat Completions request to its address through the pinned dial, a typed output always asked for as JSON in the instructions, its answer read by the rule OpenRouter's is (`ChatCompletions`), and one not in the protocol's shape read as one Patchy can't read, never as the key. A refusal by Bedrock's guardrail or content filter is `model_refused`, and its attempt's `outcomeDetail` keeps which stop it was.
_Avoid_: completion, chat, agent

**Model call**:
A decision call or a text call. One provider request, never retried and never following a redirect (on HTTP/1.1, where the runtime's fetch doesn't resend it either), made by the host on the role's provider with the company's key, only from an action. It is checked before it takes capacity, and again once the request is prepared: the viewer's door is asked, then the role, its provider, the owner's authority and the key are read from one snapshot, and that key is sent; a change that lands after that read may still see it sent. Every refusal the host gives says in `details.sent` whether the request reached the transport; a reply lost on its way back has no `sent`. Patchy records each attempt the host sees as one `model` event, refusals before the handler included, never what was sent or answered, and counts each one past the alias on its role's **role day**; its row in the runtime log keeps the role's model and the tokens its provider counted. `patchy dev` makes real ones too, through a **dev model call**, and an admin makes one from the Models page as a role's test call, recorded as a `test` attempt.
_Avoid_: AI request, inference

**Admission queue**:
The host's one queue for provider requests: a call waits for a host permit and its provider record's permit together, first come first served per provider record, within its own deadline, and holds both until its answer is read or it ends. Nothing is sent while it waits. Published calls, `patchy dev`'s dev model calls and an admin's test calls all pass it.
_Avoid_: rate limiter, fair queue (not built)

**Capability matrix**:
What each provider can serve per role kind, from its own documentation: endpoint, credentials and the models that can serve it, each row naming its page (`Models.capabilities`). A provider and kind it doesn't hold serve no role: a role of that kind is neither made nor remapped onto that provider. A decision call is sent only to a model it lists, OpenAI's `gpt-6-luna`, or on Azure OpenAI to any deployment, whose name doesn't say which model it serves; OpenAI documents a typed text call's models as a lower bound, so its own refusal answers for those, and Anthropic lists them, so a model off its list is asked for JSON instead. Azure OpenAI lists models and versions, which a deployment's name doesn't reveal, so a typed call there goes as its structured output within its 100 object properties and five levels of nesting, and past either asks for JSON, as on Bedrock. Bedrock gives them on each model's own card, so every Bedrock model is asked for JSON. OpenRouter supports structured output per endpoint, so a typed call there always goes as structured output, sent only to an endpoint that takes every parameter sent; a decision goes to any model, its slug not saying whether it decides. Where it lists the models for a kind, as OpenAI does for decisions, a role of that kind is refused any other when it is made, remapped or edited (`model_not_served`). A model on OpenRouter is named by its author and slug, never with `:online`, the variant that searches the web, never under `openrouter/`, OpenRouter's own routers and tools, and never a router, which picks a different model for each call: the store checks each when a role is made, remapped or edited there (`invalid_model_id`, with its reason), and the adapter again before a call is sent. Bedrock's check (`ModelsBedrock.check`) runs on connect, Replace key, Check key and Resume, and lists the region's foundation models as suggestions.
_Avoid_: support table, compatibility list

**Models switch**:
The host setting `PATCHY_MODELS`, off unless set and off in production, on in the dev runner and in tests. Off, the server hides any model provider or role it holds and none is made or used, as a release before Models would: discovery neither lists, offers nor answers a role, neither is made, and the Models page and its providers' connect pages have no route.
_Avoid_: feature flag, Models toggle

**Personal connection**:
A future connection belonging to one user rather than their company, such as that user's Gmail. Its credentials and lifetime follow the user; the access rules live in [the product](../../docs/product.md#company-and-personal-connections).
_Avoid_: user resource, private connection

**Connection handle**:
The immutable name a company connection carries beside its integration — `warehouse` in `postgres/warehouse` — distinguishing one integration's connections in one company. Two integrations may each have a `warehouse`, so the integration and handle together name a connection. A declared connection binds to its stable identity, not a later reuse of that handle.
_Avoid_: alias, connection id (the identity, which never changes)

**Declaration**:
A tier 2 patch's statement of a connection, shared table, shared file store or company member directory its handlers use but it does not own. It binds the required resource's identity and metadata where applicable, never grants access; below tier 2 a patch declares nothing.
_Avoid_: dependency, requirement, scope request

**Description**:
An admin's hint about a connection's purpose, helping a builder choose it. It neither grants nor restricts access.
_Avoid_: permission, policy, grant

**Block guests**:
An admin's setting on one connection that keeps a patch's [guests](../companies/GLOSSARY.md) out of every patch whose current version declares it, while it's on. Their grants stay, so they're back once it's off or the patch stops declaring it; members are unaffected. Off for every connection until an admin turns it on, and it applies to the next call. The owner and admins see why on the patch's card and in Needs attention, and publish warns.
_Avoid_: guest access, allow list, sensitive flag

**Metadata**:
The source's shape as discovered for one connection, never its business rows. Postgres metadata is a schema snapshot; PostHog metadata is an events snapshot; Pidgeon metadata is an address snapshot of its inbox; Attio metadata is a workspace snapshot; IMAP metadata is a mailbox snapshot; GitHub metadata is a repository snapshot; Notion metadata is a data source snapshot; a model role's metadata is its kind alone. A stored snapshot names its own integration, so it reads correctly after its connection is deleted.
_Avoid_: instance, fixture

**Schema snapshot**:
An immutable description of a connection's relations, columns, keys, enum labels and named exclusions. A failed discovery leaves the previous snapshot current.
_Avoid_: inventory (the cumulative authority for patch-owned resources), schema revision (Primitives' term)

**Events snapshot**:
An immutable list of a PostHog project's event definitions and event and person property definitions, with their types and descriptions, never events. Its types are hints for writing HogQL; a query may name anything the project has.
_Avoid_: event catalogue, schema (PostHog has none to snapshot)

**Address snapshot**:
An immutable description of one Pidgeon inbox: its address and display name, what patches may do with it, whether the stored key is a test key, and its labels, never mail. Refresh labels takes a new one with the stored key.
_Avoid_: mailbox, inbox snapshot

**Workspace snapshot**:
An immutable description of one Attio workspace's shape: its objects and lists by API slug and id, a list's parent objects, each attribute's slug, title, type and cardinality, a record reference's targets, and the active options of each select and status, never a record. What discovery left out is named in it, and selects and statuses whose options it ran out of budget for are marked as skipped.
_Avoid_: CRM schema, data model (Attio's word for the objects alone)

**Key check**:
Attio's `/v2/self`, asked at connect, Test, Refresh, Resume and Replace key, failing closed: the key must be an active workspace token holding the read scopes Patchy needs and no write scope. A check that finds the stored key can write pauses the connection, which then needs attention, naming the scopes and the admin whose check it was, unless a newer key replaced it meanwhile.
_Avoid_: key test, token validation

**Workspace gate**:
The calls and discoveries one server process lets run at once against one Attio workspace, shared by every connection to it and by `patchy dev` and published patches, inside one gate for all of Attio. One that can't get a slot before its deadline is refused busy, having sent nothing.
_Avoid_: pool, rate limit (Attio's own)

**Data source snapshot**:
An immutable description of the data sources a Notion workspace-owned internal connection can discover, with property ids and types, status groups, relation targets, access and named exclusions. Tier 2 actions resolve property names and types through the version’s snapshot and use Notion property ids for reads and writes, and option ids for the options a write sets, which must be ones the snapshot knows. A write checks the connection's current access, not the snapshot's.

**Stored name**:
What connections, sealed credentials, published manifests and wire operations keep for an integration, for good: `imap` for Email, whose public name is `email`. The manifest's `called` gives the public name, pages, the CLI and messages show it, and either is taken when typed. Every other integration has one name.
_Avoid_: kind (a declaration's), slug, alias (a patch's own name for a connection)

**Mailbox snapshot**:
An immutable description of one IMAP mailbox login: its host, port, security mode and username, the capabilities its server advertised once logged in, and its folders by path with their delimiter, the special-use flags the server sent and whether each is selectable, at most 5,000 and marked truncated past that. Never mail. The folders are hints for generation and context, not limits on calls. Refresh folders takes a new one.
_Avoid_: inbox snapshot, mail index

**Mailbox login**:
What one IMAP connection is: a host, port, security mode, username and password an admin typed, fixed for the connection's life except the password. The password is sealed together with where it may go, and goes only there: to an address the host resolved to and Patchy checked public, over TLS 1.2 or later verified against the typed host, never to a fallback or a referral.
_Avoid_: email account, inbox

**Fresh session**:
An IMAP session opened for one Test, connect, Replace password, Refresh folders or Resume alone, and logged out after it: it resolves and checks the host again, and is never taken from or returned to a pool. Test runs TLS, `CAPABILITY`, the login, `LIST` and `EXAMINE INBOX` on one, naming the requirement a mailbox missed.
_Avoid_: probe, connection test

**Login pause**:
An IMAP connection whose mail server refused its login, recorded on the connection's row with when, the server's code and whose login it was, so no host process logs in with it again: calls fail `auth_failed` without contacting the server, until an admin's Test, Replace password or Resume logs in. Only a `NO` to `LOGIN` or `AUTHENTICATE` coded `AUTHENTICATIONFAILED`, `AUTHORIZATIONFAILED`, `EXPIRED` or uncoded pauses; a `BAD`, a throttle, another code and a network failure don't, nor does a refusal that lands after a login with the same password has worked and been saved since the attempt began. The pages show it as Needs attention, never Paused, which is an admin's; `patchy list connections` marks it `paused: true`, with the way out.
_Avoid_: lockout, disabled (the mail host's words for what the pause prevents), disconnect, Paused (an admin's stop)

**Sending**:
What an admin enables on an IMAP connection so patches can send and reply from it: its own SMTP login, sealed apart from the mailbox login and given only to the server, port and username it was typed for, and the one address and name its mail comes from. Off, which every connection starts as unless its connect form ticked it, the connection only reads. A login the SMTP server refuses stops sending alone, until Test or Change sending works.
_Avoid_: SMTP connection, outbox, write access

**Send ledger (IMAP)**:
Patchy's record of each email a mailbox sends, one row per idempotency key, written once the SMTP login worked and before the server hears the email. It makes a key one email: a key answers what became of its email, one the server refused is free again, and one whose answer never came is **unconfirmed** and never sent again. It counts the day's emails too.
_Avoid_: queue, retry log

**Mail network**:
Where IMAP and SMTP sessions resolve hosts, which addresses they may dial, where a checked address is dialled and which certificate authorities are trusted. The launcher provides it: production's admits public addresses and the system's authorities only; the loopback one, which only the dev runner and tests provide, adds named mail servers on this machine with their own CA. No setting turns loopback on.
_Avoid_: proxy, egress

**Inbox**:
Pidgeon's word for an address that keeps mail; one Pidgeon connection is one inbox, by its id. An `events` inbox keeps no mail and can't be connected. Patchy's own word stays **address**.
_Avoid_: mailbox (IMAP's)

**Pidgeon key**:
The key an admin made in Pidgeon's dashboard and pasted to connect or Replace key, Read or Send, and the one Pidgeon secret Patchy keeps, encrypted with the inbox's id. It reaches the whole Pidgeon account, since Pidgeon makes none for one inbox; the **inbox boundary** keeps every call to the connection's inbox. Patchy can't revoke it: Replace key and Delete tell the admin to.
_Avoid_: address key, scoped key (Patchy no longer mints one)

**Inbox boundary**:
What keeps a Pidgeon connection's calls to its one inbox, since its key reaches every inbox of the account: nothing is returned or changed unless Patchy has shown it's the inbox's, and anything it can't show answers `not_found`, as an unknown id does. Lists and search name the inbox and refuse an answer carrying another's row; a thread or message by id must say it's the inbox's; a held message by id can't, so it isn't there; triage reads the thread first and checks a label against the inbox's own.
_Avoid_: scope, sandbox

**Test-mode connection**:
A Pidgeon connection whose key is a test key, `pgn_test_…`: the mail it sends stays in Pidgeon and reaches only the account's own inboxes. It shows "Test key, mail stays in Pidgeon" wherever it's listed, and needs attention while live patches use it: real mail needs a live key. Distinct from Test connection, the action that checks a connection's credentials still work.
_Avoid_: sandbox, demo connection

**Revision**:
The connection's server-assigned metadata revision identifying one schema snapshot. A published declaration keeps the revision it was generated against; refreshing discovery never rewrites it.
_Avoid_: snapshot revision, release, wire version, credential revision, schema revision (Primitives' term)

**Relation**:
A source table or view described in a Postgres schema snapshot. Its source name is preserved; the typed client exposes a projection of its supported columns, not a copy of every source feature.
_Avoid_: primitive table, collection

**Retarget**:
Replacing a connection's source endpoint while keeping the connection's identity and discovering its new shape. Existing declarations keep their identity and recorded snapshot. The connection page calls it Point elsewhere for Postgres and Change project for PostHog, beside Replace credentials or Replace key, which give it new ones for the same endpoint. A Pidgeon connection has none: another address is another connection. Nor has an Attio one: another workspace is another connection. Nor an IMAP one: another mailbox is another connection. Nor a GitHub one: another account is another connection, and Reconnect, which moves one to its account's new installation of the App, keeps its account.
_Avoid_: rename, new connection

**Credential revision**:
The changing generation of a connection's credentials and connected state. It invalidates old source sessions independently of the metadata revision.
_Avoid_: snapshot revision, key id

**Escape hatch**:
An explicit raw SQL query with a declared result shape instead of the relation-specific typed client. It remains a constrained read through the supplied role, not harmless execution of arbitrary SQL.
_Avoid_: unrestricted SQL, direct database access

**HogQL query**:
PostHog's one operation: a named, read-only query in PostHog's ClickHouse-flavoured SQL, with constant values for its placeholders and a declared result shape. Patchy builds the request, so patch code can only read. Its **name** labels the call in recent calls and in PostHog's own query log.
_Avoid_: event export, insight (PostHog's saved chart)

**Pidgeon operation**:
One of the calls Patchy writes for a Pidgeon inbox: reads (`threads.list`, `threads.get`, `messages.get`, `messages.search`, `labels.list`) travel as `pidgeon.read`; replies, sends and triage as `pidgeon.write`, which only a connection that may send makes. Patchy fills in the inbox and keeps the **inbox boundary**, so patch code never names a path, an inbox id or a key.
_Avoid_: email API, inbox call

**Attio operation**:
One of the reads Patchy writes for an Attio workspace, each its own runtime operation: `attio.listRecords`, `attio.getRecord`, `attio.getManyRecords`, `attio.listEntries`, `attio.getEntry` and `attio.listMembers`. Patchy builds every request from typed arguments and the snapshot the caller's client was generated from, and none writes.
_Avoid_: CRM API, Attio query (Attio's own word for one request)

**IMAP operation**:
One of the operations Patchy writes for an IMAP mailbox, each its own runtime operation: the reads `imap.listFolders`, `imap.folderStatus`, `imap.scanMessages`, `imap.listMessages`, `imap.searchMessages` and `imap.getMessages`, and `imap.stageAttachment`, which downloads one part of a message and stages it through [host staging](../primitives/GLOSSARY.md) for the action to adopt into its own file store. Patchy builds every command from typed arguments, opens folders with `EXAMINE` and fetches with `BODY.PEEK`, so none changes the mailbox or marks mail as read.
_Avoid_: IMAP command (the protocol's own word for what Patchy sends)

**GitHub operation**:
One of the twelve reads Patchy writes for a GitHub connection, each its own runtime operation: `github.listRepos`, `github.getRepo`, `github.listWorkflows`, `github.listRuns`, `github.getRun`, `github.listJobs`, `github.getJobLog`, `github.listChecks`, `github.listPulls`, `github.getPull`, `github.listPullFiles` and `github.listPullReviews`. Each names a repository of the connection's current set by its name, and Patchy builds every request, by the repository's numeric id; none writes. Every list answers whether it is complete.
_Avoid_: GitHub API call, endpoint (GitHub's own words for what Patchy sends)

**Job log**:
The end of one CI job's log, as `github.getJobLog` answers it: at most `github.log.bytes`, saying when its start was cut off. Patchy follows GitHub's redirect to its log store itself, only to the store's own hosts, and reads the end by its length and a closed range, never a whole body; the signed URL never leaves the host. Its text is untrusted, inert data, never logged.
_Avoid_: run log (a whole run's archive, which isn't read), logs

**Message ref**:
How a patch names one IMAP message: `{ connection, folder, uidValidity, uid }`, its UID within the folder under one UIDVALIDITY, on the connection that answered it. One from an earlier UIDVALIDITY fails `mailbox_reset`; a gone UID is `not_found`. Message-ID is threading metadata, never identity.
_Avoid_: message id

**Scan checkpoint**:
The durable mark an IMAP scan answers on every page: every message of the folder up to it is covered, under the folder's UIDVALIDITY. A patch stores it after the rows it covers and passes it as `after` to the next scan, which fixes a fresh bound. Its encoding stays readable across releases, since patches keep it.
_Avoid_: cursor (which continues one call only), sync token

**Mailbox gate**:
The IMAP reads one server process lets run at once against one mailbox, its normalized host and login, shared by `patchy dev`, published patches and every connection to that mailbox, inside one per mail server and one per process. A call that can't pass them before its deadline is refused busy, having sent nothing.
_Avoid_: rate limit (the mail server's own)

**Session pool**:
The logged-in IMAP sessions a server process keeps between reads, by company, connection and credential revision, closed after 30 seconds idle. A read owns the session it borrows until it settles, and one that ended on a deadline, an interruption, a bound or a broken connection is destroyed rather than returned. Test and the other admin steps never use it: they open a fresh session.
_Avoid_: connection pool (a connection is the admin's credentialed instance)

**Schema check**:
The read each Attio call makes of its object's or list's current attributes beside its query. It fails `shape_mismatch` naming any snapshot attribute that's gone, archived, renamed, retyped or changed between one value and many, and nothing is decoded until it passes. A name another attribute took since reads under it if its type and cardinality match.
_Avoid_: validation, schema refresh (an admin's Refresh takes a new snapshot)

**Draft key**:
The `idempotencyKey` a patch makes for one email when the person starts it and keeps until a send answers. Patchy sends each draft key's email at most once, by the **send ledger**; the draft key itself never leaves Patchy.
_Avoid_: request id, nonce

**Send ledger**:
Patchy's record of each email a Pidgeon connection writes, one row per hash of the connection, the patch and the **draft key**: the Pidgeon draft that is the email, how far it got (`writing`, `drafted`, `sending`, `sent`, `held` or `refused`), and the claim of the worker sending it. A draft's one send is issued only after `sending` is recorded, and a draft found `sending` or `held` is looked at, never sent; when Pidgeon hasn't said whether it left, the answer is `unconfirmed`. Pidgeon doesn't dedupe, so this is what makes a draft key one email.
_Avoid_: outbox, queue

**Held send**:
A send Pidgeon answers `held`: the account is flagged, and the email waits for a member of the account to approve it in Pidgeon; no key can. Asking again with the same draft key looks again. Distinct from **held mail**, a message that arrived and that Pidgeon Firewall holds for a person, unreadable by id and unanswerable until someone releases it.
_Avoid_: queued send, scheduled send

**Send budget**:
The emails one Pidgeon connection writes per UTC day, each counted durably once, when the **send ledger** records its draft key, before Pidgeon sees it. Past it, a new email is refused `source_rate_limited` with `limit: "budget"` and nothing is sent; replays and asking again count nothing.
_Avoid_: quota, sending allowance (Pidgeon's own)

**Project slots**:
The queries one server process lets run at once against one PostHog region and project, shared by every connection to it. A call that can't get one before its deadline is refused busy, having sent nothing.
_Avoid_: pool (a Postgres word for reusable sessions), rate limit (PostHog's own)

**Address slots**:
The calls one server process lets run at once against one Pidgeon inbox, shared by `patchy dev` and published patches. A call that can't get one before its deadline is refused busy, having sent nothing; one that waited checks its caller and connection again and loads the key as it stands.
_Avoid_: pool, rate limit (Pidgeon's own)

**Typed client**:
The integration-specific surface patch code is handed for a declared connection, rather than raw HTTP or a credential. The Postgres client exposes relation reads and the escape hatch; the PostHog client exposes one HogQL query; the Pidgeon client exposes its address's operations, without the writes when its key only reads; the Attio client exposes each object's and list's reads, typed from the snapshot, and the members.
_Avoid_: proxy (how it is carried out, not what the code sees), driver, raw API

**Call log**:
See **Runtime log** in [Runtime](../runtime/GLOSSARY.md); connection calls and admin discovery belong to that record, not a separate log.
_Avoid_: audit trail, analytics event (a business moment, not a call)

**Dev binding**:
How `patchy dev` runs an integration's operations, chosen per integration ([ADR-0013](../../docs/adr/ADR-0013-dev-bindings-per-integration.md)). By default it is local, over fixtures or a fake, with no production credentials or business rows. An integration whose fixtures wouldn't resemble production reads the real connection instead, through a dev read, and simulates its writes; PostHog, Pidgeon, Notion, Attio, IMAP and GitHub do, Postgres keeps fixtures. A model role's is the real role, through a dev model call. Writes never run live in dev.
_Avoid_: Mock integration, production proxy

**Dev model call**:
A model call `patchy dev` makes through the instance's dev door, for real, on the role's provider with the company's key, as the machine token's person, who stands where a published call's patch owner does in both checks; the final check reads the token with the role and key in one snapshot. It has an action's deadline from when it arrived, which the client's expiry can only shorten, and a client that goes ends it. Limited per person per minute before its body is read, then, once its first check passes with enough time left to be sent, counted against `models.dev.calls.daily` per company, person and UTC day by the database's clock, before the provider hears it; recorded as a `dev` model attempt and a machine call.
_Avoid_: dev read (a model call isn't one), test call (an admin's)

**Dev read**:
One live dev binding call: the instance runs a read the integration opts into on a connected connection of the machine token's company, as that token's person, and logs it as a machine call with no patch. Both local viewers read as the token's person. An Attio dev read carries the revision the repo was generated from, and the instance decodes by that snapshot of that connection. An IMAP dev read borrows from the same session pool and mailbox gate as published patches. A GitHub dev read reaches the connection's current set, with no revision, through the installation's slots and token cache that published patches use.
_Avoid_: Dev proxy, impersonated read

**Simulated write**:
A Pidgeon send, reply or triage, or a Notion create, update, trash or restore, in `patchy dev`, which never reaches the instance or the provider. Dev checks its alias, viewer, arguments and the connection snapshot's access as of dev start, answers it with new ids starting `dev_`, and prints it in dev's output; nothing changes, so the next dev read doesn't show it. It keeps no **send ledger**.
_Avoid_: dry run, fake send, test send (a test-mode key's send, which does land in Pidgeon)

**Fixture**:
Builder-authored synthetic data for a declaration's local shape, with invented rows for connections and shared tables, or files for shared stores. Fixtures establish local behavior, not production data, authority or volume guarantees; view fixtures contain explicit rows rather than recomputed source data.
_Avoid_: Sample of production, mock response

**Connection audience**:
Who may build patches with a connection: everyone in the company, or the people on any of its selected teams by their recorded memberships, whether or not they are active. Only an admin sets it; every existing connection is the company's. A patch's current owner must be in it at publish and on every call through the patch; anyone who can open the patch uses the connection through its handlers. Discovery, connection pages and SDK generation list only the connections a person can build with. Blocking guests is separate.
_Avoid_: connection permission, connection access list

**Repository snapshot**:
An immutable description of a GitHub connection's account and repositories by id: each one's name, default branch, and whether it's private, archived, disabled or left. Never code, a run or a pull request. Refresh, Add, Remove and a repository found left each take a new one.
_Avoid_: repository list, inventory

**GitHub App**:
The one public GitHub App each environment reaches GitHub through, "Patchy Cloud" in production: read on repositories only, webhooks off, its credentials five host settings. Its private key needs no stored ciphertext to be useful, which makes it the one GitHub secret that matters ([ADR-0015](../../docs/adr/ADR-0015-github-app-key-and-repository-rule.md)).
_Avoid_: OAuth app, integration (the capability, not the App), bot

**Installation**:
The GitHub App on one GitHub account, a person's or an organization's, with the repositories its owner chose; reinstalling makes a new one. Its platform row keeps the cooldown and when a mint last found it suspended, and outlives every claim on it.
_Avoid_: account (what it's on), app

**Repository set**:
What one GitHub connection reads: repositories by numeric id on one installation, each added because GitHub showed the person adding it as its admin at that moment. A call names a repository by its name in the current set, never a snapshot's, and is refused before GitHub is asked when it isn't there.
_Avoid_: selected repositories (the installation's own choice), scope

**Left**:
A repository Patchy found missing from its installation when a mint answered 422: kept in the repository set but refused until a Refresh finds it back. Leaving isn't final; removing it from the connection is.
_Avoid_: removed (what an admin does), deleted

**Claim**:
Which Patchy company holds an organization's installation: the first to connect a repository from it, until its last connection on it is Disconnected; Pause keeps it. Another company is refused, and told that uninstalling and reinstalling the App on GitHub starts fresh. A personal account's installation, connected by its own user, matched by GitHub's numeric id on Connect, Add and Reconnect, is exempt.
_Avoid_: ownership, lock

**GitHub sign-in**:
A Patchy admin's authorization of the App on GitHub while choosing repositories: a flow record holding a hashed one-use nonce, a PKCE verifier and, once GitHub answers, who they are there and their token, sealed. It lasts ten minutes and goes when the connection saves, and the token it holds then is revoked at GitHub. Only the return of its newest request seals a token on it; a token no record takes is revoked at once. Identity comes only from a sign-in Patchy started; installing the App and its setup URL prove nothing.
_Avoid_: OAuth flow, login (Patchy's own)

**Suspended on GitHub**:
An installation whose account suspended the App, as the last mint found it: calls are refused saying so, the connection is never paused, and it works again by itself once unsuspended there. Shown in place of Connected, with when Patchy last checked.
_Avoid_: paused (an admin's), disabled

**Cooldown**:
An installation refused GitHub calls on every host until a time a limit answer set: GitHub's own, or a minute. Written in its own statement, only ever later; a limit on a person's own token while they connect refuses them and cools nothing.
_Avoid_: rate limit (GitHub's), backoff
