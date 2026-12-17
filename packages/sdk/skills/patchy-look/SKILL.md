---
name: patchy-look
description: Style a page in the company look, the default for the company's tools, or deliberately away from it when the person asks for a different style.
---

# The company look

<!-- look-state -->

## Which style wins

Style by the first of these that applies:

1. What the person asked for in this conversation.
2. This patch's own style: the CSS already in the repo.
3. The company look.
4. The Patchy look, when the company has none.

Follow a request for something else, such as a Halloween page or a page for a client, without
questioning it: override the look with your own CSS, or remove the import when nothing of it
should remain. Say once that the page doesn't use the company look; don't ask permission.

The look is the company's, not this patch's. Never run `patchy look publish` or
`patchy look restore` while building a patch; only an explicit request to change the company
look does. When the person wants the look itself changed, tell them it belongs to the company
and that changing it is its own request, which only an admin can carry out.

## Using it

- `patchy/_generated/look.css` sets the tokens below and styles plain elements (body,
  headings, links, tables, buttons and inputs) inside `@layer look`. Read it before styling, so
  you build on those element styles instead of restyling them. Each property an element rule
  sets holds until your CSS sets that property on the element itself; a value on its parent
  doesn't reach it. In the Patchy look:
  - `button` sets a text colour, so a button your CSS gives a light or transparent background
    keeps that colour unless your CSS sets `color` as well.
  - `h1` to `h4` set `color: var(--look-fg)`, so a heading inside a header or card your CSS
    makes dark stays dark on dark.
  - `p` sets `max-width: 70ch` with no side margins, so in a wider column a paragraph sits at
    the left, and `text-align: center` centres its text inside those 70ch, not in the column.
- The look styles an invalid field by `aria-invalid="true"` and a disabled one by `disabled`.
  `reportValidity()` sets no `aria-invalid`, so give a field that fails, by its own constraints
  or an error about its value, `aria-invalid="true"`, and clear it when the value changes. Bare
  `:invalid` already matches an empty required field before anyone types, so it isn't the hook.
- A page uses the look by importing that file. A new repo's `src/main.tsx` imports it; the
  build inlines it, fonts included, so the published page carries it in its own bytes. A page that doesn't import it keeps its own style
  (rule 2); add the import when the person asks for the company look.
- A new repo's `src/styles.css`, loaded after the look, starts with one `main` rule: the
  starter's layout. It is scaffolding, not this patch's style, so adapt it to the brief's layout
  when you build the page. Other CSS in that file is the patch's own style (rule 2).
- Write your CSS outside any layer. Unlayered CSS always beats `@layer look`, whatever its
  specificity.
- Use the tokens for every colour, font, radius and gap they cover, so the patch follows when
  the company changes its look. Derive tints from them, for example
  `color-mix(in srgb, var(--look-accent) 12%, var(--look-bg))`, instead of new hex values.
- Lift the brief's component recipes rather than inventing new ones. Names and copy in its
  sample markup are placeholders: the company's own name is `company.name` on `patchy.me()`
  and on a handler's `ctx.viewer`.
- `patchy/_generated/logo.svg`, when it exists, is the company's mark. Refer to it by path and
  the build embeds it: `import logo from "../patchy/_generated/logo.svg";`. Remove the
  reference if a later look has no logo.
- `patchy refresh` and a new `patchy dev` start rewrite `patchy/_generated/` to the company's
  current look; a `patchy dev` that joins a running session doesn't, so refresh to bring a new
  look into it. Put every change in your own CSS.

## The patch icon

On a new patch, choose one object that says what the tool does. Try a receipt for
expenses or a target for sales. Set `"icon": { "glyph": "receipt", "tint": "mint" }`
in `patchy.json`. Patchy draws the tile, edge and dark ink in the sidebar and tab.
Keep an existing icon unless asked to change it. When nothing fits, omit the
field and Patchy picks an icon automatically.

- Available glyphs are <!-- icon-glyphs -->.
- Optional tints are <!-- icon-tints -->. For a company color, choose a light
  shade from the brief below or lighten its accent. Use an opaque `#RRGGBB`
  with at least 4.5:1 contrast against `#12110f`.

Draw an original only when the shape is distinctive at 16 px. Match the brief's
corners and proportions. Fill about 20 units of a 24×24 grid with one solid
silhouette. Leave at least 2.5 units between details. Skip lettering, gradients,
the company logo and tile backgrounds. A luggage tag might use this drawing.

```json
{ "icon": { "path": "M2 2H13L23 12L12 23L2 13Z", "cutout": "M7 7h1", "tint": "#c7e9ef" } }
```

`path` is filled with the even-odd rule. An optional `cutout` draws a round
2.4-unit line in the tile color. Supply only SVG path data, each starting with
`M` or `m`, on one line of up to 1,024 characters. No markup or external files.
A fresh `pnpm patchy dev` start previews the repo icon in the tab.
`pnpm patchy publish --dry-run` checks the drawing and tint.

## The tokens

| Token                 | Holds                                                                     |
| --------------------- | ------------------------------------------------------------------------- |
| `--look-bg`           | The page ground.                                                          |
| `--look-surface`      | A second ground, such as a card or panel, carrying the same text colours. |
| `--look-fg`           | Body text.                                                                |
| `--look-muted`        | Secondary text: captions, meta, placeholders.                             |
| `--look-link`         | Link text.                                                                |
| `--look-success`      | Success text; tint it with `color-mix()` for fills.                       |
| `--look-warning`      | Warning text, likewise.                                                   |
| `--look-danger`       | Destructive actions and errors, likewise.                                 |
| `--look-accent`       | The principal brand emphasis fill. Not necessarily the primary button.    |
| `--look-accent-fg`    | Text and icons on the accent.                                             |
| `--look-border`       | Decorative separators and frames.                                         |
| `--look-font-body`    | The body font stack.                                                      |
| `--look-font-display` | The heading font stack.                                                   |
| `--look-radius`       | The most common corner radius.                                            |
| `--look-space`        | The reference gap, nominally 8px.                                         |

Every text colour reads at 4.5:1 on both grounds, and accent-fg on the accent. Pending and
other neutral states use fg or muted. Space in multiples of `--look-space`: half between a
label and its field, one between related controls, three for panel padding.

## The brief

<!-- look-brief -->
