---
name: patchy-look
description: Style a page in the company look, the default for the company's tools, or deliberately away from it when the person asks for a different style.
---

# The company look

This is the company's look, revision 1, published by Allison Mahmood: captured from patchyhq.com, the Patchy Cloud sign-in page, and the brand kit and design code in patchy-studio, patchy-web, patchy and patchy-cloud. Pages start in it, and its brief is below. Its logo is `patchy/_generated/logo.svg`.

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

# Patchy AI's look

Captured on 2026-10-13 from the sources the brand already runs on: patchyhq.com (homepage, its "Who's out" tool mockup and the beta card), the Patchy Cloud sign-in page, `patchy-studio/brand/patchy` (fonts, logo, palette), `patchy-web/src/app/globals.css`, the CRM design system in `patchy/packages/design-system`, and the Patchy Cloud shell in `patchy-cloud/packages/core`. Where they disagree, the product and the site's tool mockup win over the marketing hero.

## The read

Patchy looks like hand-cut stickers on warm paper. Friendly on the surface, serious underneath. The rule that holds it together is **quiet data, loud moments**: the working surface of a tool is calm (white, warm hairlines, pastel status fills, medium weights), and the brand shows up in a few loud places: the 2px ink frame around the tool, one blue press button, a heavy Cabinet Grotesk title, a yellow numbered marker, a patch-green "live" chip.

Three habits make it recognisable:

1. **2px ink frames with hard offset shadows.** Zero blur, offset down and right, scaled with the object: 2–3px on a button, 6px on a panel, 10px on the one hero window.
2. **Cabinet Grotesk, heavy.** 900 with slightly tight tracking for titles, 800 for buttons, 700 for labels, 500 for body.
3. **Paper and ink, with colour in small doses.** A faint 32px ink grid on cream paper, and blue, green and yellow spent on single elements, never on whole panels.

## Type

- Cabinet Grotesk for everything, embedded in `look.css` at 500, 700, 800 and 900 (Latin subset). There is no 400 or 600: ask for 600 and you get 500 or 700, so pick one of the four.
- Scale for tools: page title 2.5rem/900, section 1.6rem/900, sub-section 1.15rem/800, body 16px/500, table and control text 0.875rem, captions 0.75–0.8rem. Marketing-sized titles (clamp to 5rem) belong on landing pages only, not tools.
- Titles and section heads take `letter-spacing: -0.01em`, line-height about 1, and `text-wrap: balance`. Body takes `text-wrap: pretty`.
- Sentence case everywhere, including buttons. Uppercase only on the tiny receipt stamp style; badges stay sentence case.
- Numbers in tables and stats use `font-variant-numeric: tabular-nums`.
- Mono for commands, ids and addresses: `"JetBrains Mono", "Geist Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace`. JetBrains Mono is the brand's mono but too heavy to embed, so most viewers get their system mono. Commands sit in a dark terminal block only when they are the point (see `.terminal`); inline they sit on paper.
- **What the fallback loses:** Cabinet's squared, slightly quirky shapes (the flat-topped `t`, the wide `a`) and its 900 weight. Fallback system fonts render 900 as plain bold. Don't make up for it with size.

## Colour

