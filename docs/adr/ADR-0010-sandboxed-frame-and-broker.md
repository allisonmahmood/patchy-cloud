# ADR-0010: A sandboxed frame and a document-bound broker

Tier 1 patches run untrusted browser code on the same host as their human-readable addresses. They run in an opaque-origin frame, not in Patchy's authenticated document. A trusted shell binds one patch and version and brokers named operations as the reader; patch code never receives a session or integration credential. This keeps one address and one login door without granting uploaded script the host's authority.

Running uploaded script directly in the shell would grant same-origin session and
platform access. A separate subdomain would add host routing and login coordination
without removing the need for a trusted broker. The opaque-origin sandbox supplies
the isolation while keeping one host and the existing address/login model.

The decision implements [SDK spec §10](https://github.com/allisonmahmood/patchy-cloud/issues/193) and [issue #205](https://github.com/allisonmahmood/patchy-cloud/issues/205), following the [frame prototype](https://github.com/allisonmahmood/patchy-cloud/pull/185). Every page uses `/~content/<patchId>/<versionId>?n=<nonce>` and `sandbox="allow-scripts allow-modals"`. Tier 0's escaped `srcdoc` and empty sandbox went when its pages became tier 1 (#986). Historical pages use their selected version's tier. Content has the same door and sharing-based cache policy as its address.

## Containment and authority

The content response's CSP is `sandbox allow-scripts allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; media-src blob: data:; connect-src 'none'; frame-ancestors 'self'`. Permissions-Policy denies camera, microphone and geolocation. The shell's `frame-src 'self'` contains script-initiated navigation and redirect egress; the iframe and HTTP sandbox must both grant a capability. Runtime file retrieval remains an attachment with a script-free sandbox CSP, never an executable uploaded document on the host.

`/~content` responses allow only same-origin ancestors so the shell can frame them. Shells and first-party pages use `frame-ancestors 'none'`: they cannot themselves be embedded, even by a same-origin page.

The shell installs its load handler before navigating the frame. It transfers one MessageChannel to that document, with the URL nonce echoed in `ready { wire, nonce }`. A second load closes the port. Replies use the port, never the frame's WindowProxy, so a replacement document inherits neither pending replies nor authority. The one exception is the switcher relay's, below, and it carries no authority. Bootstrap has no deadline: a document that never sends `ready` is a page without the SDK, so it renders with no notice and its broker serves nothing. The broker never replays a lost operation. The tier 2 client retries a lost query reply once and offers explicit same-key `retry()` on a mutation's `unknown_outcome`; it never replays actions or tier 1 writes.

The envelope is `{ v, id, op, args, bytes? }`; replies are `{ v, id, kind: "result" | "error", value | error, bytes? }`. The bundle declares the wire, not a separate transport version. Own-property dispatch and the API operation schemas validate requests before forwarding; the server independently admits them. The broker binds ids and principal, sends the two `X-Patchy-*` headers and same-origin credentials, and carries files over bytes routes with ArrayBuffer transfers. Per-operation limits, 32 outstanding requests and 64 MiB held bytes bound a frame's work.
Owned upload buffers transfer through the shipped `patchy/client` transport and
detach; subviews copy only their selected bytes. Request byte defaults and
operation classification are shared API definitions, also used by Runtime.

Company and local shells pin the admitted viewer when rendered. Their stream authenticates every open and subscription update against it, and Runtime checks every other server-bound operation's pinned principal before running it, so neither waits for `me`. Identity stays lazy: the shell fetches `me` when the patch asks, and before a route change, which alters history without calling Runtime. After an `access_denied` it still sends a fresh `me`, to tell a refused source from lost access to the document. Public `me` is null, and public tier 1 documents reach no data: tables and files answer `not_available_on_public`. A changed or expired session on a company document asks for sign-in followed by a whole-page reload. Access loss is a first-party notice without a reload offer; validation errors belong to patch code. Already-admitted work retains its original attribution; a missing reply remains an unknown outcome. Leaving the page closes the broker; a page restored from the back/forward cache reloads whole rather than reopening it.
Cacheable public HTML never contains a viewer identity, and a public shell carries no session scripts and binds no principal. A public patch's own signed-in members get that same public shell with their switcher and the session's scripts on top, never stored. It still binds no principal and opens no stream, so their document is the one every reader gets, and a session that ends or a sharing change can't stop it. Refusals leave the public page and its route bridge usable. Its patch never gets a viewer. Runtime answers a public version's `me` with null, so a public shell whose first `me` names someone holds a version that is no longer public, such as a copy a browser kept after the patch went back to the company; it loads the address again rather than run as no one.
`access_denied`, `session_expired`, `principal_changed` and `revoked` stop the
document. `not_available_on_public` remains a patch-visible refusal, and public
patches retain their browser-owned route bridge.

## The switcher relay

Patchy inserts one script ahead of patch code. Serving puts the switcher relay first in the `<head>` of every document it serves at a content URL, ahead of any comment or tag the end of the document cuts short, after the digest check, so every version ever published carries it, single-file pages included; the stored bytes and their digest are unchanged, and `patchy dev` serves the same. Its capture listener on `window`, registered before any of the patch's, claims Mod+Shift+K: the patch's own listeners and the browser never get it. In a frame it also sends the shell each followed link that leaves the page ([Links out of the frame](#links-out-of-the-frame)). The content policy's `'unsafe-inline'` already runs it there. Patchy's own pages, shells and notices carry the same script at the top of their `<head>`, admitted by its `'sha256-…'` source in each of their policies, so they claim the key from their first byte. Deliberate sabotage, such as `document.open()`, can still remove it; that is not hardened against, and frames a patch makes itself are out of reach. A document Patchy didn't serve has no relay: the browser's error page after a failed request, or a page the patch navigates its own frame to. The key isn't claimed there ([#1303](https://github.com/allisonmahmood/patchy-cloud/issues/1303)).

The shell accepts two window messages besides the port's bootstrap, only from `frame.contentWindow` with origin `"null"`, and neither carries authority: `{ patchy: "link", v: 1, url }`, described under [Links out of the frame](#links-out-of-the-frame), and `{ patchy: "switcher", v: 1, kind }`. `hello`, posted as the relay starts, lets the frame take keyboard focus at every scope, as `load` does for a document without it. Until then the frame is hidden, so neither a click nor Tab can focus its empty first document, and the shell's own relay holds the key. That relay, not the broker, shows the frame, on its validated `hello` or the load of its content, so it ships in the same response as the markup it releases and a broker from another release can't strand it. A frame whose content never arrives stays hidden; there is nothing in it to reach. `open`, posted on a press, opens Patchy's switcher on a shell that loads one, which its frame says with `data-switcher`: every company shell, and a public one for a member of the patch's company. Any other public shell ignores it. Its menu takes the keyboard as it opens and closes as soon as focus leaves it, whether the patch, another window or the browser took it, so it never shows while typing goes elsewhere. It only ever opens: a page's switcher installs itself as `window.patchySwitcher = { open, toggle }`, the shell calls `open` for a frame and only the chord pressed in the shell's own document toggles, so a patch can't close the menu under the person. A patch that posts either message itself gains nothing it couldn't take by being clicked, or opens Patchy's own menu, which it can't read or drive. Two messages go the other way, to the frame's WindowProxy. A shell's switcher answers each validated `hello` from its frame with `available`, so readiness never depends on the broker's release; the switcher runs before the broker gives the frame its address, so it hears every one. Only after `available` does the relay hold every keydown, keypress and keyup that follows an activating press, so the patch never hears a key meant for the menu. The hold ends when the browser blurs the frame and it has really lost focus to the menu, on `closed`, or after a second; a blur the page dispatches itself ends nothing. A key pressed before the menu has the keyboard is dropped, never replayed. Without `available`, as on a public shell without a switcher, in `patchy dev` or with an older shell, nothing is held, and typing goes on as before. When the switcher closes, the shell posts `closed`, and the relay puts focus and the selection back where the press found them, once the frame has focus again. The relay accepts these two only from its real parent: a trusted message whose source is the shell, never one the page dispatches itself. Every side ignores a version or kind it doesn't know and waits for no reply, so any mix of releases degrades to the key doing nothing.

## Browser-owned behavior and compatibility

The route bridge keeps history in the shell, refuses Patchy-reserved segments, and notifies the document on back/forward. The shipped client exposes route get/set/subscribe and file download. File images use frame-local blob URLs with their stored media types; shell-owned downloads always use `application/octet-stream` so uploaded active content never becomes a same-origin document. Popups, direct fetches, client storage, workers and device access are not patch capabilities. Printing remains available through `allow-modals`.

## Links out of the frame

A patch's frame can't open a window, and `frame-src 'self'` turns a link to another site into a blank frame. Both stay: an address is an egress channel, since a patch can write anything its viewer can read into one. Granting the sandbox `allow-popups allow-popups-to-escape-sandbox` was rejected. It would let patch script open any address on any click, with a live handle to the window it opened, and without it the opened site would itself be sandboxed and broken.

Instead the shell opens the tab, after asking. The relay listens for clicks at the window, on the way back up, after the page's own listeners on the link, above it and on the document: a plain click the page didn't cancel, on an `<a href>` or `<area>` whose http(s) address is on another origin than the one that served the document, is cancelled and its address posted to the shell as `{ patchy: "link", v: 1, url }`. The relay registers first, so a listener the page puts on the window itself hears the click after it, and cancelling there doesn't stop Patchy asking. That limit is accepted: a browser offers no moment after every listener and before it follows the link, and both ways around it were tried and dropped, moving the relay's listener to the end of the window's on each click, and cancelling first and posting once the click is over. Each still missed a case and made the relay harder to reason about. Clicks with a modifier or another button stay the browser's, as do `download` links and links within Patchy's origin. The client's `openLink(url)` posts the same message for a button. Because the relay does this, links work in single HTML files and in versions published before it existed, with no SDK. The frame hears nothing back.

The shell takes only an http(s) address on another origin, with no login in it, at most 8,192 characters, and only while the person has just pressed something (`navigator.userActivation`), so a page can't raise the dialog by itself. It shows one link dialog at a time, the S-B treatment: a `shell-scrim` modal naming the patch and showing the address, with Open, Always for the site, and Cancel. Open is a real link to that address. Open and Always ignore presses in the dialog's first 400 ms and focus starts on Cancel, so a click or key already under way opens nothing. The starting cover and the switcher drop a request. Every tab opens with `noopener` and `noreferrer`.

Always stores the site's origin in the shell's `localStorage`, per viewer and patch (per patch alone on a public page). A link to a remembered origin opens at once, at most one every half second, under a bottom-centre `status-chip`, "Opened <site>", whose Ask each time removes the origin. The chip leaves after six seconds of the page showing. This is the one way a patch sends its viewer's data out without a dialog, to a site that viewer chose for that patch; an account-level list, visible to admins, was left until someone needs it.

The scripted frame delegates `clipboard-write *` because its origin is opaque,
without delegating clipboard read. Copying is user-triggered and has a visible
failure path. Chromium can still deny the async clipboard API for that origin;
a user-triggered copy event is the compatibility path. Both engines are checked
by copying and pasting the actual text, not just observing a resolved promise.

An old shell with a supported bundle gets one cache-bypassing refresh. A repeated mismatch stops visibly rather than looping. A stored version whose wire has retired gets the first-party needs-rebuild door; a tooling release change alone never retires a deployed bundle.

`@patchy/serving/shell` exports rendering, the prebuilt broker script, the relay's insertion and CSP constants without Auth or platform infrastructure, so the local runtime can serve the same boundary. Session markup is injected by the host. The broker is bundled from the shared API schemas at build time, not compiled per request.

## Company document streams

Each company shell on tiers 1 and 2 opens one fetch-streamed SSE connection. A tier 2
shell opens it at bootstrap, independently of patch code, because the stream carries the
cold start. A tier 1 shell opens it on its frame's valid `ready`, so a page that never
loads the SDK has no stream. Public shells do not.
The shell pins its admitted viewer, patch, loaded version and document nonce.
`GET /api/runtime/stream` rechecks the cookie session and version eligibility on
every open. `hello` supplies a new generation and the server clock; replacement
requires the previous generation while its stream is still connected. A lost
`hello`, including on a replacement connection, leaves conflicts retriable until
the abandoned connection closes; the generation fence is never bypassed. Frames
cross the existing bound port as `{ v, kind: "event", event: "stream", data }`.
The core transport maintains the clock estimate without handing patch code a credential.

The stream and its subscription POSTs must reach the same replica. The load
balancer owns that with its own cookie; the server sets no routing cookie.
Multi-replica ingress must keep a browser on one replica across every path, not
route its requests independently. For ALB the target group attributes are
`stickiness.enabled=true`, `stickiness.type=lb_cookie` and
`stickiness.lb_cookie.duration_seconds=86400`, with cross-zone balancing enabled.
The ALB sets its `AWSALB` cookie, scoped to `/`, on the page's own response,
before the shell opens its stream. Once a browser holds that cookie and its
target is healthy, every request from it reaches that replica. Until then, as
when two tabs open at once without one, or during a drain, a stream can briefly
sit on another replica than the cookie names. On drain or target loss the ALB
picks a healthy replica and updates the cookie. Either way the next POST's
stale-generation refusal forces reconnect and re-admission where the cookie
points, and no subscription state or presence row is replicated. See
[ALB duration-based stickiness](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html#duration-based-stickiness).

Application-cookie stickiness on a server-issued cookie scoped to `/api/runtime`
came first and failed in production ([#749](https://github.com/allisonmahmood/patchy-cloud/issues/749)).
The ALB only sticks a request that carries both that cookie and its own
`AWSALBAPP-*` cookie, which does not copy the server cookie's path. Requests
outside `/api/runtime`, such as the frame's content, carried only the ALB cookie;
the ALB balanced them freely and its responses cleared that cookie, so the
subscription POSTs that followed alternated replicas.

A document is connected only while its stream is open. The host derives company,
patch and viewer counts in memory, without a presence row or heartbeat.
The registry limits a viewer to eight connected documents per patch. A further
document stops with a first-party notice rather than running without its stream;
the viewer can reopen it after closing another copy. The stream buffer defaults
to 16 MiB. Overflow discards pending frames and closes with
`closed { reason: "slow_consumer" }`; the shell reconnects. Each close emits one
stream wide event with delivered bytes, peak subscriptions and its close reason.

Every resource write and publish, rollback, sharing or lifecycle change commits
a revision in the same transaction. After commit, deduplicated resource keys wake
local subscribers and travel through Postgres NOTIFY to one listener per host.
A host's own publish carries its wake service's origin, and that host's listener
skips its own echo, so the write wakes every host once. Notifications without an
origin, from the directory trigger or an older host, reach every host, the
writer's included. Hints contain no rows or bytes and are not durable. Scoped
workers coalesce wakes, reread durable revisions and authority, and reconcile
every 30 seconds by default.
They also reconcile after a listener reconnect or a document reconnect.
Publishing does not wait for subscriber reads. Initial snapshots and lifecycle dispatch
share a gate per patch, not per host: a delayed callback cannot overwrite a newer
version or stop a restored document, and unrelated patches proceed independently.
Retire and delete stop affected documents. Re-admission checks the existing patch
states and retained versions. No elapsed time discards a loaded version.

The `revoked` frame remains reserved. Who can revoke a version, where it is seen
and how it is undone are undecided in [#425](https://github.com/allisonmahmood/patchy-cloud/issues/425).
There is no revocation column or operation in this implementation.

The stream captures the verified token's expiry and closes for re-admission when
that deadline arrives. The expiry timer does no database or authentication I/O.
Re-admission checks the cookie and current company membership. At stream open,
a refreshable stale token asks the browser's existing session script to refresh;
only definitive session loss returns `session_expired`. Account changes and lost
company access remain stopping conditions. A company document keeps its stream
if its patch becomes public; public data-operation refusals remain errors for
patch code, not access-loss notices.
The shell forces at most three token refreshes per reconnect streak. A new
`hello`, returning from suspension or coming online resets that budget.
A successful refresh reconnects at once unless a tier 2 bind retry is still pending;
it is not a failure and adds no backoff.
Refresh/network failures keep the document and its backoff; no operation is replayed.

EOF, a network cut and deployment drain use the same capped, jittered-backoff reconnect.
The backoff doubles from half a second with each failure in a row, up to 30 seconds.
It starts over only when a stream reconciles, with its latest sequence admitted and
every subscription answered, so a stream whose subscription POSTs keep failing, such
as a persistent misroute or rate limit, backs off to the cap.
A subscription POST refused as `invalid_request` (409) while it still names the
current generation and latest sequence tears the stream down, most likely sent to a
host that does not hold it. The first such loss reconnects at once; a further one waits
for the backoff until a stream reconciles again. A new `hello` alone neither resets
the backoff nor restores the allowance.
`pagehide` closes early; a hidden document suspends after 30 seconds and reopens
on return. Shutdown signals fence new runtime operations and streams before the
HTTP listener closes. Already-admitted work is not replayed.

The selected [S-C treatment](https://github.com/allisonmahmood/patchy-cloud/issues/385#issuecomment-5862481797)
is the served frame's named visual exception: a bottom-centre page-state pill,
widening for actions, built from core's shell component subset. Reconnecting
appears after two seconds and clears only when the current desired subscriptions
have reached their reconciliation fences, not on `hello`. A new-version
offer has **Not now**, retained across reconnect until the next publish, and
**Hide**, which collapses without dismissing. A tier 2 served version over a
lower-tier document shows **Reload to keep saving**, without dismissal. A rollback
to the loaded version clears the offer. Notices do not steal focus; Hide and
dismissal return focus to the frame. Reload warns that unsaved edits may be lost
and opens the currently served address, even from a numbered-version document,
preserving the client route, query and fragment.

The runtime loads the patch tier beside the document's eligible version at
admission. At every tier, a browser's direct shared-resource, member-directory
and connection operations are `server_required`: they are tier 2 handlers' to
make, including for retained and restored tier 1 versions that declared them.
While the served tier is 2, lower-tier documents get `me` only; every other
direct operation is `server_required`. Rolling back to tier 1
reopens those documents' direct operations. A tier 2 document never gains
name-based tables, files, shared resources, connections or members, even after
rollback. Its generated client is server-only, with `me`, the route bridge,
authorised file handles, staged uploads and generated-file download.
`patchy.download` transfers generated bytes to the same trusted shell download
card as stored files, without a server request.

Tier 2 is company-only. Publish to a public patch requires explicit
`--share company`; public scope changes through the CLI or portal inspect the
served version and refuse `tier2_not_public`. Rolling a public patch back to a
tier 2 version is refused too; change its scope to company first.

Tier 1 owned-table `list` and `get` subscriptions return whole snapshots
with decimal-string revision vectors. A missing `get` still depends on its table.
The shell sends ordered subscribe/unsubscribe changes or replaces the complete
desired set on reconnect. Generation and sequence fences discard obsolete work;
a persistent sequence gap requests a resync. Equal vectors receive up-to-date
without a read, and unchanged results advance their vectors without sending data.
Every update is still a re-run as the viewer, and only its telling is shorter: a shell
that asks for changes gets the list items its last result lacks and positions for the
rest, taken against the last result sent on this stream, and rebuilds the whole snapshot
for the frame. The host keeps digests of that result's items, never the result. An
answer goes whole when the stream has none before it, when the shell sends no vector or
names another revision, when the result passes 1 MiB, and when the items already held
make up less than half of it. A shell that can't place a change asks for the whole
result again, once for everything it missed. Older shells don't ask for changes, so
they get whole snapshots.
A replace that names a running subscription unchanged keeps its read. The result
answers the replace only if its revisions still match a fence taken after the
replace; otherwise the subscription runs again, so a replace recovering a write
whose wake was lost is never answered with older data.
Refused reads retain observed source dependencies so restore and reshare can recover.

Each document allows 64 subscriptions, each patch 256 and each company 1024;
each snapshot is bounded to 8 MiB. Reruns are limited to two
per company and two per patch, so one patch can use the company's whole re-run
allowance. The two bounds are set separately; overriding one does not move the
other. They count runs, not connections: a run reading shared resources briefly
takes a second company connection for its access check, and none are reserved
for writes. Overflow and stale-generation work never leave
unbounded listeners or queues.

Tier 2 streams now emit `starting` while the fleet binds the company, `ready` on
success and `start_failed` with busy and retryAfter after the bounded wait.
That holds for an active document. A document whose viewer has done nothing for
`execution.document.idle` lets go of its company task and stays ready: its
reconnect or resume sends `ready` at once without binding, and its next call or
live update binds the company on demand, under that call's own admission. Its
first stream, a change to its desired set and a call from its viewer make it
active again, binding in the background without another `starting`. A startup
that the window outlasts still ends in `ready`.
The broker holds calls within its normal bounds, including across stream loss,
and refuses held calls on failure without replay. The selected T-1 cover appears
after two seconds on first open and resume, holds focus with an accessible name,
and replaces the reconnecting pill while starting. It offers Try again after failure
and backs off automatic binding retries while open. Core owns its shared styles.

## Authorised file handles

Tier 2 metadata callbacks mint deterministic, viewer-bound handles; handlers
choose which ones to return. The shell redeems `files.redeem { handle }` through
the signed-in byte route, never through a public or bearer-authenticated URL.
The MAC precedes the current object-pointer check, which precedes live source
access. Replacement or deletion is `not_found` even when source access also
changed; otherwise lost access is `access_denied`. Redemptions are unlogged
reads. Neither the SDK nor the broker may reuse bytes without reauthorization.

`patchy.files.url(handle)` creates a blob URL inside the frame.
`useFileUrl(handle)` owns its URL through unmount and clears stale images on
failure. Downloads use the selected D-1 bottom-right shell card, titled
"<patch> has a file to download", with filename and size. The title identifies
the offering patch, not who created a stored or shared file. Only its trusted
Download click starts the download; a frame's claim
of user activation is insufficient. Not now discards it, three offers remain
visible and older ones fold under a count. Pending files are shell-local and
are lost on close or reload. Core owns the shared styles.

## Staged uploads

Staging is the third data-access shell exception beside identity and authorised
file handles; the browser-owned route bridge is unchanged. A tier 2 page uses
`files.stage { contentType }` with a transferred ArrayBuffer. The shell sends
raw bytes to `PUT /api/runtime/staged-files/:patchId/:versionId` under its exact
Origin, wire and pinned principal. It receives an Upload with an opaque token,
measured size and claimed content type. No staged bytes enter the isolate.

`files.discard { upload }` uses the same binding through the JSON runtime route.
Both operations are unlogged and remain unavailable to lower-tier documents.
Private action-only `files.inspectUpload` resolves every `t.upload()` argument
before application code sees it, replacing client-supplied metadata with stored
values. It is unavailable through the public runtime and broker.

An action's `files.put { store, name, upload }` callback consumes the stage and
updates the pointer atomically, logged as the existing file write. The token,
not its object id or metadata, supplies adoption authority. Stage/discard remain
unavailable to guests; the public JSON route never accepts adoption. The inventory
locks, one-hour expiry and bounds are recorded in ADR-0009 and the limits registry.

## Tier-scoped promise

A public shell runs only Patchy's own shell script, never analytics. At tier 1: **a patch acts as you, only through Patchy, and never holds your login. What you do inside it can be saved in its own tables, which your colleagues can read, and every write is logged for your company's admins. It reaches nothing outside its own patch, and a link in it opens another site only when you agree.** This scopes, rather than removes, ADR-0006's session and no-script guarantees.

The tier 2 promise: **A tier 2 patch's server code runs on Patchy's machines,
never on yours. It holds no login and no credential and has no path to the
internet: everything it does goes through Patchy, as you, while you have the
patch open. It reaches outside systems only through your company's integrations,
and every write is logged for your company's admins.** ADR-0012 defines the
credential-free execution boundary and its resource-principal rules. Dev and
test instances admit published tier 2 versions on the local executor.
Production admits tier 2 only with the ECS provider, which it runs on.
