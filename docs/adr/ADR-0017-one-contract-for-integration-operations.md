# ADR-0017 — One contract for integration operations

An integration is a table of operations and one way to hold its connection. The wire rows in `@patchy/api` declare the operation, input, guest and result codecs, argument limit and read or write access. The runnable rows in `@patchy/integrations` provide an implementation and a Recent calls description for every wire row. A write row must also provide a dev simulation that receives the snapshot and input without a sender. Pidgeon keeps its public read and write operations, inner action result codecs, draft ledger and budget.

## Admission and execution

The published door resolves the declared alias, checks the viewer is the principal and the owner can use the connection, sets a deadline and supplies a caller recheck. The dev door admits the machine token, person, company and connection access and supplies its own recheck. Each door preserves its own caller refusals.

Once the door admits a call, `Call.run` follows this order:

1. Run the row's snapshot-free check, before anything can refuse the call. Load the connection without secrets and plan against the declaration's revision when the operation requires it.
2. Hold a place keyed by the current connection. Request APIs share a slot helper. IMAP and Postgres use their existing session pools and may repeat admission where the pools already recheck.
3. After the wait, recheck the caller and reload the connection. Verify the integration, handle, target, place and connected status.
4. For a write, check that the current connection allows writes.
5. Provide credentials lazily and memoize decryption for this admission. A pool decrypts only when it needs to open a session.
6. Run provider-specific preflights, mark the real write at dispatch with `once`, run the operation and encode its result.

Lowering a connection's access applies at the check after the wait for a place; a call already past that check finishes.

## Refusals and outcomes

Patchy-owned access refusals use `access_denied` with a `details.reason` of `read_only_action`, `read_only_connection`, `connection_paused`, `connection_removed` or `owner_cannot_use`. The message tells the caller who can fix it. The one exception is a declaration that names a snapshot revision its connection never had: it stays `access_denied` with no reason, as before this contract, and its message says to run `patchy refresh`. A changed target or place uses `source_unavailable` with reason `connection_changed`. Provider refusals and the dev door's machine-token refusals keep their own codes.

Every failed write reply carries `details.applied`. It is `false` before dispatch or after a definite provider refusal, and `"unknown"` after dispatch when Patchy cannot deliver a usable result. An earlier attempt that may have sent makes uncertainty sticky, including when a Pidgeon draft is recovered, and from the start of a call whose draft key's row shows that attempt or another attempt holding the row under a live claim, so a later refusal such as a paused connection is `"unknown"` too. A call is unresolved while it looks that attempt up in the ledger: until the lookup answers, every failure is `"unknown"`, so a lookup that fails, is cut off, or whose action ends meanwhile can't rule that attempt out. Earlier attempts count only for refusals made inside the call envelope. The door's viewer, declaration and owner refusals before the envelope, and the gateway's refusals before the handler, describe only the current call. Patchy does not retry a write itself. The gateway stamps failures it produces from that dispatch state, and the callback listener stamps its pre-gateway refusals as `false`. The supervisor and loader stamp their own failures as `false` before forwarding and `"unknown"` when they lose the result after forwarding. The loader treats an unstamped failed write reply after forwarding as uncertain. A lost reply does not overwrite an outcome the gateway already recorded.

Every failed integration read is Failed in the call log, however it ended. Reads do not mark their action as having started an effect: an action's end cancels its reads but never waits for them. IMAP attachment staging is the exception. It creates a temporary Patchy upload, so it is tracked as an effect like a write, and staging cut off after it started is Unknown. Rows abandoned while pending still age to Unknown. Model calls keep their admission, permits, deadline and settlement under ADR-0016.

## Recent calls and dev

Recent calls is for admins and limited to patches they can open. It may show names and IDs, and email subjects and recipients. The existing Postgres and PostHog query text may be shown without parameters. Bodies, property values, filter values, search text and credentials stay out. Check each display part independently so an invalid label does not hide a valid row ID. Store the parts with a format marker and continue reading older rows. Journal refusals once the connection is known. Emit one integration wide event per call with operation, access, door, wait, outcome and applied state, without arguments or identifying display details, recording the reply the caller receives. A marked write the callback listener refuses before its capability resolves is counted with no company. Two calls go uncounted: a read the callback listener refuses before it knows the operation, and a call cancelled before its own fiber starts.

Dev reads use fixtures or opt in to the live machine-token door, with the relevant revision where required. IMAP attachment download keeps its separate byte route. The dev write path checks the alias, viewer and snapshot access, then simulates locally and records a dev log entry. `patchy dev` regenerates on startup, so simulated writes use the connection access as of that startup. Only reads may run live. See [ADR-0013](ADR-0013-dev-bindings-per-integration.md).

## Replace key

Notion and Attio replacements must point at the same workspace. Compare discovery with the current snapshot and name missing data sources, objects or lists and the live declaring patches that might be affected. Replace anyway uses a short-lived seal bound to the connection, its credential revision, and the missing IDs the admin confirmed. Rediscover on submit and ask again if more is missing. Cancel preserves the old key, and an expired seal requires entering the key again. Integrations without reach declarations keep their current replacement rule.

## Considered options

