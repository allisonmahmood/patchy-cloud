/** Release bounds and operating defaults. Keep this module browser-safe. */
export type LimitScope = "viewer" | "patch" | "company" | "host";
export type LimitRefusalCode =
  | "rate_limited"
  | "too_many_requests"
  | "too_large"
  | "timeout"
  | "handler_timeout"
  | "handler_failed"
  | "unknown_outcome"
  | "limit_exceeded"
  | "write_conflict"
  | "busy"
  | "patch_paused"
  | "not_found"
  | "source_rate_limited";

export interface LimitDefinition {
  readonly kind: "contract" | "operating";
  readonly default: number;
  readonly unit: string;
  readonly scope: LimitScope;
  readonly measure: string;
  readonly refusal: LimitRefusalCode | null;
  readonly overridable: boolean;
  /** Legacy enforcers read their own configuration; the override controller must refuse these IDs. */
  readonly configuration?: "legacy";
}

export const registry = {
  "runtime.calls.perMinute": {
    kind: "contract",
    default: 300,
    unit: "calls/minute",
    scope: "viewer",
    measure:
      "Calls per viewer per patch, excluding callbacks and subscription re-runs; patchy dev reads per person across every repo",
    refusal: "rate_limited",
    overridable: false
  },
  "frame.outstanding": {
    kind: "contract",
    default: 32,
    unit: "requests",
    scope: "viewer",
    measure: "Outstanding requests per document, including calls held while starting",
    refusal: "too_many_requests",
    overridable: false
  },
  "frame.heldBytes": {
    kind: "contract",
    default: 67108864,
    unit: "bytes",
    scope: "viewer",
    measure: "Total bytes held by one frame",
    refusal: "too_large",
    overridable: false
  },
  "runtime.call.bytes": {
    kind: "contract",
    default: 65536,
    unit: "bytes",
    scope: "viewer",
    measure: "Tier 1 operation envelope",
    refusal: "too_large",
    overridable: false
  },
  "runtime.row.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded row per insert or update",
    refusal: "too_large",
    overridable: false
  },
  "runtime.batch.bytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded insertMany batch",
    refusal: "too_large",
    overridable: false
  },
  "runtime.postgres.bytes": {
    kind: "contract",
    default: 262144,
    unit: "bytes",
    scope: "viewer",
    measure: "Postgres operation arguments",
    refusal: "too_large",
    overridable: false
  },
  "runtime.result.bytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "viewer",
    measure: "Tier 1 operation result",
    refusal: "too_large",
    overridable: false
  },
  "runtime.file.bytes": {
    kind: "contract",
    default: 20971520,
    unit: "bytes",
    scope: "viewer",
    measure: "File bytes per operation",
    refusal: "too_large",
    overridable: false
  },
  "runtime.mutation.deadline": {
    kind: "contract",
    default: 30000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Tier 1 mutation deadline",
    refusal: "timeout",
    overridable: false
  },
  "integration.deadline": {
    kind: "contract",
    default: 15000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Each integration call within its parent deadline",
    refusal: "timeout",
    overridable: false
  },
  "runtime.posthog.bytes": {
    kind: "contract",
    default: 262144,
    unit: "bytes",
    scope: "viewer",
    measure: "PostHog operation arguments",
    refusal: "too_large",
    overridable: false
  },
  "posthog.queries.concurrent": {
    kind: "contract",
    default: 3,
    unit: "queries",
    scope: "host",
    measure:
      "Running PostHog queries per region and project in one server process, shared by every connection to that project",
    refusal: "busy",
    overridable: false
  },
  "posthog.discovery.pages": {
    kind: "contract",
    default: 100,
    unit: "pages",
    scope: "company",
    measure: "Definition pages one PostHog discovery reads, across events and both property kinds",
    refusal: null,
    overridable: false
  },
  "posthog.discovery.entries": {
    kind: "contract",
    default: 10000,
    unit: "definitions",
    scope: "company",
    measure: "Event and property definitions one PostHog snapshot keeps",
    refusal: null,
    overridable: false
  },
  "posthog.discovery.bytes": {
    kind: "contract",
    default: 4194304,
    unit: "bytes",
    scope: "company",
    measure: "Encoded PostHog snapshot",
    refusal: null,
    overridable: false
  },
  "posthog.discovery.description": {
    kind: "contract",
    default: 1000,
    unit: "characters",
    scope: "company",
    measure:
      "One definition's description in a PostHog snapshot; a longer one is cut and marked [truncated]",
    refusal: null,
    overridable: false
  },
  "runtime.pidgeon.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure: "Pidgeon operation arguments, enough for a 100,000-character body however it encodes",
    refusal: "too_large",
    overridable: false
  },
  "pidgeon.thread.messages": {
    kind: "contract",
    default: 20,
    unit: "messages",
    scope: "viewer",
    measure: "Messages one page of a Pidgeon thread returns, oldest first",
    refusal: null,
    overridable: false
  },
  "pidgeon.sends.daily": {
    kind: "contract",
    default: 200,
    unit: "emails",
    scope: "company",
    measure:
      "Emails one Pidgeon connection writes per UTC day, each counted once when its draft key is first sent, before Pidgeon sees it; replays and asking again count nothing",
    refusal: "source_rate_limited",
    overridable: false
  },
  "pidgeon.calls.concurrent": {
    kind: "contract",
    default: 4,
    unit: "calls",
    scope: "host",
    measure:
      "Pidgeon calls per inbox at once in one server process, shared by dev and published calls; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "pidgeon.connect.deadline": {
    kind: "contract",
    default: 45000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Connecting a Pidgeon inbox, changing its access or replacing its key: every call from checking the key to reading the snapshot",
    refusal: "timeout",
    overridable: false
  },
  "pidgeon.snapshot.labels": {
    kind: "contract",
    default: 500,
    unit: "labels",
    scope: "company",
    measure: "Labels one Pidgeon snapshot keeps",
    refusal: null,
    overridable: false
  },
  "pidgeon.addresses.listed": {
    kind: "contract",
    default: 1000,
    unit: "inboxes",
    scope: "company",
    measure:
      "Inboxes Patchy looks through, from one key, for the address the Pidgeon connect form names; an inbox past them isn't found",
    refusal: null,
    overridable: false
  },
  "runtime.attio.bytes": {
    kind: "contract",
    default: 262144,
    unit: "bytes",
    scope: "viewer",
    measure: "Attio operation arguments: filters, order and up to 500 ids",
    refusal: "too_large",
    overridable: false
  },
  "attio.call.bytes": {
    kind: "contract",
    default: 16777216,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Raw Attio answers one call collects across its query and its schema and option reads together, before decoding",
    refusal: "too_large",
    overridable: false
  },
  "attio.call.concurrent": {
    kind: "contract",
    default: 4,
    unit: "requests",
    scope: "viewer",
    measure:
      "Requests one Attio call has in flight at once: its query and its schema and option reads",
    refusal: null,
    overridable: false
  },
  "attio.calls.concurrent": {
    kind: "contract",
    default: 4,
    unit: "calls",
    scope: "host",
    measure:
      "Attio calls and discoveries per workspace at once in one server process, shared by every connection to it and by dev and published calls; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "attio.host.concurrent": {
    kind: "contract",
    default: 6,
    unit: "calls",
    scope: "host",
    measure:
      "Attio calls and discoveries at once in one server process across every workspace, each held from its first request through decoding; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "attio.discovery.deadline": {
    kind: "contract",
    default: 60000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Connecting an Attio workspace, replacing its key or refreshing it: the key check and every discovery request",
    refusal: "timeout",
    overridable: false
  },
  "attio.discovery.requests": {
    kind: "contract",
    default: 3000,
    unit: "requests",
    scope: "company",
    measure: "Requests one Attio discovery sends",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.concurrent": {
    kind: "contract",
    default: 8,
    unit: "requests",
    scope: "company",
    measure: "Requests one Attio discovery has in flight at once",
    refusal: null,
    overridable: false
  },
  "attio.discovery.response": {
    kind: "contract",
    default: 2097152,
    unit: "bytes",
    scope: "company",
    measure: "One raw Attio answer during discovery",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.bytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "company",
    measure: "Encoded Attio snapshot, checked as discovery adds to it",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.objects": {
    kind: "contract",
    default: 200,
    unit: "objects",
    scope: "company",
    measure: "Objects one Attio snapshot keeps",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.lists": {
    kind: "contract",
    default: 500,
    unit: "lists",
    scope: "company",
    measure: "Lists one Attio snapshot keeps",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.attributes": {
    kind: "contract",
    default: 500,
    unit: "attributes",
    scope: "company",
    measure: "Attributes one Attio object or list keeps in a snapshot",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.options": {
    kind: "contract",
    default: 2000,
    unit: "options",
    scope: "company",
    measure: "Active options one Attio select or status keeps in a snapshot",
    refusal: "too_large",
    overridable: false
  },
  "attio.discovery.optionRequests": {
    kind: "contract",
    default: 2000,
    unit: "requests",
    scope: "company",
    measure:
      "Requests an Attio discovery may have sent and still read options; past it, the rest are skipped and marked",
    refusal: null,
    overridable: false
  },
  "attio.discovery.optionDeadline": {
    kind: "contract",
    default: 45000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Time into an Attio discovery after which it reads no more options; the rest are skipped and marked",
    refusal: null,
    overridable: false
  },
  "notion.calls.concurrent": {
    kind: "contract",
    default: 3,
    unit: "calls",
    scope: "host",
    measure:
      "Notion calls at once through one internal connection, by its bot, in a server process; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "runtime.notion.bytes": {
    kind: "contract",
    default: 500000,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Notion operation arguments: a read's filters and cursor, or the values a write sets, within Notion's own request limit",
    refusal: "too_large",
    overridable: false
  },
  "notion.response.bytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "company",
    measure:
      "One raw Notion answer before decoding, the answers one call reads together, and a discovered snapshot",
    refusal: "too_large",
    overridable: false
  },
  "notion.discovery.deadline": {
    kind: "contract",
    default: 60000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Notion token check and all discovery requests when connecting, refreshing or replacing a token",
    refusal: "timeout",
    overridable: false
  },
  "github.connection.repositories": {
    kind: "contract",
    default: 100,
    unit: "repositories",
    scope: "company",
    measure: "Repositories in one GitHub connection, left ones included",
    refusal: "limit_exceeded",
    overridable: false
  },
  "github.calls.concurrent": {
    kind: "contract",
    default: 4,
    unit: "calls",
    scope: "host",
    measure:
      "GitHub requests per App installation at once in one server process, shared by every connection on it and by dev, published and administrative calls, token mints and discovery included; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "github.host.concurrent": {
    kind: "contract",
    default: 8,
    unit: "calls",
    scope: "host",
    measure:
      "GitHub requests at once in one server process across every installation, a person's own reads while they connect included; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "github.response.bytes": {
    kind: "contract",
    default: 4194304,
    unit: "bytes",
    scope: "company",
    measure: "One GitHub answer as collected, before it is decoded",
    refusal: "too_large",
    overridable: false
  },
  "github.picker.repositories": {
    kind: "contract",
    default: 1000,
    unit: "repositories",
    scope: "viewer",
    measure:
      "Repositories read in one installation when connecting, from the GitHub listing of the person signing in; more and the rest aren't offered",
    refusal: null,
    overridable: false
  },
  "github.picker.installations": {
    kind: "contract",
    default: 200,
    unit: "installations",
    scope: "viewer",
    measure:
      "Installations of the App read when connecting, from the GitHub listing of the person signing in; more and the rest aren't offered, and the page says so",
    refusal: null,
    overridable: false
  },
  "github.picker.shown": {
    kind: "contract",
    default: 50,
    unit: "repositories",
    scope: "viewer",
    measure:
      "Repositories the connect page and Change repositories list at once; a filter finds the others",
    refusal: null,
    overridable: false
  },
  "github.installation.repositories": {
    kind: "contract",
    default: 5000,
    unit: "repositories",
    scope: "company",
    measure:
      "Repositories read from one installation to find which of a connection's repositories left it; more and the call fails source_unavailable",
    refusal: null,
    overridable: false
  },
  "github.discovery.deadline": {
    kind: "contract",
    default: 60000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Refresh, and Resume's look for repositories that came back: reading every repository in an installation, however many requests that takes; a patch's call keeps integration.deadline",
    refusal: "timeout",
    overridable: false
  },
  "github.cooldown.default": {
    kind: "contract",
    default: 60000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "How long an installation's calls are refused after a GitHub limit answer that names no time of its own",
    refusal: "source_rate_limited",
    overridable: false
  },
  "github.flow.ttl": {
    kind: "contract",
    default: 600000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "How long a sign-in to GitHub lasts for choosing repositories, from pressing Continue with GitHub",
    refusal: null,
    overridable: false
  },
  "github.token.margin": {
    kind: "contract",
    default: 300000,
    unit: "milliseconds",
    scope: "host",
    measure: "How long before its expiry a cached installation token stops being used",
    refusal: null,
    overridable: false
  },
  "runtime.github.bytes": {
    kind: "contract",
    default: 16384,
    unit: "bytes",
    scope: "viewer",
    measure: "GitHub operation arguments: a repository, filters and a cursor",
    refusal: "too_large",
    overridable: false
  },
  "github.list.items": {
    kind: "contract",
    default: 100,
    unit: "items",
    scope: "viewer",
    measure:
      "Items a GitHub list without a cursor answers: workflows, a run's jobs, a commit's check runs and a pull request's reviews, and the reviews a pull request's summary counts; past it the answer says complete false",
    refusal: null,
    overridable: false
  },
  "github.log.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure:
      "The end of a job's log one call answers; a longer log answers its last bytes and says its start was cut off",
    refusal: null,
    overridable: false
  },
  "imap.test.deadline": {
    kind: "contract",
    default: 30000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Connecting, testing, reconnecting, replacing the password of or refreshing an IMAP mailbox: one fresh session's TLS, CAPABILITY, login, LIST and EXAMINE INBOX",
    refusal: "timeout",
    overridable: false
  },
  "imap.session.connect": {
    kind: "contract",
    default: 10000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Opening one IMAP session: the TCP connection and TLS handshake, then separately the server's greeting",
    refusal: "timeout",
    overridable: false
  },
  "imap.session.bytes": {
    kind: "contract",
    default: 16777216,
    unit: "bytes",
    scope: "company",
    measure:
      "Bytes one IMAP Test session receives from the mail server, from the greeting to LOGOUT; past it the session is destroyed",
    refusal: "too_large",
    overridable: false
  },
  "imap.parser.line": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "company",
    measure: "One IMAP response line without a literal; past it the session is destroyed",
    refusal: "too_large",
    overridable: false
  },
  "imap.parser.literal": {
    kind: "contract",
    default: 4194304,
    unit: "bytes",
    scope: "company",
    measure: "One IMAP literal in a response; past it the session is destroyed",
    refusal: "too_large",
    overridable: false
  },
  "imap.parser.response": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "company",
    measure:
      "One whole IMAP response, its lines and literals together; past it the session is destroyed",
    refusal: "too_large",
    overridable: false
  },
  "imap.snapshot.folders": {
    kind: "contract",
    default: 5000,
    unit: "folders",
    scope: "company",
    measure:
      "Folders one IMAP snapshot keeps, in the order LIST names them; past it the snapshot is marked truncated",
    refusal: null,
    overridable: false
  },
  "runtime.imap.bytes": {
    kind: "contract",
    default: 262144,
    unit: "bytes",
    scope: "viewer",
    measure:
      "IMAP operation arguments: a folder, search values, a cursor or checkpoint, up to 25 refs, or an email to send",
    refusal: "too_large",
    overridable: false
  },
  "imap.send.text": {
    kind: "contract",
    default: 100000,
    unit: "characters",
    scope: "viewer",
    measure: "Characters in the plain-text body of one email a patch sends or replies with",
    refusal: null,
    overridable: false
  },
  "imap.send.recipients": {
    kind: "contract",
    default: 20,
    unit: "recipients",
    scope: "viewer",
    measure: "Addresses one email a patch sends or replies with goes to, To and CC together",
    refusal: null,
    overridable: false
  },
  "imap.sends.daily": {
    kind: "contract",
    default: 200,
    unit: "emails",
    scope: "company",
    measure:
      "Emails one IMAP connection sends per UTC day, each counted once as Patchy hands it to the mail server, refused ones included; replays count nothing",
    refusal: "source_rate_limited",
    overridable: false
  },
  "imap.send.deadline": {
    kind: "contract",
    default: 20000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Testing a mailbox's SMTP login when an admin turns sending on, changes it or tests the connection: one session's TLS, EHLO and login",
    refusal: "timeout",
    overridable: false
  },
  "imap.call.bytes": {
    kind: "contract",
    default: 33554432,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Raw bytes one IMAP read receives from the mail server across all its commands, its text fetches included; past it the session is destroyed",
    refusal: "too_large",
    overridable: false
  },
  "imap.calls.concurrent": {
    kind: "contract",
    default: 2,
    unit: "calls",
    scope: "host",
    measure:
      "IMAP reads at once in one server process per mailbox, its normalized host and login, shared by dev and published calls and by every connection to that mailbox; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "imap.server.concurrent": {
    kind: "contract",
    default: 8,
    unit: "calls",
    scope: "host",
    measure:
      "IMAP reads at once in one server process per mail server, across its mailboxes; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "imap.host.concurrent": {
    kind: "contract",
    default: 32,
    unit: "calls",
    scope: "host",
    measure:
      "IMAP reads at once in one server process across every mail server, each within imap.call.bytes, which bounds the mail a process downloads at once; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "imap.attachments.concurrent": {
    kind: "contract",
    default: 4,
    unit: "calls",
    scope: "host",
    measure:
      "IMAP attachments one server process downloads and stages at once, each buffered whole up to files.stage.bytes, which bounds the memory they hold; an excess call waits within its deadline",
    refusal: "busy",
    overridable: false
  },
  "imap.sessions.idle": {
    kind: "contract",
    default: 30000,
    unit: "milliseconds",
    scope: "host",
    measure:
      "How long a logged-in IMAP session waits in a server process's pool for its next call before it logs out",
    refusal: null,
    overridable: false
  },
  "imap.sessions.pooled": {
    kind: "contract",
    default: 2,
    unit: "sessions",
    scope: "host",
    measure:
      "Idle IMAP sessions a server process keeps per connection, across its credential revisions; past it the oldest logs out",
    refusal: null,
    overridable: false
  },
  "imap.page.messages": {
    kind: "contract",
    default: 100,
    unit: "messages",
    scope: "viewer",
    measure: "Message summaries one scanMessages, listMessages or searchMessages page answers",
    refusal: null,
    overridable: false
  },
  "imap.window.uids": {
    kind: "contract",
    default: 1024,
    unit: "UIDs",
    scope: "viewer",
    measure:
      "The width of the first UID window an IMAP page searches; a window that comes up short doubles the next",
    refusal: null,
    overridable: false
  },
  "imap.window.maxUids": {
    kind: "contract",
    default: 16384,
    unit: "UIDs",
    scope: "viewer",
    measure:
      "The widest UID window an IMAP page searches, so no search answers more numbers than this",
    refusal: null,
    overridable: false
  },
  "imap.scan.windows": {
    kind: "contract",
    default: 32,
    unit: "windows",
    scope: "viewer",
    measure:
      "UID windows one scanMessages, listMessages or searchMessages call searches before it answers what it has, with a cursor to go on",
    refusal: null,
    overridable: false
  },
  "imap.scan.milliseconds": {
    kind: "contract",
    default: 8000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "Time into one scanMessages, listMessages or searchMessages call after which it starts no further UID window; the first always runs",
    refusal: null,
    overridable: false
  },
  "imap.getMessages.refs": {
    kind: "contract",
    default: 25,
    unit: "refs",
    scope: "viewer",
    measure: "Refs one IMAP getMessages call reads",
    refusal: null,
    overridable: false
  },
  "imap.message.text": {
    kind: "contract",
    default: 262144,
    unit: "bytes",
    scope: "viewer",
    measure:
      "UTF-8 bytes of one message's cleaned text; past it the text is cut on a character and marked truncated",
    refusal: null,
    overridable: false
  },
  "imap.message.textFetch": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Raw bytes of one message's text parts a read fetches, shared between them; past it the text is marked truncated",
    refusal: null,
    overridable: false
  },
  "imap.message.depth": {
    kind: "contract",
    default: 10,
    unit: "levels",
    scope: "viewer",
    measure:
      "MIME nesting a message's structure may have, its root counted; deeper answers malformed",
    refusal: null,
    overridable: false
  },
  "imap.message.parts": {
    kind: "contract",
    default: 500,
    unit: "parts",
    scope: "viewer",
    measure:
      "Nodes in one message's MIME structure, containers and leaves together; more answers malformed",
    refusal: null,
    overridable: false
  },
  "imap.download.chunk": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "company",
    measure:
      "Bytes each FETCH of an attachment download asks for, in turn; each answer is one literal, so it stays within imap.parser.literal",
    refusal: null,
    overridable: false
  },
  "imap.summary.addresses": {
    kind: "contract",
    default: 100,
    unit: "addresses",
    scope: "viewer",
    measure:
      "Addresses kept of one From, To, Cc or Reply-To list; a cut list marks the summary recipientsTruncated",
    refusal: null,
    overridable: false
  },
  "imap.summary.addressBytes": {
    kind: "contract",
    default: 16384,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Encoded bytes of one From, To, Cc or Reply-To list; addresses past it are left off and the summary marked recipientsTruncated",
    refusal: null,
    overridable: false
  },
  "imap.summary.references": {
    kind: "contract",
    default: 32,
    unit: "message IDs",
    scope: "viewer",
    measure:
      "Message-IDs kept of a References header: the first, which starts the thread, and the latest",
    refusal: null,
    overridable: false
  },
  "imap.summary.referencesBytes": {
    kind: "contract",
    default: 16384,
    unit: "bytes",
    scope: "viewer",
    measure: "Bytes of a message's References header a summary reads",
    refusal: null,
    overridable: false
  },
  "imap.summary.flags": {
    kind: "contract",
    default: 50,
    unit: "flags",
    scope: "viewer",
    measure: "Flags kept of one message",
    refusal: null,
    overridable: false
  },
  "imap.text.name": {
    kind: "contract",
    default: 255,
    unit: "characters",
    scope: "viewer",
    measure: "One filename, content type, content ID or address's display name, as display text",
    refusal: null,
    overridable: false
  },
  "imap.text.address": {
    kind: "contract",
    default: 320,
    unit: "characters",
    scope: "viewer",
    measure: "One email address; a longer one is left out, never cut",
    refusal: null,
    overridable: false
  },
  "imap.text.subject": {
    kind: "contract",
    default: 1000,
    unit: "characters",
    scope: "viewer",
    measure: "A message's subject, as display text",
    refusal: null,
    overridable: false
  },
  "imap.text.messageId": {
    kind: "contract",
    default: 255,
    unit: "characters",
    scope: "viewer",
    measure: "One Message-ID with its angle brackets; a longer one is left out, never cut",
    refusal: null,
    overridable: false
  },
  "imap.text.flag": {
    kind: "contract",
    default: 64,
    unit: "characters",
    scope: "viewer",
    measure: "One message flag; a longer one is left out",
    refusal: null,
    overridable: false
  },
  "imap.text.folder": {
    kind: "contract",
    default: 1024,
    unit: "characters",
    scope: "viewer",
    measure: "One folder path in a call, a ref or a listed folder",
    refusal: null,
    overridable: false
  },
  "imap.text.search": {
    kind: "contract",
    default: 256,
    unit: "characters",
    scope: "viewer",
    measure: "One IMAP search value: from, to, subject or text",
    refusal: null,
    overridable: false
  },
  "tier2.prepare.deadline": {
    kind: "contract",
    default: 10000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "Top-level preparation after company task admission, including the bundle read and first ready version process",
    refusal: "busy",
    overridable: false
  },
  "tier2.query.deadline": {
    kind: "contract",
    default: 3000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Query execution deadline; read transaction cancellation starts at this deadline",
    refusal: "handler_timeout",
    overridable: false
  },
  "tier2.mutation.deadline": {
    kind: "contract",
    default: 5000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "Mutation execution deadline including queue wait, retries and backoff; cancellation starts here",
    refusal: "handler_timeout",
    overridable: false
  },
  "tier2.action.deadline": {
    kind: "contract",
    default: 60000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "Action execution deadline; children use the lesser of their deadline and the remaining parent budget",
    refusal: "handler_timeout",
    overridable: false
  },
  "tier2.query.kill": {
    kind: "contract",
    default: 4000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Terminate query guest if still running, one second after caller deadline",
    refusal: null,
    overridable: false
  },
  "tier2.mutation.kill": {
    kind: "contract",
    default: 6000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Terminate mutation guest if still running, one second after caller deadline",
    refusal: null,
    overridable: false
  },
  "tier2.action.kill": {
    kind: "contract",
    default: 61000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Terminate action guest if still running, one second after caller deadline",
    refusal: null,
    overridable: false
  },
  "tier2.settlement.cleanup": {
    kind: "contract",
    default: 5000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Settlement cleanup after deadline; unresolved connections are destroyed",
    refusal: "unknown_outcome",
    overridable: false
  },
  "execution.stall": {
    kind: "contract",
    default: 6000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Process event-loop stall before termination",
    refusal: null,
    overridable: false
  },
  "execution.probe.interval": {
    kind: "operating",
    default: 250,
    unit: "milliseconds",
    scope: "company",
    measure: "Supervisor health and resource sampling interval",
    refusal: null,
    overridable: true
  },
  "tier2.args.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded server.call arguments",
    refusal: "too_large",
    overridable: false
  },
  "tier2.query.resultBytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded query result",
    refusal: "handler_failed",
    overridable: false
  },
  "tier2.action.resultBytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded action result",
    refusal: "handler_failed",
    overridable: false
  },
  "tier2.mutation.resultBytes": {
    kind: "contract",
    default: 65536,
    unit: "bytes",
    scope: "viewer",
    measure: "Encoded mutation result, also the stored replay result cap",
    refusal: "handler_failed",
    overridable: false
  },
  "tier2.callbacks.count": {
    kind: "contract",
    default: 1000,
    unit: "callbacks",
    scope: "viewer",
    measure: "Callbacks per invocation; nested invocations count separately",
    refusal: "limit_exceeded",
    overridable: false
  },
  "tier2.callbacks.outstanding": {
    kind: "contract",
    default: 8,
    unit: "callbacks",
    scope: "viewer",
    measure: "Outstanding callbacks per invocation; excess work queues",
    refusal: null,
    overridable: false
  },
  "tier2.callbacks.bytes": {
    kind: "contract",
    default: 67108864,
    unit: "bytes",
    scope: "viewer",
    measure: "Callback bytes per call tree across attempts and children",
    refusal: "limit_exceeded",
    overridable: false
  },
  "tier2.callbacks.fileBytes": {
    kind: "contract",
    default: 20971520,
    unit: "bytes",
    scope: "viewer",
    measure: "File bytes per callback body",
    refusal: "too_large",
    overridable: false
  },
  "tier2.log.bytes": {
    kind: "contract",
    default: 32768,
    unit: "bytes",
    scope: "viewer",
    measure: "ctx.log bytes per invocation",
    refusal: "limit_exceeded",
    overridable: false
  },
  "tier2.mutation.keyLifetime": {
    kind: "contract",
    default: 86400000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Mutation key retention and validity window",
    refusal: null,
    overridable: false
  },
  "tier2.mutation.keyFutureSkew": {
    kind: "contract",
    default: 300000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Maximum mutation key timestamp ahead of server clock",
    refusal: null,
    overridable: false
  },
  "tier2.mutation.attempts": {
    kind: "contract",
    default: 3,
    unit: "attempts",
    scope: "viewer",
    measure: "Maximum full handler attempts after serialization failures",
    refusal: "write_conflict",
    overridable: false
  },
  "tier2.mutation.retryDelayMs": {
    kind: "operating",
    default: 100,
    unit: "milliseconds",
    scope: "host",
    measure:
      "Base serialization retry delay; doubles per retry with jitter, inside the invocation deadline",
    refusal: null,
    overridable: false
  },
  "tier2.capability.tombstone": {
    kind: "operating",
    default: 300000,
    unit: "milliseconds",
    scope: "host",
    measure: "Expired capability replay tombstone lifetime",
    refusal: null,
    overridable: false
  },
  "tier2.bundleCache.bytes": {
    kind: "operating",
    default: 67108864,
    unit: "bytes",
    scope: "host",
    measure:
      "Verified server bundles kept in memory per host replica, least recently used evicted first; a bundle over a quarter of this is read from storage on every call",
    refusal: null,
    overridable: false
  },
  "tier2.bundleCache.entries": {
    kind: "operating",
    default: 256,
    unit: "bundles",
    scope: "host",
    measure: "Server bundles kept in memory per host replica, within `tier2.bundleCache.bytes`",
    refusal: null,
    overridable: false
  },
  "serving.contentCache.bytes": {
    kind: "operating",
    default: 67108864,
    unit: "bytes",
    scope: "host",
    measure:
      "Content URL documents kept in memory per host replica, raw, brotli and gzip bytes together, least recently used evicted first; a document over a quarter of this is read and sent uncompressed on every load",
    refusal: null,
    overridable: false
  },
  "serving.contentCache.entries": {
    kind: "operating",
    default: 256,
    unit: "documents",
    scope: "host",
    measure:
      "Content URL documents kept in memory per host replica, within `serving.contentCache.bytes`",
    refusal: null,
    overridable: false
  },
  "company.connections": {
    kind: "operating",
    default: 4,
    unit: "connections",
    scope: "company",
    measure: "Company connections per host replica",
    refusal: "busy",
    overridable: true
  },
  "company.connections.hostBackends": {
    kind: "operating",
    configuration: "legacy",
    default: 200,
    unit: "connections",
    scope: "host",
    measure:
      "Company database connections open per host replica, working or idle; PATCHY_COMPANY_DB_MAX_BACKENDS",
    refusal: "busy",
    overridable: false
  },
  "company.connections.pools": {
    kind: "operating",
    configuration: "legacy",
    default: 100,
    unit: "pools",
    scope: "host",
    measure: "Retained company pools per host replica",
    refusal: "busy",
    overridable: false
  },
  "company.connections.waiters": {
    kind: "operating",
    default: 32,
    unit: "waiters",
    scope: "company",
    measure: "Queued company connection acquisitions per host replica",
    refusal: "busy",
    overridable: true
  },
  "company.connections.wait": {
    kind: "operating",
    default: 1000,
    unit: "milliseconds",
    scope: "company",
    measure: "Maximum connection queue wait within caller deadline",
    refusal: "busy",
    overridable: true
  },
  "subscriptions.reruns.company": {
    kind: "operating",
    default: 2,
    unit: "runs",
    scope: "company",
    measure:
      "Simultaneous subscription re-runs per company per host replica, across its patches; set independently of `subscriptions.reruns.patch`. A re-run reading tables or stores holds a company connection, and one reading shared ones briefly takes a second for its access check, so re-runs can occupy every connection; none are reserved for writes",
    refusal: "busy",
    overridable: true
  },
  "subscriptions.reruns.patch": {
    kind: "operating",
    default: 2,
    unit: "runs",
    scope: "patch",
    measure:
      "Simultaneous subscription re-runs per patch per host replica, within `subscriptions.reruns.company`; an override of either leaves the other unchanged",
    refusal: null,
    overridable: true
  },
  "tier2.actions.company": {
    kind: "operating",
    default: 8,
    unit: "actions",
    scope: "company",
    measure: "Actions in flight per company per host replica",
    refusal: "busy",
    overridable: true
  },
  "tier2.actions.viewer": {
    kind: "operating",
    default: 2,
    unit: "actions",
    scope: "viewer",
    measure:
      "Actions in flight per viewer per patch per host replica; a person's worker agent has its own, across its clients, beside their pages'",
    refusal: "busy",
    overridable: true
  },
  "tier2.models.company": {
    kind: "operating",
    default: 24,
    unit: "actions",
    scope: "company",
    measure:
      "Actions in the model pool per company per host replica. An action moves there from its action slots once, on its first model call, and stays until it ends; a refused move keeps its action slot. Reached only while the Models switch is on",
    refusal: "busy",
    overridable: true
  },
  "tier2.models.viewer": {
    kind: "operating",
    default: 4,
    unit: "actions",
    scope: "viewer",
    measure:
      "Actions in the model pool per person per host replica, across their patches, pages and worker agent. Reached only while the Models switch is on",
    refusal: "busy",
    overridable: true
  },
  "tier2.models.replica": {
    kind: "operating",
    default: 64,
    unit: "actions",
    scope: "host",
    measure:
      "Actions in the model pool per host replica, across companies. Reached only while the Models switch is on",
    refusal: "busy",
    overridable: false
  },
  "models.calls.inFlight": {
    kind: "contract",
    default: 4,
    unit: "calls",
    scope: "viewer",
    measure:
      "Model calls in flight per action, across every role alias; the patch's client holds the rest before they are sent, and the host refuses a fifth",
    refusal: "busy",
    overridable: false
  },
  "models.calls.perAction": {
    kind: "contract",
    default: 200,
    unit: "calls",
    scope: "viewer",
    measure:
      "Model call attempts per action, across every role alias, attempts refused for capacity included",
    refusal: "limit_exceeded",
    overridable: false
  },
  "models.generate.maxOutputTokens": {
    kind: "contract",
    default: 4000,
    unit: "tokens",
    scope: "viewer",
    measure:
      "The most a text call's maxOutputTokens may ask for, at least 16; sent as the provider's own output cap. More is refused invalid_request",
    refusal: null,
    overridable: false
  },
  "models.ingress.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure:
      "Encoded arguments of one model call, refused before sending by the execution task's loader, before reading by its proxy when the declared length passes it, and as it is read by its proxy and the host; the patchy dev model door holds the whole request body to it, declared or streamed. Nothing past it is queued or sent",
    refusal: "too_large",
    overridable: false
  },
  "models.request.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure:
      "One provider request's body: instructions, input, questions and output schema together, measured as it would be sent",
    refusal: "too_large",
    overridable: false
  },
  "models.answer.bytes": {
    kind: "contract",
    default: 1048576,
    unit: "bytes",
    scope: "viewer",
    measure:
      "One provider answer read after decompression, a refusal's body included; past it nothing is decoded",
    refusal: "too_large",
    overridable: false
  },
  "models.output.depth": {
    kind: "contract",
    default: 5,
    unit: "levels",
    scope: "viewer",
    measure:
      "Nesting of a text call's typed output below its root object, checked before it is converted. Deeper is refused invalid_request",
    refusal: null,
    overridable: false
  },
  "models.output.nodes": {
    kind: "contract",
    default: 500,
    unit: "nodes",
    scope: "viewer",
    measure:
      "Parts of a text call's typed output together, the root, every field, element and nullable, and each enum value, checked before it is converted. More is refused invalid_request",
    refusal: null,
    overridable: false
  },
  "models.send.floor": {
    kind: "contract",
    default: 2000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "Least time left in the action for a model call to be sent, checked immediately before dispatch; a call waiting for capacity gives up early enough to keep it",
    refusal: "timeout",
    overridable: false
  },
  "models.cutoff": {
    kind: "contract",
    default: 1000,
    unit: "milliseconds",
    scope: "viewer",
    measure:
      "How long before the action's deadline Patchy closes a model call's connection, so the handler hears why",
    refusal: "timeout",
    overridable: false
  },
  "models.dev.calls.daily": {
    kind: "contract",
    default: 200,
    unit: "calls",
    scope: "viewer",
    measure:
      "patchy dev model calls per company, person and UTC day by the database's clock, across every repo, each counted once its first check passes and before it waits for capacity or the provider hears it; a call with too little time left to be sent isn't counted",
    refusal: "rate_limited",
    overridable: false
  },
  "models.dev.calls.perMinute": {
    kind: "contract",
    default: 60,
    unit: "calls/minute",
    scope: "viewer",
    measure:
      "patchy dev model calls per person per host replica across every repo, refused once the token is checked and before the body is read, logged or counted for the day",
    refusal: "rate_limited",
    overridable: false
  },
  "models.checks.perMinute": {
    kind: "contract",
    default: 30,
    unit: "reads/minute",
    scope: "company",
    measure:
      "An admin's provider key checks on the Models page (connect, Replace key, Check key, Resume) per company per host replica, refused before anything is sent",
    refusal: "rate_limited",
    overridable: false
  },
  "models.suggestions.perMinute": {
    kind: "contract",
    default: 60,
    unit: "reads/minute",
    scope: "company",
    measure:
      "A role's model suggestions on the Models page per company per host replica; once spent, a dialog suggests nothing, never refused",
    refusal: null,
    overridable: false
  },
  "models.test.calls.perMinute": {
    kind: "contract",
    default: 5,
    unit: "calls/minute",
    scope: "company",
    measure:
      "An admin's test calls on the Models page per company per host replica, which spend on the company's key, refused before anything is sent",
    refusal: "rate_limited",
    overridable: false
  },
  "models.outbound.host": {
    kind: "operating",
    default: 32,
    unit: "requests",
    scope: "host",
    measure:
      "Provider requests in flight in one server process across every provider record; a call waits in the host's admission queue within its deadline",
    refusal: "busy",
    overridable: false
  },
  "models.outbound.provider": {
    kind: "operating",
    default: 16,
    unit: "requests",
    scope: "company",
    measure:
      "Provider requests in flight per provider record in one server process; a call waits in the host's admission queue within its deadline",
    refusal: "busy",
    overridable: false
  },
  "models.queue.waiting": {
    kind: "operating",
    default: 256,
    unit: "calls",
    scope: "host",
    measure:
      "Model calls waiting in one server process's admission queue for both permits; past it a call is refused at once, nothing sent",
    refusal: "busy",
    overridable: false
  },
  "models.execution.inFlight": {
    kind: "operating",
    default: 32,
    unit: "callbacks",
    scope: "company",
    measure:
      "Model calls one execution task's callback proxy holds at once, from before it reads a call's body until it has read the host's reply; past it a call is refused at once, nothing sent",
    refusal: "busy",
    overridable: false
  },
  "models.counts.inFlight": {
    kind: "operating",
    default: 2,
    unit: "writes",
    scope: "host",
    measure:
      "A model role's day counts one server process writes at once, each holding one platform database connection; the rest wait for a writer",
    refusal: null,
    overridable: false
  },
  "models.counts.waiting": {
    kind: "operating",
    default: 256,
    unit: "counts",
    scope: "host",
    measure:
      "Day counts waiting for a writer in one server process; past it a count is dropped and recorded as a `model_count` event, its call unaffected",
    refusal: null,
    overridable: false
  },
  "models.counts.deadline": {
    kind: "operating",
    default: 2_000,
    unit: "milliseconds",
    scope: "host",
    measure:
      "When a day count's write is cancelled, after it began waiting for a database connection; the cancelled count is recorded as a `model_count` event, its call unaffected, and its connection is released once the cancellation lands",
    refusal: null,
    overridable: false
  },
  "company.admission.rate": {
    kind: "operating",
    default: 100,
    unit: "calls/second",
    scope: "company",
    measure:
      "Company tier 1 operations and tier 2 calls per host replica, worker agents' calls included; excludes public me, callbacks and re-runs",
    refusal: "limit_exceeded",
    overridable: true
  },
  "company.admission.burst": {
    kind: "operating",
    default: 200,
    unit: "calls",
    scope: "company",
    measure: "Company admission burst per host replica",
    refusal: "limit_exceeded",
    overridable: true
  },
  "execution.management.bodyBytes": {
    kind: "operating",
    default: 16777216,
    unit: "bytes",
    scope: "host",
    measure: "Serialized private management request, including pushed bundle source",
    refusal: "too_large",
    overridable: false
  },
  "execution.process.rss": {
    kind: "operating",
    default: 536870912,
    unit: "bytes",
    scope: "patch",
    measure:
      "Process RSS at termination; memory configured in whole MiB, 256 MiB to 2 GiB, and at most three quarters of the box's; V8's heap is capped 192 MiB below it",
    refusal: null,
    overridable: true
  },
  "execution.breaker.kills": {
    kind: "operating",
    default: 3,
    unit: "kills",
    scope: "patch",
    measure: "Kills across all versions of one patch within the breaker window",
    refusal: "patch_paused",
    overridable: true
  },
  "execution.breaker.window": {
    kind: "operating",
    default: 600000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Window counting process kills; breaker is off in dev",
    refusal: null,
    overridable: true
  },
  "execution.breaker.pause": {
    kind: "operating",
    default: 600000,
    unit: "milliseconds",
    scope: "patch",
    measure: "Pause after repeated kills; a publish clears it",
    refusal: "patch_paused",
    overridable: true
  },
  "execution.task.cpu": {
    kind: "operating",
    default: 1,
    unit: "vCPU",
    scope: "company",
    measure:
      "Company task CPU. Not read: a full box is the exec task definition's size and a small box half its CPU; the id stays so existing configuration loads",
    refusal: null,
    overridable: true
  },
  "execution.task.memory": {
    kind: "operating",
    default: 2147483648,
    unit: "bytes",
    scope: "company",
    measure:
      "Company task memory. Not read: every box has 1024 MiB; the id stays so existing configuration loads",
    refusal: null,
    overridable: true
  },
  "execution.residency.processes": {
    kind: "operating",
    default: 12,
    unit: "processes",
    scope: "company",
    measure: "Loaded version processes; idle processes evicted first",
    refusal: "busy",
    overridable: true
  },
  "execution.residency.bytes": {
    kind: "operating",
    default: 1610612736,
    unit: "bytes",
    scope: "company",
    measure:
      "Aggregate private memory including supervisor, bundles and overlapping versions, and at most three quarters of the box's memory",
    refusal: "busy",
    overridable: true
  },
  "execution.process.idle": {
    kind: "operating",
    default: 600000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Ready process idle window before reap, since its last call or touch; residency still evicts idle processes first",
    refusal: null,
    overridable: true
  },
  "execution.process.load": {
    kind: "operating",
    default: 60000,
    unit: "milliseconds",
    scope: "patch",
    measure:
      "Maximum unfinished initialization lifetime from spawn, even while health probes succeed",
    refusal: null,
    overridable: false
  },
  "execution.fleet.budget": {
    kind: "operating",
    default: 100,
    unit: "vCPU",
    scope: "host",
    measure:
      "Maximum vCPU of live tasks across bound companies, draining tasks and spares; a task whose size was never verified counts as a full box",
    refusal: "busy",
    overridable: false
  },
  "execution.housekeeping.interval": {
    kind: "operating",
    default: 5000,
    unit: "milliseconds",
    scope: "host",
    measure: "Interval between fleet reconciliation and replenishment passes",
    refusal: null,
    overridable: false
  },
  "execution.housekeeping.lease": {
    kind: "operating",
    default: 15000,
    unit: "milliseconds",
    scope: "host",
    measure: "Exclusive fleet housekeeping ownership window",
    refusal: null,
    overridable: false
  },
  "execution.pool.spares": {
    kind: "operating",
    default: 2,
    unit: "tasks",
    scope: "host",
    measure:
      "Floor of full spares; target is ceil(max(floor, wake rate times measured cold start)) plus waiting companies (current revision only), within fleet budget",
    refusal: null,
    overridable: false
  },
  "execution.pool.smallSpares": {
    kind: "operating",
    default: 2,
    unit: "tasks",
    scope: "host",
    measure:
      "Floor of small spares for the current revision, loaded like any limit and used only while small boxes are on; reserved only when no full deficit was refused for budget",
    refusal: null,
    overridable: false
  },
  "execution.pool.wakeWindow": {
    kind: "operating",
    default: 900000,
    unit: "milliseconds",
    scope: "host",
    measure: "Observation window for company wake rate",
    refusal: null,
    overridable: false
  },
  "execution.pool.wait": {
    kind: "operating",
    default: 40000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Empty-pool wait before start_failed, outside the handler's deadline; held calls are never replayed, and a worker agent's call is refused with 15 seconds to wait",
    refusal: "busy",
    overridable: true
  },
  "execution.company.idle": {
    kind: "operating",
    default: 120000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Release after no active tier 2 documents and no in-flight work, from the last document letting go or page work settling; worker agents' calls never touch it",
    refusal: null,
    overridable: true
  },
  "execution.company.smallIdle": {
    kind: "operating",
    default: 120000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "execution.company.idle on a small box, which only a one-member company runs on; worker agents' calls never touch it",
    refusal: null,
    overridable: true
  },
  "execution.company.agentIdle": {
    kind: "operating",
    default: 60000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Release after a worker agent's last call settles, nested work and cleanup included, on a clock of its own; release waits for this and execution.company.idle both",
    refusal: null,
    overridable: true
  },
  "execution.prewarm.window": {
    kind: "operating",
    default: 180000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Time a member's portal view holds their company task and likeliest tier 2 versions warm before an open; a task nobody used meanwhile is released at the next pass",
    refusal: null,
    overridable: true
  },
  "execution.document.idle": {
    kind: "operating",
    default: 180000,
    unit: "milliseconds",
    scope: "company",
    measure:
      "Time a connected tier 2 document goes without activity before it lets go of its company task and version process",
    refusal: null,
    overridable: true
  },
  "execution.deploy.drain": {
    kind: "operating",
    default: 90000,
    unit: "milliseconds",
    scope: "host",
    measure: "Deployment deregistration delay",
    refusal: null,
    overridable: false
  },
  "execution.endpoint.lifetime": {
    kind: "operating",
    default: 60000,
    unit: "milliseconds",
    scope: "host",
    measure:
      "Reuse of an ECS task's resolved address by a host of the task's release; a failed call forgets it sooner",
    refusal: null,
    overridable: false
  },
  "files.handle.length": {
    kind: "contract",
    default: 57,
    unit: "characters",
    scope: "viewer",
    measure: "Fixed authorised handle size; included in page and result bounds",
    refusal: null,
    overridable: false
  },
  "files.stage.bytes": {
    kind: "contract",
    default: 20971520,
    unit: "bytes",
    scope: "viewer",
    measure: "Bytes per staged upload",
    refusal: "too_large",
    overridable: false
  },
  "files.stage.count": {
    kind: "contract",
    default: 16,
    unit: "stages",
    scope: "viewer",
    measure: "Outstanding stages per viewer per patch",
    refusal: "limit_exceeded",
    overridable: false
  },
  "files.stage.viewerBytes": {
    kind: "contract",
    default: 104857600,
    unit: "bytes",
    scope: "viewer",
    measure: "Outstanding staged bytes per viewer per patch",
    refusal: "limit_exceeded",
    overridable: false
  },
  "files.stage.companyBytes": {
    kind: "operating",
    default: 1073741824,
    unit: "bytes",
    scope: "company",
    measure: "Outstanding staged bytes per company",
    refusal: "limit_exceeded",
    overridable: true
  },
  "files.stage.lifetime": {
    kind: "contract",
    default: 3600000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Unadopted stage lifetime before sweep",
    refusal: "not_found",
    overridable: false
  },
  "download.bytes": {
    kind: "contract",
    default: 20971520,
    unit: "bytes",
    scope: "viewer",
    measure: "Generated-file download encoded bytes held by shell",
    refusal: "too_large",
    overridable: false
  },
  "csv.characters": {
    kind: "contract",
    default: 10000000,
    unit: "characters",
    scope: "viewer",
    measure: "Decoded CSV input characters, enforced while parsing",
    refusal: "limit_exceeded",
    overridable: false
  },
  "csv.cells": {
    kind: "contract",
    default: 1000000,
    unit: "cells",
    scope: "viewer",
    measure: "CSV input cells, enforced while parsing",
    refusal: "limit_exceeded",
    overridable: false
  },
  "members.page": {
    kind: "contract",
    default: 50,
    unit: "members",
    scope: "viewer",
    measure: "Candidate list and prefix search page size",
    refusal: null,
    overridable: false
  },
  "members.getMany": {
    kind: "contract",
    default: 1000,
    unit: "ids",
    scope: "viewer",
    measure: "Member ids per getMany call",
    refusal: "limit_exceeded",
    overridable: false
  },
  "subscriptions.document": {
    kind: "contract",
    default: 64,
    unit: "subscriptions",
    scope: "viewer",
    measure: "Subscriptions per document",
    refusal: "limit_exceeded",
    overridable: false
  },
  "subscriptions.patch": {
    kind: "operating",
    default: 256,
    unit: "subscriptions",
    scope: "patch",
    measure: "Subscriptions per patch",
    refusal: "limit_exceeded",
    overridable: true
  },
  "subscriptions.company": {
    kind: "operating",
    default: 1024,
    unit: "subscriptions",
    scope: "company",
    measure: "Subscriptions per company",
    refusal: "limit_exceeded",
    overridable: true
  },
  "stream.documents": {
    kind: "contract",
    default: 8,
    unit: "documents",
    scope: "viewer",
    measure: "Connected documents per viewer per patch",
    refusal: "limit_exceeded",
    overridable: false
  },
  "subscriptions.snapshot.bytes": {
    kind: "contract",
    default: 8388608,
    unit: "bytes",
    scope: "viewer",
    measure: "Snapshot result; frame held-byte cap still applies",
    refusal: "too_large",
    overridable: false
  },
  "stream.buffer.bytes": {
    kind: "operating",
    default: 16777216,
    unit: "bytes",
    scope: "viewer",
    measure: "Stream output buffer; slow consumers close and resume by revision",
    refusal: null,
    overridable: true
  },
  "subscriptions.deltas.buffer": {
    kind: "contract",
    default: 64,
    unit: "deltas",
    scope: "viewer",
    measure: "Out-of-order stream deltas before resync_required",
    refusal: null,
    overridable: false
  },
  "subscriptions.deltas.gap": {
    kind: "contract",
    default: 5000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Open sequence gap before resync_required",
    refusal: null,
    overridable: false
  },
  "subscriptions.reconcile.interval": {
    kind: "operating",
    default: 30000,
    unit: "milliseconds",
    scope: "host",
    measure: "Reconcile durable revisions and document authority",
    refusal: null,
    overridable: false
  },
  "stream.hidden.suspend": {
    kind: "contract",
    default: 30000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Hidden document delay before suspension",
    refusal: null,
    overridable: false
  },
  "stream.remount.grace": {
    kind: "contract",
    default: 1000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Document remount grace",
    refusal: null,
    overridable: false
  },
  "look.bytes": {
    kind: "contract",
    default: 524288,
    unit: "bytes",
    scope: "company",
    measure:
      "Published bytes of a look revision's files, embedded fonts included; look publish refuses invalid_look",
    refusal: null,
    overridable: false
  },
  "look.brief.bytes": {
    kind: "contract",
    default: 32768,
    unit: "bytes",
    scope: "company",
    measure: "A look revision's LOOK.md; look publish refuses invalid_look",
    refusal: null,
    overridable: false
  },
  "publish.repo.bytes": {
    kind: "contract",
    default: 10485760,
    unit: "bytes",
    scope: "patch",
    measure:
      "File bytes in one version's repo snapshot, before base64; the CLI and publish both refuse more",
    refusal: "too_large",
    overridable: false
  },
  "publish.repo.files": {
    kind: "contract",
    default: 2000,
    unit: "files",
    scope: "patch",
    measure: "Files in one version's repo snapshot; the CLI and publish both refuse more",
    refusal: "too_large",
    overridable: false
  },
  "invites.batch": {
    kind: "contract",
    default: 50,
    unit: "addresses",
    scope: "company",
    measure: "Addresses in one invite from People; more are refused before any email goes out",
    refusal: null,
    overridable: false
  },
  "oauth.clientDocuments.perMinute": {
    kind: "operating",
    default: 30,
    unit: "starts/minute",
    scope: "host",
    measure:
      "Client metadata document fetches started per host replica, every start counted. One fetch per URL is in flight at a time, and loads of that URL while it runs share its answer",
    refusal: "rate_limited",
    overridable: false
  },
  "oauth.clientDocuments.entries": {
    kind: "operating",
    default: 256,
    unit: "documents",
    scope: "host",
    measure:
      "Accepted client metadata documents kept in memory per host replica, least recently used evicted first; a refusal or failed fetch is never kept",
    refusal: null,
    overridable: false
  },
  "oauth.clientDocuments.lifetime": {
    kind: "operating",
    default: 3600000,
    unit: "milliseconds",
    scope: "host",
    measure:
      "Longest a client metadata document is kept, counted from its request; a shorter max-age or Expires is honoured, its Age counts against the time kept, and no-store or no-cache keeps nothing",
    refusal: null,
    overridable: false
  },
  "oauth.consent.perMinute": {
    kind: "operating",
    default: 10,
    unit: "attempts/minute",
    scope: "host",
    measure:
      "Consent page loads and answers per source address per host replica, counted once the person is signed in; past it the page answers 429",
    refusal: "rate_limited",
    overridable: false
  },
  "oauth.token.failures.perMinute": {
    kind: "operating",
    default: 60,
    unit: "attempts/minute",
    scope: "host",
    measure:
      "Failed token endpoint attempts per source address per host replica, counted after each fails; a failure past it is answered 429, and an exchange or refresh that succeeds is never refused",
    refusal: "rate_limited",
    overridable: false
  },
  "oauth.token.rotations.perMinute": {
    kind: "operating",
    default: 10,
    unit: "attempts/minute",
    scope: "viewer",
    measure:
      "Refresh token rotations per agent connection per host replica: refreshes that present the connection's current refresh token. A retry within its minute is not one",
    refusal: "rate_limited",
    overridable: false
  },
  "oauth.browserSignIn.perMinute": {
    kind: "operating",
    default: 30,
    unit: "sign-ins/minute",
    scope: "host",
    measure:
      "Browser sign-ins the desktop client's code exchanges mint per host replica, every person together; past it the exchange still connects and says the window wasn't signed in",
    refusal: "rate_limited",
    overridable: false
  },
  "mcp.requests.perMinute": {
    kind: "operating",
    default: 600,
    unit: "requests/minute",
    scope: "viewer",
    measure:
      "Patchy MCP requests per person across their agent connections per host replica, catalogue calls included. The bucket holds a minute's worth and refills over the minute; past it a tool call is refused in its result and any other request is answered 429",
    refusal: "rate_limited",
    overridable: true
  },
  "mcp.calls.perMinute": {
    kind: "operating",
    default: 300,
    unit: "calls/minute",
    scope: "viewer",
    measure:
      "Patchy MCP `read_patch` and `change_patch` calls per person per patch across their agent connections per host replica, beside the page's own `runtime.calls.perMinute`; past it a call is refused in its result",
    refusal: "rate_limited",
    overridable: true
  },
  "mcp.inFlight": {
    kind: "operating",
    default: 16,
    unit: "calls",
    scope: "viewer",
    measure:
      "Patchy MCP `read_patch` and `change_patch` calls in flight per person across their agent connections per host replica. An admitted call holds its slot until its work settles, its wait for the company's server included and after its client goes away",
    refusal: "busy",
    overridable: true
  },
  "mcp.bearer.failures.perMinute": {
    kind: "operating",
    default: 60,
    unit: "attempts/minute",
    scope: "host",
    measure:
      "Patchy MCP requests with no token or a bad one per source address per host replica, counted after each check fails; a failure past it is answered 429, and a request whose token checks is never refused",
    refusal: "rate_limited",
    overridable: false
  },
  "mcp.body.bytes": {
    kind: "contract",
    default: 1114112,
    unit: "bytes",
    scope: "viewer",
    measure:
      "One Patchy MCP request body: the tier 2 argument cap plus 64 KiB of envelope. A larger one is answered 413 before it is parsed",
    refusal: "too_large",
    overridable: false
  },
  "feedback.sends.perMinute": {
    kind: "operating",
    default: 10,
    unit: "sends/minute",
    scope: "viewer",
    measure:
      "Requests and feedback one person sends per host replica, both kinds and every surface together; linking, unlinking, listing and withdrawing spend none",
    refusal: "rate_limited",
    overridable: false
  },
  "brain.saves.perMinute": {
    kind: "operating",
    default: 120,
    unit: "saves/minute",
    scope: "viewer",
    measure:
      "Notes one person's agents save, change, move, remove or bring back per host replica; searching spends none",
    refusal: "rate_limited",
    overridable: false
  },
  "brain.removals.perHour": {
    kind: "operating",
    default: 30,
    unit: "notes/hour",
    scope: "viewer",
    measure:
      "Notes one person's agents remove or give another audience per host replica, so a runaway agent can't empty the Brain",
    refusal: "rate_limited",
    overridable: false
  },
  "brain.notes": {
    kind: "operating",
    default: 10000,
    unit: "notes",
    scope: "company",
    measure:
      "Notes a company keeps, removed ones aside; notes saved at the same moment can pass it by a few",
    refusal: "limit_exceeded",
    overridable: true
  },
  "rate.protectedApi.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 60,
    unit: "attempts/minute",
    scope: "host",
    measure: "Protected API attempts per source address",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.deviceLogin.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 5,
    unit: "attempts/minute",
    scope: "host",
    measure: "Device login starts per source address",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.patchCreate.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 10,
    unit: "attempts/minute",
    scope: "viewer",
    measure: "Patch creates per machine token; deployment-wide configuration",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.publish.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 20,
    unit: "attempts/minute",
    scope: "viewer",
    measure:
      "New publish attempts per machine token after replay lookup; deployment-wide configuration",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.setupLine.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 10,
    unit: "attempts/minute",
    scope: "viewer",
    measure: "New setup lines per user from the Final step panel; deployment-wide configuration",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.setupPickup.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 30,
    unit: "attempts/minute",
    scope: "host",
    measure:
      "llms.txt fetches carrying a setup line per source address per host replica; past it the page is the plain one",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.deviceLookup.perMinute": {
    kind: "operating",
    configuration: "legacy",
    default: 10,
    unit: "attempts/minute",
    scope: "viewer",
    measure: "Device login lookups per user; deployment-wide configuration",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.devicePoll.attempts": {
    kind: "operating",
    configuration: "legacy",
    default: 1,
    unit: "attempts/window",
    scope: "viewer",
    measure: "Device login polls per device code",
    refusal: "rate_limited",
    overridable: false
  },
  "rate.devicePoll.window": {
    kind: "operating",
    configuration: "legacy",
    default: 5000,
    unit: "milliseconds",
    scope: "viewer",
    measure: "Device login poll fixed window",
    refusal: null,
    overridable: false
  },
  "rate.trackedKeys": {
    kind: "operating",
    configuration: "legacy",
    default: 10000,
    unit: "keys",
    scope: "host",
    measure: "In-memory limiter key capacity; new keys fail closed when full",
    refusal: "rate_limited",
    overridable: false
  }
} as const satisfies Readonly<Record<string, LimitDefinition>>;

export type LimitId = keyof typeof registry;
export type OperatingLimitId = {
  [Id in LimitId]: (typeof registry)[Id]["kind"] extends "operating" ? Id : never;
}[LimitId];
export type ContractLimitId = Exclude<LimitId, OperatingLimitId>;
