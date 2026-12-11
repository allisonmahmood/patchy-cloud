# Personal workspace

The workspace is the person's own arrangement of Patchy's maintained controls,
saved for their account within one company and available across devices. Use
the CLI to read context and submit proposals; the person reviews and saves in
their signed-in browser.

1. Settle the instance and identity using the global skill's Publishing steps.
   Use the instance's installed CLI and `patchy whoami --json`. Match the person
   and company in the request before reading or proposing their workspace.
   Finish the normal login handoff if needed. Workspace commands run anywhere
   and use normal CLI instance and credential selection, independently of
   `patchy.json`.
2. Run `patchy workspace context --json`. When the handoff identifies a proposal,
   run `patchy workspace context --proposal <id> --json` instead. Read all of
   `saved`, the selected `proposal`, `interface` and `problems`. The saved
   revision, interface version and Patchy release are separate values.
3. Build a complete design using the supported `interface.schema` and
   `interface.destinations`. A selected proposal is the starting point for its
   requested revision; otherwise use the saved design, or the standard defaults
   described by the interface when `saved.design` is null. Preserve unrelated
   choices. Supported changes are navigation placement and destination order,
   search in navigation or the main area, and Settings in navigation or the
   header. All patches also supports `catalog`: `presentation` (`rows`, `grid`,
   `compact`), `priority` (up to 100 stable patch IDs), `sort` (`patch`, `opened`,
   `updated`, `visits`) and `direction` (`ascending`, `descending`). Read
   `patchy list --json` to resolve titles to IDs; ask for clarification when
   several patches fit rather than guessing. Preserve IDs from the current
   design even when they are temporarily unavailable. Patchy's controls and
   permissions remain authoritative.
4. Write a JSON file yourself with exactly `requestId`, `baseRevision` and
   `design`. Mint a fresh random request id for each new proposal (a UUID works),
   use `saved.revision` as `baseRevision`, and include the complete design. Keep
   this file until the submit result is known. The person describes the change;
   the agent prepares the JSON.
5. Run `patchy workspace propose <file> --json`. Success returns
   `{ ok: true, proposal, reviewUrl }`. Return that exact review link to the
   person with a brief explanation of the changes. They open it signed in as
   the same person and company, review the real portal, then Apply or Discard.
   Submission alone has not saved a workspace. Only their browser applies,
   discards or restores it.

For another revision, read context with the reviewed proposal's id and submit
a new file and request id. Each proposal and link names an immutable snapshot.
If saved state advanced, reconcile the requested change with the latest saved
design and revision before submitting a fresh proposal. Apply never silently
rebases. Previewing does not undo real actions performed in the portal, and
Discard only discards the proposed arrangement.

On exit 3, the submit may have succeeded. Keep the original file and request id.
After checking the instance and signed-in identity are unchanged, explicitly
retry the identical file to recover the same proposal and review link. The CLI
never retries a submit automatically. A changed design or base revision needs
a new request id; reusing one with different content is refused. Exit 1 means
repair the local input; exit 2 relays the instance's decoded refusal. Preserve
the original envelope until an unknown outcome has been resolved.

When `problems` reports an unreadable or incompatible saved design, standard
controls stay available and the context retains the raw saved bytes and revision
for repair. Inspect those bytes and the current interface, then propose a
supported complete design. The independent `/workspace` page offers recovery;
the person can explicitly Restore standard there. An incompatible proposal
cannot Apply. A failed context read is an unavailable read, not an empty saved
workspace: resolve it before proposing.

Catalog priorities order matching authorized records first; unlisted and newly
available patches follow in the selected order. Ordering is separate from pins.
Opened means this person's last open (never-opened patches follow in either
direction); Updated means the served version's publication; Visits counts
served requests across everyone. Ties use title then unique patch name.
Explicit interactive sorts temporarily replace personal ordering without
saving. New searches start A–Z; My order reapplies personal ordering to matching
results. Needs attention and Retired and deleted keep their existing A–Z order
and actions in every presentation. Personal styling is optional through `style`; read the advertised schema and the visual choices below.

Catalog `layout` optionally composes up to 12 ordered rows. Each row has
`sections` containing one full-width section, or two sections with
`widths: "equal" | "wide-left" | "wide-right"`. Phone order follows row order,
then left to right. Section IDs are stable and unique across the composition.
Keep those IDs when moving or revising a section.

Each section has `id`, `title`, `membership: { patchIds, rules }` and
`view: { presentation, priority, sort, direction }`. Resolve patch IDs with
`patchy list --json`. Each rule has `kind: "all" | "tools" | "pages"` and
optional `owner: "viewer" | { userId }`. Resolve a specific owner's identity
from discovery data. Within one rule kind and owner both match. Selected IDs
and different rules add their matches together, once per section. Rules always
use current authorized live data. For example, all your Tools plus a selected
colleague's Page can form Daily work. `viewer` means the signed-in person.

Section membership accepts up to 100 unique patch IDs and 20 rules. A section
title is 1–100 characters containing visible text. Its ID matches
`^[a-z][a-z0-9-]{0,63}$`. Keep unavailable IDs for their possible return.
A section's view uses the same presentation and ordering choices as the catalog.
Its view cannot contain another layout.

Search matches across the complete catalog and narrows each section. View full
catalog exposes patches outside selected sections. Section sort and paging are
temporary URL state and preserve other sections and action returns. New searches
start A–Z; each section's My order restores its authored order. Full-catalog
filters retain Needs attention and Retired and deleted with existing actions.
Repeated appearances share real patch state. All choices remain personal within
the company and use the same preview, Apply, revision protection and recovery.

## Personal visual choices

The optional `style` belongs to the same complete design as navigation and catalog.
A style-only revision preserves composition; a composition revision preserves style.
Use the selected proposal when revising a preview. Omit `style` only when the person
asks for standard styling. Additional font families, arbitrary CSS and per-section
styles are unsupported.

A present style contains `colors`, `typography`, `spacing` and `density`:

- `colors` supplies every semantic role advertised in context, as opaque six-digit
  hex colors. Design the palette together, including text, controls, selections,
  focus and accent labels. Light and dark palettes are supported when the complete
  combination remains readable. Standard semantic notices and brand marks retain
  maintained colors.
- `typography` supplies `bodySize` (14–18), `headingSize` (22–36), `headingWeight`
  (600 or 800) and `lineHeight` (1.4–1.7), using existing fonts.
- `spacing` is a 0.75–1.5 multiplier. `density` is `compact`, `standard` or
  `comfortable`, independent of rows/grid/compact catalog presentation. Touch
  controls and field text retain their maintained minimum sizes.

Styling follows supported shell modules across portal navigation and applies to
All patches, its sections and associated menus/dialogs. Other page bodies,
published patch contents, teammates and the company look remain unchanged.
Review and recovery retain standard appearance. Invalid combinations are refused
with field and contrast guidance; revise the proposal rather than bypassing the
validator or editing product source. Preview real actions, narrow layouts and
keyboard focus before asking the person to approve a design.