- An extra write check before dispatch, or fencing a downgrade between the access check and decryption, would create a second cutoff. The after-wait check defines the cutoff even when provider preflights take time.
- A separate permission probe would duplicate the provider's decision. The actual request supplies the provider's refusal.
- A request without the caller's deadline could outlast its action. Keep the gateway deadline and pass the remaining deadline to the send.
- A successful replacement advances the credential revision, which prevents another submit from saving the same confirmation again. Refresh can advance the metadata revision while a confirmation is open. Rediscovery compares with the latest snapshot before saving.

## One integration membership list

`scripts/integration-manifest.mjs` is the ordered membership list. `scripts/generate-integration-catalogs.mjs` reads it and the wire tables, and writes one catalog per boundary: the API's schemas and its wires, apart because wire rows depend on shared API schemas; the store's schemas and policy, apart because `ConnectionStore` imports them; everything else the server composes (lifecycles, handlers, dev reads, pages, capabilities and SDK generation); the provider and dev exports; the shared test layers; the CLI; the config helpers; the guest clients; `patchy dev`'s handlers; and the plain literals the packed SDK keeps of integrations (names, operations, access reasons and error details), since it can't import `@patchy/api`. Catalogs hold imports, exports and dispatch; provider algorithms stay in provider files. `pnpm integrations:generate` refreshes them and `pnpm integrations:check` rejects stale output. Build, typecheck, test preparation and dev use the same generator.

API, shell, config and guest imports never reach provider services; a runtime registry importing every provider would break that boundary. Concrete catalogs spare callers one deeply inferred registry. Compatibility ranks on manifest entries keep the different historical orders of released schema unions and metadata fields.

An integration owns its files, by name: `packages/api/src/<name>.ts` (its wire table) and `<name>Snapshot.ts`; `packages/integrations/src/<name>/` with `index.ts`, `Source.ts`, `Operations.ts` (its handlers, dev reads and `devHandlers`), `Generate.ts`, `Registration.ts`, `Lifecycle.ts`, `Page.ts` and `Capability.ts`; `packages/patchy/src/<name>.ts` (its client), `<name>Cli.ts` and `<name>Details.ts`; its skill; and its scenario seed, `scripts/dev/src/providers/<name>.ts`. Then it adds one manifest entry and its Source layer in the server. An integration keeps its name for good, since sealed credentials are bound to it and published versions declare it and call operations under it; one people know by another gets the entry's `called`, as `imap` is `email`, which is what pages, the CLI and messages show, and both are taken when typed (`packages/api/src/integrationName.ts`). Manifest flags cover the few differences: a lifecycle that is `SimpleLifecycle` over its Source, the shared connection client, a label that isn't its wire table's, its own test layer, and the released schema shapes Postgres, PostHog and IMAP keep. A module with a missing or mistyped export fails where a generated catalog names it.

Each provider owns its display and snapshot schemas, its one `target` (what a connection points at, for rotate and for a call that waited), discovery limit, connection lifecycle, page descriptions, generation, client and dev behavior. `stored()` supplies a registration's shared defaults, `Lifecycle.narrowed` adapts a lifecycle written for one integration's connections, and shared persistence keeps transactions, locks, encryption storage and revisions. Provider lifecycles keep their existing draft, mailbox, workspace and installation rules. Models remains separately composed: role kinds, provider availability, admission and settlement stay its own, and `patchy add` still excludes model roles.

There is no wire, CLI or migration change. Guest construction uses a keyed alias map, which a CLI hands only to the builder child of its own release: refresh runs another release's child only to inspect, which carries no aliases.

The registration proof writes a provider defined only in a test into a copy of the workspace, typechecks it there with the catalogs that list it, and exercises the production declaration, generation, publication, call, dev and page consumers, with its guest built from the same entry a publish builds. Removing Notion's manifest entry and its own files leaves the packages that list integrations compiling. Browser bundle dependency checks enforce the service-free boundary, while wire goldens keep the released schema shapes.

## Rollout

- [#1564](https://github.com/allisonmahmood/patchy-cloud/issues/1564) records the contract, adds handler metadata and changes read settlement.
- [#1565](https://github.com/allisonmahmood/patchy-cloud/issues/1565) introduces the wire tables and derives operation lists and dev reads.
- [#1566](https://github.com/allisonmahmood/patchy-cloud/issues/1566) implements the call envelope, shared refusals, write outcomes, Recent calls and shared dev simulation with Pidgeon.
- [#1567](https://github.com/allisonmahmood/patchy-cloud/issues/1567) moves Attio, PostHog and GitHub onto the envelope.
- [#1568](https://github.com/allisonmahmood/patchy-cloud/issues/1568) moves IMAP and Postgres onto it with their existing pools.
- [#1569](https://github.com/allisonmahmood/patchy-cloud/issues/1569) implements connect-page refusals and Replace anyway.
- [#1570](https://github.com/allisonmahmood/patchy-cloud/issues/1570) rebuilds Notion on the contract.
- [#1571](https://github.com/allisonmahmood/patchy-cloud/issues/1571) derives the remaining registrations from one integration list.

Decided in [#1556](https://github.com/allisonmahmood/patchy-cloud/issues/1556#issuecomment-7228420066).
