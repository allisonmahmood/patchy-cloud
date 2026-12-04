# Agent-authored personal Patchy · throwaway prototype

For [#1711](https://github.com/allisonmahmood/patchy-cloud/issues/1711), under
[#1552](https://github.com/allisonmahmood/patchy-cloud/issues/1552). Continues
[#1710](https://github.com/allisonmahmood/patchy-cloud/pull/1710) in draft PR #1712.
Kept on `prototype/personal-layout-1711`, outside main and production.

Run `pnpm prototype:layout`, then open http://127.0.0.1:8171. Or open `index.html`
directly. No accounts, backend, network or AI service is required. Fictional data
and local interactions only; designs persist per fixture person in this browser.

## Ask your agent to redesign it

1. Open the workspace. **Customize Patchy with your agent** lets you describe your
   request and copy or download it with the current design and component contract.
2. Give that context to your own agent (this chat works). The agent authors a
   separate proposal, preserving unrelated choices. It returns a review link.
3. Open that link. Use the workspace while reviewing. Nothing is applied yet.
4. Ask for revisions using fresh context from the preview; it includes both the
   saved workspace and the design being reviewed. Apply the exact revision, or
   discard. Reloading a review link reopens that preview. After Apply or Discard,
   reload opens the saved design. Restore standard is always outside it.

The agent makes a review link without changing product source:

```sh
python3 packages/portal/prototypes/personal-layout/preview.py \
  --context patchy-design-context.json my-proposal.json
```

`preview.py` packages the proposal and fixture identity into the URL fragment; it
writes nothing to a server. The browser validates the contract, saved revision,
company and fixture viewer before previewing, and validates again on Apply.
A copied review link reopens the same proposal. After applying/discarding/reset,
the URL no longer reopens that proposal. Opening a stale link refuses it.
File import remains an alternative in Inspect. Humans do not need to edit JSON.

## What the agent can author

Download the current contract from the workspace rather than guessing a preset.
A proposal has `id`, positive `revision`, `contractVersion`, `baseRevision`, and
`design`. Revisions use the current saved base revision and contract version.

Design keeps navigation/search/Settings as maintained units with single homes.
`navigationOrder` optionally prioritizes stable destination ids (`home`,
`all-patches`, `your-agents`, `whats-new`, `what-you-sent`). Unlisted and future
maintained destinations remain available after them. It changes only link order.

An agent can also return a sparse change request as `#change=` plus URL-encoded
`{id, revision, changes}`. The browser replaces only the supplied top-level design
fields in its current design and immediately converts this into an identity,
contract and base-revision-bound `#proposal` snapshot. The person reviews that
snapshot; Apply still saves exactly that version. A request link is not an old
proposal being rebased: copy the resulting proposal URL for immutable review.
Opening a request in a new tab uses that browser's saved design; a same-tab hash
change can revise the current preview. No changes are applied automatically.

It also supports an optional `workspace` with a personal heading, 1–3 columns and
1–10 ordered sections. Each section has a unique slug `id`, `title`, `source`
(`all`, `Tool`, `Page`, or `group`), `presentation` (`rows`, `tiles`, `compact`),
and `span` (1..columns). A group source names an existing group. At least one
`all` section keeps the full catalog reachable. Sections stack on narrow screens.

Groups select patch IDs or match owner/kind; `owner: "$viewer"` means the current
fixture person. All sections share title/owner/description search. Every patch
presentation uses the same row/action renderer and shared pin state, with
section-specific DOM ids. Navigation, search and Settings are moved, not cloned;
query/menu state and focus survive movement. An optional theme supplies six-digit
hex colors, a sans/serif/mono font and radius 0–24. Theme values apply only inside
the workspace; review and recovery controls keep their own appearance.

Older designs without `workspace` retain the original tabs/combined/split,
featuredGroup and density behavior. `workspace` replaces that catalog arrangement;
section presentation controls density there. This is a small composition
experiment, not arbitrary HTML, CSS, scripts, nested layouts, custom components,
new capabilities or a general migration system. Explain unsupported requests.

## Examples and independent authoring probe

**Example requests** reveals a secondary floating switcher with shareable
`?variant=standard|compact|split|daily` links. The examples are data using the same
contract as an agent proposal. Trying an example preserves unrelated groups.
Standard is an explicit reset preview. The switcher reserves its own footer so
it cannot cover workspace actions. Technical inspection stays collapsed.

`agent-proposals/` contains frozen snapshots of those designs. `reading-desk.json`
is a separate authored composition (owned tools beside Pages, full catalog below)
that requires no new renderer branch. It is an authoring probe, not a request
attributed to Srikar. The actual additional user request/manual verdict remains
part of #1711. The older `proposals/` snapshots retain the earlier experiment.
An agent uses fresh context to adapt a snapshot's base revision/contract before
returning a link. The browser never silently rebases an old proposal.

## Try the same tasks in each design

Search by title and Maya, handle no results, clear. Open a Tool and Page, return.
Pin/unpin; move the presentation and check state. Open Settings, move it while
open, check its former home is empty, then close it with Escape. Inspect owner
Share/Manage dialogs. Switch to Maya in Inspect and check fixture restrictions
and independent saved layouts. Revise/discard, apply/reload, restore. Repeat on a
phone and with Tab, Enter/Space, arrows and Escape. Dialogs return focus to the
opener. Menu arrows also work when macOS Tab skips disclosure buttons.

## Simulated updates and recovery

Inspect switches releases without rewriting saved designs. Release 2 updates
People to People & teams, adds Copy patch link and What's new, and removes legacy
Settings. Only incompatible Settings falls back to its standard home/menu; the
rest of the saved design survives. An old proposal cannot apply silently. Give
current context to the agent to adapt, preview, then approve explicitly.

Release 3 adds a shared View activity simulation after the earlier `proposals/`
freeze at `2bb97d1c`. The new `agent-proposals/` designs were frozen at `50b50d71`
before choosing Release 4's **What you sent** navigation item. The four example
snapshots remain unchanged. Review later corrected reading-desk's owner rule from
Alex to `$viewer`; that is a recorded authoring correction, not a compatibility
repair caused by the navigation update. Switch to Release 4
after saving a design; the maintained navigation gains it in the chosen home.
The destination is a labelled simulation. Source order/results belong in #1712/#1711. Corrupt saved designs fall back to standard; independent recovery
also works when browser storage is unavailable.

Pins are memory-only. Share, Manage, Activity, Settings destinations and navigation
beyond All patches are labelled simulations. No real messages, access changes or
production patches are touched. Browser keys do not prove real authorization,
account/cross-device persistence or concurrent-tab isolation. Production adoption
would require real Patchy components/actions and access checks. No design winner
or production implementation mechanism has been selected. #1554's dedicated-skill
comparison remains separate.
