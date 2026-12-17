/**
 * Marks: the Patchy glyph, patches (rounded squares), people (circles) and other products
 * (white squares holding their logo, an icon or their letters). Flat in lists. The tilt and hard
 * shadow belong to the glyph and to a mark at hero size only.
 */
export const marks = `
    .glyph {
      position: relative; display: inline-block; flex: none;
      width: 24px; height: 24px;
      border: 2px solid var(--ink); border-radius: 7px;
      background: var(--green);
      box-shadow: var(--lift);
      transform: rotate(-6deg);
    }
    .glyph::after {
      content: ""; position: absolute; top: 4px; right: 4px; width: 7px; height: 7px;
      border-top: 2px solid var(--ink); border-right: 2px solid var(--ink); border-top-right-radius: 1px;
    }
    .glyph-lg { width: 36px; height: 36px; border-radius: 10px; box-shadow: var(--lift-tile); }
    .glyph-lg::after { top: 7px; right: 7px; width: 10px; height: 10px; }

    .brand { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--ink); font-weight: var(--weight-strong); text-decoration: none; }

    .mono {
      display: block; flex: none; overflow: hidden;
      width: 28px; height: 28px;
      border: 1px solid var(--ink); border-radius: 7px;
      forced-color-adjust: none;
    }
    .mono-lg {
      width: 52px; height: 52px; border: 2px solid var(--ink); border-radius: 12px;
      box-shadow: var(--lift-tile); transform: rotate(-3deg);
    }
    .mono-placeholder { border-style: dashed; border-color: var(--border-strong); color: var(--muted); }

    .icon-picker { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
    .icon-preview, .icon-preview > span { display: flex; align-items: center; justify-content: center; }
    .icon-preview {
      gap: var(--space-5); padding: var(--space-4);
      background: var(--sunken); border-radius: var(--r-container);
    }
    .icon-preview > span { gap: var(--space-2); color: var(--ink); font: var(--text-label); min-width: 0; overflow-wrap: anywhere; }
    .icon-preview > span .mono { width: 18px; height: 18px; border-radius: 4px; }
    .icon-colors { display: flex; flex-wrap: wrap; justify-content: center; }
    .icon-glyphs { display: grid; grid-template-columns: repeat(auto-fit, minmax(44px, 1fr)); gap: var(--space-1); }
    .icon-choice {
      display: grid; place-items: center; position: relative; min-width: 44px; min-height: 44px;
      border-radius: var(--r-control); cursor: pointer;
    }
    .icon-choice:has(:focus-visible) { outline: 2px solid var(--ink); }
    .icon-colors svg { width: 26px; height: 26px; border-radius: 50%; }
    .icon-colors circle { stroke: var(--ink); stroke-width: 1px; }
    .icon-colors :checked + svg { outline: 2px solid var(--ink); outline-offset: 2px; }
    .icon-glyphs .mono { width: 34px; height: 34px; border-radius: 8px; border-color: transparent; }
    .icon-glyphs .icon-choice:not(:hover) :not(:checked) + .mono rect { fill: var(--surface); }
    .icon-glyphs .icon-choice:not(:hover) :not(:checked) + .mono path[stroke] { stroke: var(--surface); }
    .icon-glyphs :checked + .mono { border-color: var(--ink); }
    @media (hover: hover) {
      .icon-choice:hover { background: var(--hover); }
    }

    .avatar {
      display: inline-grid; place-items: center; flex: none;
      width: 32px; height: 32px; border-radius: 50%;
      background: var(--tint-blue); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ink) 18%, transparent);
      color: var(--ink); font: 600 12px/1 var(--font-ui); letter-spacing: .02em;
    }
    .avatar-green { background: var(--tint-green); }
    .avatar-amber { background: var(--tint-amber); }
    .av-sm { width: 24px; height: 24px; font-size: 10px; }
    .avatar-waiting { background: var(--surface); box-shadow: inset 0 0 0 1px var(--border-strong); color: var(--muted); }
    .avatar-off { background: var(--sunken); color: var(--muted); }

    .agent-mark, .im {
      display: inline-grid; place-items: center; flex: none;
      width: 32px; height: 32px; border: 1px solid var(--border); border-radius: 8px;
      background: var(--surface); color: var(--ink);
      font: 700 12px/1 var(--font-ui); letter-spacing: -.01em;
    }
    .agent-mark svg, .im svg { width: 18px; height: 18px; }
    /* A logo is cut to its edges, where an icon keeps a margin, so it gets a box of its own: a
       wide logo takes the width, and every other the height. */
    .im-logo svg { width: 24px; height: 20px; }
    .im-lg { width: 48px; height: 48px; border: 2px solid var(--ink); border-radius: 11px; box-shadow: var(--lift-tile); font-size: 17px; }
    .im-lg svg { width: 27px; height: 27px; }
    .im-lg.im-logo svg { width: 36px; height: 30px; }
    /* A logo is artwork, as an image is: forced colours leave it its white square and its own
       colours, where a dark theme would otherwise draw a black logo on black. */
    .im-logo { forced-color-adjust: none; }
    .im-dashed { border-style: dashed; border-color: var(--border-strong); color: var(--muted); }
`;