- About 90% of a screen is paper (`--look-bg`), white (`--look-surface`, for anything you work on) and ink (`--look-fg`, and `--look-border`, which is the same ink).
- **Blue** (`--look-accent`, #1263e6) is the primary button, focus rings, checkboxes, today's column and selected items. One blue button per view. Never a panel or page background, never a heading colour, never a gradient.
- **Links** are the deep blue `--look-link` (#093b92), 700, underlined.
- **Patch green** (#91dd5a, the logo) means *live* and *company-shared*. It shows up on the live chip and the logo, and nowhere else. The brighter UI green #64c83f is a shadow or dot colour; as text use `--look-success` (#2f6a17).
- **Yellow** (#ffbf35) is the highlighter: numbered markers, the text selection, a single "look here" sticker. Text on yellow is always ink.
- **Red** means refused or error. As text it's `--look-danger` (#b4220f); the bright #e94b35 is reserved for a refused stamp or a dot.
- **Hairlines** are ink mixed with transparent: 9% for table rows and card edges inside a tool, 14% for header rules, 30% for input borders and dashed dividers.
- **Pastel fills** come from the site's tool mockup, and the tokens can't hold them. Use these literals in pairs: yellow `#ffe7a3` with `#6b4a00` text, green `#cdeeb8` with `#1f5d0b`, blue `#cfe2ff` with `#0b3a8f`, red `#fbdcd5` with `#8f1b0b`, neutral `#f1eee4` with `#36332d`. Every pair reaches at least 6:1.
- Secondary text that's still body copy, such as a lead paragraph, uses ink-soft `#36332d`. `--look-muted` is for meta and captions.
- **Changed for contrast:** the brand's success green #64c83f and red #e94b35 fail as text on paper, so the tokens hold their ink versions (#2f6a17 from the Patchy Cloud shell, #b4220f from the brand kit). Every token text colour passes 4.5:1 on paper and white.
- **Dropped:** the site's blue-to-green paper wash and noise overlay. They suit a landing page, not a tool. The grid stays.

## Layout

- Tools get up to 1160px of width (the site's column), centred, with 24px gutters (16px on phones). Reading columns stay at 68ch.
- **One framed window per tool.** Put the tool in a single `.window`: 2px ink frame, 16px radius and a hard ink shadow, with an `.appbar` across the top. Inside the window, everything is quiet. Sections divide with space and an `h2`, stats and tables use 1px hairlines, and nothing else gets an ink frame.
- Density is medium: rows 8–10px top and bottom, controls 40px tall, 8px between buttons, 14–16px between blocks inside the window, 32px between sections.
- Left-align everything. The primary action goes top right of the window header, in line with the title. Form actions go at the end of the form.
- Dashed or hatched frames mark the unfinished: empty states, pending requests, drop zones.
- Slight tilts (−6° to 3°) belong to stickers on landing pages and to the logo glyph. Never tilt anything in a working tool.

## Components

Lift these as they are. `look.css` already makes a plain `button` the blue primary. Add `class="button"` for the press, and add a variant class for the other kinds.

```css
/* Press: a hard ink shadow that the button sinks into. */
.button { box-shadow: 3px 3px 0 var(--look-border); transition: transform 120ms ease-out, box-shadow 120ms ease-out; }
.button:hover:not(:disabled) { transform: translate(1px, 1px); box-shadow: 2px 2px 0 var(--look-border); }
.button:active:not(:disabled) { transform: translate(3px, 3px); box-shadow: none; }
.button:disabled { box-shadow: none; }

/* Secondary: white in the ink frame. Quiet: no frame, for row and toolbar actions. */
.button-secondary { background: var(--look-surface); color: var(--look-fg); }
.button-secondary:hover:not(:disabled) { background: color-mix(in srgb, var(--look-fg) 5%, var(--look-surface)); }
.button-quiet { border-color: transparent; background: transparent; color: var(--look-fg); box-shadow: none; }
.button-quiet:hover:not(:disabled) { transform: none; box-shadow: none; background: color-mix(in srgb, var(--look-fg) 6%, transparent); }
/* Danger: solid red in the ink frame, only on the confirm step of a destructive action. */
.button-danger { background: var(--look-danger); color: var(--look-accent-fg); }
.button-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--look-danger), black 14%); }
.button-sm { min-height: 32px; padding: 0 12px; font-size: 0.8rem; border-radius: 6px; }
.button-sm.button { box-shadow: 2px 2px 0 var(--look-border); }

/* Window: the one loud frame per tool, with its app bar. */
.window { overflow: hidden; border: 2px solid var(--look-border); border-radius: 16px; background: var(--look-surface); box-shadow: 8px 8px 0 var(--look-border); }
.appbar { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid color-mix(in srgb, var(--look-border) 9%, transparent); font-size: 0.8rem; font-weight: 700; }
.appbar img { height: 22px; width: auto; }
.appbar .crumb { color: var(--look-muted); font-weight: 500; }
.appbar .version { margin-left: auto; }
.window-body { padding: 20px 24px 18px; }
.window-head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-bottom: 16px; }
.window-head h1 { margin: 0; font-size: 1.6rem; }
.window-head .button { margin-left: auto; }
.window-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; margin-top: 14px; color: var(--look-muted); font-size: 0.75rem; }

/* Badge: a soft pastel pill, no frame. One per state; neutral by default. */
.badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; background: #f1eee4; color: #36332d; font-size: 0.75rem; font-weight: 700; line-height: 1.4; white-space: nowrap; }
.badge-success { background: #cdeeb8; color: #1f5d0b; }
.badge-warning { background: #ffe7a3; color: #6b4a00; }
.badge-info { background: #cfe2ff; color: #0b3a8f; }
.badge-danger { background: #fbdcd5; color: #8f1b0b; }
.badge-pending { background: repeating-linear-gradient(135deg, var(--look-surface) 0 5px, #f1eee4 5px 10px); border: 1.5px dashed color-mix(in srgb, var(--look-border) 30%, transparent); color: #36332d; }
/* Live: the one place patch green goes. Ink frame, because it's a loud moment. */
.badge-live { border: 1.5px solid var(--look-border); background: #91dd5a; color: var(--look-fg); }

/* Marker: the yellow numbered sticker for steps and callouts. */
.marker { display: inline-grid; place-items: center; flex: none; width: 24px; height: 24px; border: 2px solid var(--look-border); border-radius: 999px; background: #ffbf35; color: var(--look-fg); box-shadow: 2px 2px 0 var(--look-border); font-size: 0.75rem; font-weight: 900; line-height: 1; }

/* Segmented filter: ink fill marks the selected item. */
.segmented { display: inline-flex; gap: 2px; padding: 3px; border: 1.5px solid color-mix(in srgb, var(--look-border) 30%, transparent); border-radius: 999px; background: var(--look-surface); }
.segmented a, .segmented button { min-height: 32px; padding: 0 14px; border: 0; border-radius: 999px; background: transparent; color: color-mix(in srgb, var(--look-fg) 80%, var(--look-surface)); font: 700 0.85rem/32px var(--look-font-body); text-decoration: none; box-shadow: none; }
.segmented a:hover, .segmented button:hover:not(:disabled) { background: color-mix(in srgb, var(--look-fg) 6%, transparent); color: var(--look-fg); }
.segmented [aria-current="page"], .segmented [aria-pressed="true"] { background: var(--look-fg); color: var(--look-bg); }

/* Stat: quiet tile, heavy number. Use in a row inside the window. */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.stat { padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--look-border) 9%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--look-fg) 1.5%, var(--look-surface)); }
.stat b { display: block; font-size: 1.6rem; font-weight: 900; line-height: 1; font-variant-numeric: tabular-nums; }
.stat span { display: block; margin-top: 6px; color: var(--look-muted); font-size: 0.78rem; }

/* Panel: a standalone card on the paper, outside a window. Never nested. */
.panel { padding: 24px; border: 2px solid var(--look-border); border-radius: 12px; background: var(--look-surface); box-shadow: 6px 6px 0 var(--look-border); }

/* Note: a 6px coloured left edge. Info by default. */
.note { padding: 12px 16px; border: 1.5px solid color-mix(in srgb, var(--look-border) 30%, transparent); border-left: 6px solid var(--look-accent); border-radius: var(--look-radius); background: color-mix(in srgb, var(--look-accent) 6%, var(--look-surface)); }
.note-success { border-left-color: var(--look-success); background: color-mix(in srgb, var(--look-success) 7%, var(--look-surface)); }
.note-warning { border-left-color: #ffbf35; background: #fff7e4; }
.note-danger { border-left-color: var(--look-danger); background: color-mix(in srgb, var(--look-danger) 6%, var(--look-surface)); }

/* Form: stacked label, field, hint or error; actions at the end. */
.form { display: grid; gap: 20px; max-width: 36rem; }
.hint { margin: 6px 0 0; color: var(--look-muted); font-size: 0.8rem; }
.error { margin: 6px 0 0; color: var(--look-danger); font-size: 0.8rem; font-weight: 700; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }

/* People table: avatar and name in the first column, today's column washed blue. Wrap in .table-frame. */
.table-frame { overflow: auto; border: 1px solid color-mix(in srgb, var(--look-border) 9%, transparent); border-radius: 12px; }
.table-frame table { border: 0; }
.table-frame tr:last-child td { border-bottom: 0; }
.person { display: flex; align-items: center; gap: 10px; }
.person b { display: block; font-weight: 700; line-height: 1.15; }
.person small { display: block; font-size: 0.72rem; }
.avatar { display: inline-grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 999px; background: #f1eee4; color: var(--look-fg); font-size: 0.68rem; font-weight: 800; }
.today { background: color-mix(in srgb, var(--look-accent) 5%, var(--look-surface)); }
th.today { color: var(--look-accent); }

/* Empty state: hatched and dashed, a short head, one line, one action. */
.empty { display: grid; justify-items: center; gap: 8px; padding: 40px 24px; border: 2px dashed color-mix(in srgb, var(--look-border) 30%, transparent); border-radius: 12px; text-align: center; }
.empty h3 { margin: 0; }
.empty p { margin: 0 0 8px; color: var(--look-muted); }

/* Terminal: dark only when the command is the point. Blue hard shadow, as on the site. */
.terminal { overflow: auto; padding: 14px 18px; border: 2px solid var(--look-border); border-radius: 12px; background: #15130f; color: #fffdf4; box-shadow: 6px 6px 0 var(--look-accent); font: 0.85rem/1.6 "JetBrains Mono", "Geist Mono", ui-monospace, Menlo, Consolas, monospace; }
.terminal .ok { color: #91dd5a; }

/* Stacked shadow: blue then green. At most one per page, on its hero input or composer. */
.stacked { box-shadow: 6px 6px 0 var(--look-accent), 12px 12px 0 #64c83f; }
```

```html
<div class="window">
  <div class="appbar">
    <img src="data:image/svg+xml;base64,…" alt="Patchy">
    <span class="crumb">/ Who's out</span>
    <span class="badge version">v3</span>
  </div>
  <div class="window-body">
    <div class="window-head">
      <h1>Who's out</h1>
      <span class="badge">Oct 5 to 9</span>
      <button class="button">Request time off</button>
    </div>
    <div class="stats">
      <div class="stat"><b>2</b><span>out today</span></div>
      <div class="stat"><b>1</b><span>request waiting on you</span></div>
    </div>
  </div>
</div>
```

## Voice

Plain, warm and concrete, like a colleague explaining something at your desk. Short sentences, often two to a thought: "Every change can be undone." "Nothing gets a key." Sentence case, real names and real nouns (tool, patch, version, owner, company login). Say what happened, who did it and how to go back. No hype words ("seamless", "powerful", "AI-powered"), no emoji, no exclamation marks. Curly apostrophes.

- Button: "Request time off", "Publish", "Approve request", "Go back to v3". A verb, plus its object when it needs one.
- Empty state: "No requests yet. When someone asks for time off, it shows up here."
- Error: "Couldn't save that. The end date is before the start date."
- Refusal: "Patchy said no. This tool asked for data its owner can't see."
- Confirmation: "Deleted Q3 budget. You can bring it back for 30 days."
- Footer meta: "Published by Maya, Oct 2", "People come from Patchy AI's directory".

## Avoid

- Dark dashboards, glass, glows and gradients. The dark terminal block is the only dark surface, and it's small.
- Blurred or soft shadows, and shadows that go up or left.
- Ink frames on everything. Inside the window, data uses hairlines; a 2px frame inside a 2px frame looks loud and cheap.
- Grey 1px frames around the outside of the window, panels or buttons. The outer frame is 2px ink.
- Pill-shaped buttons in tools. Pills belong to badges, segmented filters and the marketing site's CTAs.
- Blue or yellow as a panel or row background. Pastels are for badges and leave bars, not whole sections.
- Patch green on anything that isn't live or the logo.
- Tilts, flips or bounces in a working tool. The only motion is the press (120ms). No looping animation.
- Uppercase badges, emoji and exclamation marks.

## The logo

`logo.svg` is the lockup: the tilted patch-green square with its ink shadow and corner tick, and "Patchy" in Cabinet Grotesk 900, already converted to paths. It goes top left: in the window's `.appbar` at 22px tall, or at 28–32px in a standalone page header, on paper or white, never on a colour block. It appears once per page. Don't recolour it, stretch it or add your own shadow. For a tiny square, draw the glyph alone: a 28px rounded square (8px radius) filled #91dd5a, a 2.5px ink border, a 3px hard ink shadow, rotated −6°.
