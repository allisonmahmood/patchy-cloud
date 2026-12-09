/** Composition uses the maintained shell modules and the same anatomy at every placement. */
export const workspace = `
  .workspace-review { position: sticky; top: 0; z-index: 30; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); background: var(--surface); border-bottom: 1px solid var(--ink); }
  .workspace-review p { margin: 0; }
  .workspace-review-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .workspace-review-actions form { margin: 0; }
  .workspace-recovery { display: block; padding: var(--space-1) var(--space-4); text-align: right; background: var(--surface); border-bottom: 1px solid var(--border); font: var(--text-meta); }

  .app-nav [data-workspace-module="settings"] { display: grid; gap: 2px; }
  .app-subnav[hidden] { display: none; }
  .app-workspace-header { display: flex; justify-content: flex-end; }
  .app-workspace-header:empty, .app-workspace-search:empty { display: none; }
  .app-workspace-header:not(:empty), .app-workspace-search:not(:empty) { margin-bottom: var(--space-4); }
  .app-workspace-search .app-search { width: min(100%, 480px); }
  .app-workspace-header [popovertarget="workspace-settings"] { anchor-name: --workspace-settings; }
  .app-workspace-header .app-subnav { margin: 0; padding: var(--space-2); border: 1px solid var(--ink); border-radius: var(--r-control); background: var(--surface); box-shadow: var(--float); min-width: 200px; max-width: calc(100vw - 32px); }
  .app-workspace-header .app-subnav:not(:popover-open) { display: none; }
  @supports (position-area: bottom) {
    .app-workspace-header .app-subnav { position-anchor: --workspace-settings; position-area: bottom span-left; position-try-fallbacks: flip-inline, flip-block; margin-top: var(--space-1); }
    .app-foot-menu { position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline; }
  }
  @media (min-width: 1024px) {
    .app[data-navigation="right"] { grid-template-columns: minmax(0, 1fr) 240px; }
    .app[data-navigation="right"] > .app-side { grid-column: 2; grid-row: 1; border-right: 0; border-left: 1px solid var(--border); }
    .app[data-navigation="right"] > .app-page { grid-column: 1; grid-row: 1; }
    .app[data-navigation="right"] .app-menu:popover-open { left: auto; right: 0; border-right: 0; border-left: 1px solid var(--border); }
    .app[data-navigation="top"] { grid-template-columns: minmax(0, 1fr); grid-template-rows: max-content minmax(0, 1fr); }
    .app[data-navigation="top"] > .app-side { border-right: 0; border-bottom: 1px solid var(--border); }
    .app[data-navigation="top"] .app-side-inner { position: relative; flex-direction: row; flex-wrap: wrap; align-items: center; height: auto; overflow: visible; padding: var(--space-3) var(--space-4); }
    .app[data-navigation="top"] .brand { margin-right: auto; max-width: 40%; }
    .app[data-navigation="top"] .app-search { width: 280px; }
    .app[data-navigation="top"] .app-menu { flex-basis: 100%; flex-direction: row; flex-wrap: wrap; align-items: flex-start; gap: var(--space-3); }
    .app[data-navigation="top"] .app-menu > .btn { width: auto; }
    .app[data-navigation="top"] .app-nav { display: flex; flex-wrap: wrap; }
    .app[data-navigation="top"] .app-pins { flex: 1 1 200px; min-height: 0; }
    .app[data-navigation="top"] .app-pin-list { display: flex; flex-wrap: wrap; max-height: 160px; overflow-y: auto; }
    .app[data-navigation="top"] .app-pin { min-width: 120px; max-width: 220px; }
    .app[data-navigation="top"] .app-foot { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0 0 0 auto; padding: 0; border: 0; }
    .app[data-navigation="top"] .app-foot > .app-place { width: auto; }
    .app[data-navigation="top"] .app-menu:popover-open { position: static; width: auto; height: auto; padding: 0; border: 0; background: transparent; }
  }
  @media (max-width: 1023px) {
    .app-workspace-search .app-search { position: static; width: 100%; display: block; background: transparent; }
    .app-workspace-search .app-search .field-group { width: 100%; border: 1px solid var(--border); }
    .app-workspace-search .app-search .field-prefix { width: auto; padding: 0 var(--space-2); }
    .app-workspace-search .app-search .field-group > input { flex: 1; width: 100%; min-width: 0; opacity: 1; padding: 0 var(--space-2); }
  }
  body:has(> .workspace-dev) { padding-bottom: calc(var(--h-control) + var(--space-3)); }
  .app[data-workspace-dev] { min-height: calc(100vh - var(--h-control) - var(--space-3)); }
  @media (min-width: 1024px) {
    .app[data-workspace-dev]:not([data-navigation="top"]) .app-side-inner { height: calc(100vh - var(--h-control) - var(--space-3)); }
  }
  .workspace-dev { position: fixed; z-index: 20; inset: auto 0 0; padding: var(--space-1) var(--space-3); background: var(--surface); border-top: 1px solid var(--border); }
  .workspace-dev > summary { width: max-content; margin-left: auto; cursor: pointer; }
  .workspace-dev-panel { position: absolute; bottom: calc(100% + var(--space-2)); right: var(--space-3); width: 320px; max-width: calc(100vw - 32px); max-height: 70dvh; overflow-y: auto; padding: var(--space-4); border: 1px solid var(--ink); border-radius: var(--r-control); background: var(--surface); box-shadow: var(--float); }
  .workspace-order { display: grid; gap: var(--space-1); padding: 0; margin: 0; list-style: none; }
  .workspace-order > li { display: flex; align-items: center; gap: var(--space-1); }
  .workspace-order > li > span { flex: 1; }
`;
