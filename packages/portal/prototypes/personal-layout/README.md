# Personal Patchy layout · hands-on throwaway prototype

Follow-up [#1711](https://github.com/allisonmahmood/patchy-cloud/issues/1711) builds on PR #1710.
Run `pnpm prototype:layout`, then open http://127.0.0.1:8171. The file still works directly.
No production routes or APIs are involved.

The bottom switcher previews Standard, Compact, Split and Daily work on this same
page, with shareable `?variant=compact|split|daily|standard` links. Apply removes
the preview parameter so reload opens the saved workspace. Discard and Restore
also clear it. Technical controls live in the collapsed Inspect panel.

Prepared proposals in `proposals/` freeze the four designs before a further
component update. They are directly importable into a fresh Release 1 fixture;
for a changed saved revision/release, download current context and adjust the
envelope before previewing. The switcher constructs a proposal using the current
revision and contract without asking the reviewer to edit JSON.

The small extension adds `catalog: split`, optional `density: compact`, and
optional `featuredGroup` naming an existing group. Split changes section geometry;
featuredGroup puts that group above the full catalog. Both use the same row and
action renderer. A patch may appear twice, with section-scoped DOM ids but one
pin state. Daily work deliberately mixes Invoice follow-up (Tool) and Field notes
(Page). Groups and the full catalog share search. Old proposals remain readable.

This does not support arbitrary markup, nested layouts, arbitrary CSS or
independent positioning of every element. It tests bounded composition through
maintained units. No winner or production design has been selected.

For [#1709](https://github.com/allisonmahmood/patchy-cloud/issues/1709), under PRD
[#1552](https://github.com/allisonmahmood/patchy-cloud/issues/1552). Open
[index.html](./index.html) directly in a browser: no install, server or network is
needed. Download the HTML file from the PR branch to review it independently.
This is a composition/state experiment, not a production customization system.

It extends the earlier uncommitted `prototype/personal-patchy-layout` artifact
inspected at `5f316063`. It retains the fictional catalog, placement choices,
group rules, preview/apply/reset and restrained paper/ink visual language. The
composition and proposal lifecycle are extended here; the old trial skill is
not treated as validated. Agent comparison belongs to #1554.

## Update after the freeze

The four proposal files were committed at `2bb97d1c` before choosing the additional
update. Release 3 adds **View activity** once in the maintained row action area;
select it in Inspect after applying a Release 1 proposal, then reopen the saved
layout. It opens a labelled fictional activity dialog in every section, including
the mixed featured group. No proposal file or layout-specific action code changed.
Release 3 retains Release 2's targeted legacy Settings fallback and refuses old
proposal envelopes until an agent adapts and the person previews again.

Share and Manage also open labelled local dialogs. Pins are memory-only and
shared between repeated presentations; layouts alone persist across reloads.
Browser-local keys simulate a person within a company, without real permissions.

## Try it

The header always offers recovery, proposal import, context download, apply and
discard. The collapsed Inspect panel identifies the fixture viewer, simulated release,
saved revision, preview revision, effective placements and fallback. Expand the
state/contract panels to inspect everything the agent needs.

Expand **Guided walkthroughs**, choose a scenario and press **Start walkthrough**.
This restores standard for the selected fixture and selects Release 1. Steps are
real actions, available for free play too; follow them in order for a repeatable
run. The release selector can also be changed at any time.

1. **Move and review:** preview navigation right and search above All patches;
   combine Tools and Pages; relocate the open Settings menu. Its old home must
   be empty. Revise and discard, then preview the example with Daily work and My
   tools, apply the labelled revision, reopen (also reload the browser), restore.
2. **Release changes:** first apply a compatible customized layout. Switch to
   Release 2: Settings remains in the header, People becomes People & teams and
   its simulation mentions team management, row menus gain Copy patch link, and
   navigation on the right gains What's new. Return to Release 1; apply a layout
   with legacy Settings. Prepare another preview, switch to Release 2 and try
   Apply: it refuses the outdated contract. Discard to inspect the saved layout:
   only Settings falls back to its standard navigation location/menu. Download
   context; preview the example agent adaptation; apply after reviewing it.
3. **Invalid and recovery:** conflicting placements are refused without changing
   the design. Inject an unreadable saved design and reopen it: the whole
   workspace falls back to standard. Restore from the independent header.

At desktop and 390px phone widths, search for `Maya`, open a Tool and a Page,
close the dialog and inspect row Actions. Alex owns Invoice follow-up and
Incident review; Maya owns Renewal calendar and Field notes. Both can open/pin
all six fixture patches. Share/Manage appear only for the fixture owner; other
rows explain who manages them. Switch viewers to compare the local saved keys.
Pins toggle locally; Share/Manage, Settings destinations and navigation beyond
All patches are labelled simulations. Copy patch link copies a fictional
`northstar.example` address, or displays it when clipboard access is unavailable.

Keyboard: Tab follows DOM order (main before right navigation on desktop),
Enter/Space toggles disclosures; Down/Up enters or moves within their controls
(including when macOS Tab skips buttons), Home/End selects first/last, Escape closes Settings/row menus and
returns focus to their trigger. Dialogs use native modal focus behavior and
return focus to the opener. Moving the open Settings probe keeps its People
control focused. Phone navigation flows above main using the same DOM instance;
search and Settings stay in their chosen parent. There is no second mobile nav.

## Small composition model

`navigation`, `search`, `catalog` and `settings` each have one identity. Catalog sections may repeat a patch presentation while sharing its state. Navigation
can contain search and Settings; their alternative homes are main and its header.
Tools and Pages belong to catalog, whose row action areas are maintained by the
release. Scalar placement fields rule out duplicate parents and cycles. Unknown
fields, unsupported placements, conflicting placements and invalid groups are
rejected. Whole-design validation precedes rendering.

The pure model is in the first script; the second script owns DOM and browser
storage. Navigation, search (including its query) and Settings (including its
native open state) are instantiated once and reparented. Focus is restored after
DOM movement. Catalog rows are derived from one filtered dataset and one action
implementation for both preview and saved layouts. Combined mode has Tools
first, Pages below, alphabetical title order within each, one owner/title/
description search and group/kind filter across both, counts and per-section
empty states. All remains available. Existing groups are carried forward by
unrelated built-in proposals; explicit group editing isn't expanded here.

## Agent contract

Download **agent context** before proposing. It includes the current saved design
and revision, effective fallback, component contract and release changes,
fictional catalog and access assumptions. It can be read without UI automation.
An agent copies `saved.design`, edits only the requested fields, preserves groups
and unrelated choices, then writes a separate JSON file:

```json
{
  "id": "right-navigation",
  "revision": 1,
  "contractVersion": 1,
  "baseRevision": 0,
  "design": {
    "navigation": "right",
    "search": "main",
    "catalog": "combined",
    "settings": { "placement": "header", "menu": "standard" },
    "groups": []
  }
}
```

Use the downloaded current `contract.version` and `saved.revision`, not the
example's numbers. `sample-proposal.json` is for a fresh, unsaved Release 1 fixture.
The person selects the file and clicks Preview; they don't need to edit JSON.
An agent revision must be opened and previewed again. Import takes a detached
snapshot: editing the file or import text afterwards cannot change what Apply
saves. Apply checks the contract and base revision again, then saves exactly
that snapshot. Discard leaves the saved revision unchanged; Restore increments
it so an older proposal can't undo recovery. The demo stores separate Northstar/
Alex and Northstar/Maya keys in the separate #1711 namespace and a simulated release key. Reopen defaults to
Alex; select Maya to reopen hers. `file:` storage behavior depends on browser;
keep the file at the same path, with storage enabled.

Release 2 is intentionally a breaking contract: new proposals must use version
2, even if their requested change is otherwise compatible. Saved compatible
designs continue to render. `settings.menu: legacy` alone falls back to standard
Settings without rewriting the saved design; unreadable designs fall back in
full. Neither release switching nor reading context applies an adaptation.
Maintained navigation and row-action areas are necessary for new capabilities
to appear in moved views. Arbitrary replacement markup has no such guarantee.

## Limits and next slice

Fictional permissions and browser keys do not demonstrate live authorization,
real multi-user isolation, concurrent-tab protection or cross-device persistence.
No production API, schema, CLI/MCP change, release migration, arbitrary custom
code, theme authoring, drag-and-drop editor or plugin framework is selected here.
Storage failures are reported; recovery can still show standard in memory.
Only Settings incompatibility and whole-design corruption are exercised; this
is not a general migration engine. The prototype's standalone CSS preserves the
earlier visual language; a product implementation would use core's shared
components/tokens and the actual action/access paths.

The smallest recommended production slice, subject to visual review, is the
same bounded placements and shared All patches action areas, backed by a
person-within-company saved design and exact-revision review/apply. Keep recovery
outside it. Verify authorization against real actions before shipping. Evaluate
fresh-agent authoring with/without a skill in #1554 before choosing a skill.
Observed browser evidence and failures belong in the PR/issue, not as a second
implementation checklist here. This source is retained on a prototype branch;
it is not intended to merge a new product rendering system into main.
