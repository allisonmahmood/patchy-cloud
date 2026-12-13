# Analytics

The business moments and runtime work the instance reports about itself, and what a self-hosted instance tells Patchy. [Patches](../patches/GLOSSARY.md), [Auth](../auth/GLOSSARY.md), [Companies](../companies/GLOSSARY.md), [Portal](../portal/GLOSSARY.md), [Integrations](../integrations/GLOSSARY.md) and, for a colleague's first open alone, [Serving](../serving/GLOSSARY.md) decide which business moments matter; Analytics owns their reporting vocabulary and wide events.

## Language

**Analytics event**:
A server-side business moment, such as a patch published or a machine token minted. The catalogue in `src/Analytics.ts` names each event and the properties it carries. Every event names the company it happened in, and a patch event names the patch's owner at that moment. It carries ids, sizes, counts and states, and the identifiers a patch's manifest declares, never a person's or company's name, an email address, page content, a filename, source address, URL or free text; reporting is optional and its failure never fails the caller's request.
_Avoid_: telemetry (a self-hosted instance's switch), tracking, pageview, metric (an analytics event names what happened in the domain, not what the process measured)

**Activation**:
A person's patch, other than their welcome page, that another member of their company opened within 7 days of the person joining. PostHog reads it over `user.joined` and `patch.first_opened`, matching the joined user to the opened patch's `ownerUserId`. Serving a page is otherwise never an analytics event; `patch.first_opened` is the one exception, sent once per member and patch after their first open is recorded. Public patches record no member's opens, so one never counts.
_Avoid_: engagement, adoption, first open (the event activation is counted in, not the measure)

**Principal of an event**:
Who an event belongs to: the user who acted, or the instance itself when no user is attributable. A wide event's viewer is its principal when known; the company is attribution, not a principal, and reporting creates no person profile.
_Avoid_: machine (the credential is provenance, not the actor), distinct id (PostHog's word for the same slot)

**Integration event**:
The `integration` wide event emitted once per connection call, refusals included, by the side that settles it: its integration, operation, read or write access, published or dev door, wait for a place, outcome and `applied`. The callback gateway emits published calls with the reply the patch receives, and a write the callback listener refuses before its capability resolves with no company; the instance dev door emits live dev reads, and names an operation no wire table registers `unknown`. Two calls go uncounted: a read the callback listener refuses before it knows the operation, and a call cancelled before its own fiber starts. Names, subjects, SQL and payloads stay out of this event.
_Avoid_: call log (Runtime's persisted Recent calls), provider telemetry

**Wide event**:
One structured record of a single hop of work, emitted once at its end. It sits beside the analytics event, shares its reporting client, and carries attribution, outcome, timing and peak limit usage without sampling; it is not the billing record.
_Avoid_: log line, metric, trace (the linkage, not the record)

**Request event**:
The wide event for one server request. Runtime requests record their own, as [Runtime](../runtime/GLOSSARY.md) defines; every other request names its matched route template, never the URL, with the method and the status the client received. A `patchy` CLI request adds the CLI's release, command and coding agent from its `Patchy-Cli` header, each only when it parses. The outcome follows that status: a 4xx is refused with its body's code, a 5xx is a failure. Health probes emit none.
_Avoid_: access log (it records URLs), request log

**MCP request event**:
The request event for one request to Patchy MCP's door, refusals included and unsampled. It names the person and company, the agent connection with its client name and document site, the `clientInfo` name and version a request sent, the revision's era and version, the JSON-RPC method, the door's tool when it is one the door offers, and the `Origin` cut to 256 characters; a refusal adds its code and any limit id. Arguments, results, tokens, change keys and the instructions are never on it.
_Avoid_: MCP log, call log (Runtime's)

**Subscription request event**:
The request event for one subscription POST. It names the desired-set change (`subscriptionRequest`) and its `sequence`, the `documentId` and the generation it named (`streamId`), whether this host holds that document (`documentConnected`) and, when it does, the document's generation and sequence here (`currentStreamId`, `currentSequence`). A 409 names its `refusal`: `stream_replaced` or `stale_sequence`. `balancerCookie` says whether the request carried the load balancer's stickiness cookie, `AWSALB`; its value is never recorded. The `replica` every event carries names the receiving host; with `documentConnected = false` it names where a request landed without its document's stream.
_Avoid_: control log

**Re-run event**:
The wide event for one subscription run. Its duration covers the work after the admission and revision checks, the read and its delivery; `slotOccupancyMs` covers the whole time the run held its re-run slot, checks included. It names its `documentId`, its stream generation (`streamId`), the admitted `taskId` with the process generation, its trigger, its disposition and its waits. A slot that ends at the revision check without a read, almost always an up-to-date answer, emits none while its document is open: the stream event counts those checks (`checks`) and the slot time they occupied (`checkMs`). One still holding its slot when the document closes reports itself as a `discarded` re-run event with its `slotOccupancyMs`.
_Avoid_: query event, job

**Slot wait**:
`slotWaitMs`: how long a dirty subscription waited for a re-run slot, from its oldest pending dirty transition to taking the slot, less the time before its document's execution was ready (`readyWaitMs`) and the time a retry backoff held it back (`backoffMs`). A recoverable failure is a dirty transition, and a wake for a dependency the run only discovers counts from when the wake arrived. It includes time behind capped runs and behind the subscription's own previous run. It is not `queueWaitMs`, the connection and callback waits inside a run.
_Avoid_: queue wait (the waits inside a run), latency

**Trigger**:
What first made a run's subscription dirty: `initial` (newly installed), `replace` (re-sent unchanged in a desired set), `invalidation` (a wake, including one received during its previous run), `retry` (a recoverable failure, which first waits out its backoff, or a read that fell behind its fence), `periodic` (durable reconciliation), `rebind` (a development handler swap) or `ready` (execution became ready). `ready` is rare: subscriptions installed while execution starts are already dirty, so they keep `initial` and report `readyWaitMs`.
_Avoid_: cause (`causedByEventId` names the write behind a wake)

**Disposition**:
What became of a run's result: `delivered` as a snapshot, `unchanged` as up-to-date, or `discarded` because a rebind overtook it, its subscription or document went away, its read fell behind its fence, or it overlapped a replace and couldn't show its result was still current. A run that sent an error or a refusal has none; its outcome says so.
_Avoid_: outcome (whether the work succeeded)

**Bundle load**:
`bundleLoad`: where a tier 2 call or re-run's last load to reach the bundle cache got its version's server bundle: `cached` from the host's memory, `read` from object storage by a read this call started, or `joined` by waiting on a read of the same artifact another call started, which finishes even if that call has stopped. A failed read keeps `read` or `joined`. A load the retained-version checks refuse never reaches the cache, records nothing and leaves an earlier attempt's value in place. An action's nested calls reuse its bundle. A retried mutation loads again on each attempt that passes those checks and reports the last, usually `cached`; an earlier attempt's read shows only in its duration.
_Avoid_: cache hit (`joined` is neither a hit nor its own read)

**Content load**:
`contentLoad`: where a content URL request got its version's document: `cached` from the host's memory, `read` from object storage by a read this request started, or `joined` by waiting on a read of the same document another request started, which finishes even if that request has stopped. A failed read keeps `read` or `joined`. A request the door or a notice answers never reaches the documents and records none. `contentEncoding` is the `Content-Encoding` the document went out in: `br`, `gzip` or `identity`, which a document too large to keep always is.
_Avoid_: cache hit (`joined` is neither a hit nor its own read)

**Rebound**:
`rebound: true`: a tier 2 call or re-run whose invoke the supervisor refused before dispatch, because the bound process was reaped or replaced after bind, so it went back to bind once more. It stays set whatever came of that: success, `busy` from the bind, the deadline or another failure. The refused invoke ran no handler and is not counted in `attempts`. Nested calls keep their parent's process and never rebind. Unrelated to the `rebind` trigger, a development handler swap.
_Avoid_: retry (nothing ran the first time), replay

**Keepalive event**:
The wide event for one host keeping an open tier 2 version warm, from its first active document's ready stream to its last active document going idle or leaving, which `endReason` says. It counts `peakDocuments`, the [touches](../runtime/GLOSSARY.md) by what each found and the warmups by what each came to. A touch that found `absent` means the version was evicted or reaped while open; `unsupported` means its task runs a release without touches; `paused` and `unbound` sent none. A warmup is `resident` or `loading` when a touch found the process, `loaded` when a bind followed, `bound` when an older supervisor took a normal bind, and `failed` when that bind failed.
_Avoid_: heartbeat log, presence record

**Process start**:
`startMs` on a process event: how long a tier 2 version's process took from the load request until it was ready for its first call, whether it spawned then or was the task's standby. A top-level call waits for readiness during [invocation preparation](../runtime/GLOSSARY.md). Its wait can be shorter than `startMs` when loading began earlier. The bundle read is separate. A process that never got there, such as a `load_failed` one, has none. `firstOnTask` says it was the first process its company task started since being bound: the start a call on a released company waits for after its bind. Later ones, after a reap, an eviction or for another version, are not. The process event carries both and is emitted when the process ends.
_Avoid_: cold start (the task launch the spare pool measures), bind wait (`bindWaitMs`, the wait for a company task)

**Bind wait**:
`companyBind` and `bindWaitMs` on a tier 2 call's event or a tier 2 `stream` event: how admission found its company's server, already `bound`, a ready `spare` bound to it, or a `launch` it waited for because the pool was empty, and how long it waited. A wait refused `busy` at `execution.pool.wait` lasted the whole wait, usually for a `launch`; on a stream's `start_failed` it also records `outcome`, `code` and `limitId`. If a stream disconnects, idles out or times out before its startup bind resolves, `bindWaitMs` is still recorded, `companyBind` is set only once the path is known, and an abandoned startup bind without `start_failed` records `outcome: "interrupted"`. On a `stream` event these describe the generation's initial startup bind only: background re-holds when an idle document reactivates do not overwrite them, and an idle reconnect that opens directly into `ready` without binding leaves both unset. Company task binding precedes invocation preparation. The execution deadline starts once the version's process is ready.
_Avoid_: spare wait (`spareWaitMs`, the binding's own), cold start

**Box cpu**:
`cpu` on a binding, process, request or re-run event: the CPU units of the company task it ran on, 1024 for a full box and 512 for a [small box](../runtime/GLOSSARY.md). The host adds it to a process event its supervisor reported, and to a call's event once admission protects its binding, so process starts, query deadlines and pauses compare by box size. Events from before box sizes, and calls refused before admission, leave it unset.
_Avoid_: `cpuSeconds` (a process's CPU time), vCPU count

**Agent-only binding**:
`agentOnly` on a binding event: no document held the company's task and no page's work ran on it while it was bound, so only worker agents' calls kept it, each for its [agent idle](../runtime/GLOSSARY.md) minute. Bindings released before agents existed leave it unset.
_Avoid_: headless binding, MCP binding

**Limit peak**:
The highest observed use of a registry limit under one effective configuration revision, paired with its bound. A request event's `closestLimitId` names the greatest peak-to-bound ratio; a refusal's `limitId` names the limit that refused it. Database time and other additive measurements accumulate across callbacks, including callbacks on the private listener.
_Avoid_: remaining capacity (a peak records use), deployment revision (the host build, not the limit configuration)

**Deployment revision**:
The host build or deployment that emitted a wide event. It is distinct from the [Limits](../limits/GLOSSARY.md) deployment configuration revision, which fingerprints the effective operating-limit values rather than the running code.
_Avoid_: configuration revision (the limits setting, not the host build)

**Shutdown flush**:
The bounded final opportunity for queued analytics events to be sent when the instance stops. An unavailable analytics backend must not hold shutdown open.
_Avoid_: graceful drain

**Heartbeat**:
The one event a UTC day, `instance.heartbeat`, that a self-hosted instance sends Patchy through the receiver, since nothing else connects it to Patchy: its release, and exact counts of people who can sign in, live patches by tier, agent connections and connected integrations by kind and, as orders of magnitude, the handler calls pages and agents started in the day before. Never a name, an email, a host name, an id of a person, a patch or the company, or anything from a patch. One the receiver didn't accept is sent again within the hour as the same event, with the day's uuid and timestamp, so the receiver keeps one however often it goes. Patchy Cloud and development never send one.
_Avoid_: ping, phone home, usage report

**Install id**:
A self-hosted instance's random UUID, made the first time it is needed and kept in `install-id` on the data volume beside its secrets, though it is none. It is no setting either: nothing in the environment replaces it. It is the sender of everything the instance tells Patchy, so instances can be counted and one instance's events read together, and the namespace its events' uuids are made in; losing it only counts the instance as a new one.
_Avoid_: instance id, company id (neither is ever sent)

**Receiver**:
Patchy's analytics as a self-hosted instance reaches it: the PostHog address and project key configured at runtime. `Receiver.send` sends one event with exactly the fields it is given, under the install id, to PostHog's capture v1, and answers whether PostHog stored it within a few seconds; every send of one event carries the same uuid and timestamp. It carries the heartbeat, and the requests and feedback [Feedback](../feedback/GLOSSARY.md)'s relay passes on. It is not the client analytics events go through, which names the person and the company, and telemetry doesn't switch it. An instance without the key sends nothing.
_Avoid_: collector, sink (a wide event's delivery)

**Telemetry**:
Whether a self-hosted instance sends its heartbeat, as start-up says in one line, never whether it passes on requests and feedback, which have `PATCHY_FEEDBACK` of their own: `on` by default; `off` by `PATCHY_TELEMETRY=off` or by `DO_NOT_TRACK`, which wins over every other value, or in an instance without the receiver's key; or `full`, for Patchy's own test instances, which also send the receiver everything Patchy Cloud's own reporting sends, analytics events and wide events, with the ids of people, the company, patches, machine tokens and more. Only `full` lets that reporting send anything; the environment's PostHog settings never do. Wide events reach the instance's own log whatever it says.
_Avoid_: tracking, analytics (Patchy Cloud's own reporting)
