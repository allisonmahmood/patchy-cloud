/** Shared catalog presentations, keeping every labelled cell and action reachable. */
export const catalog = `
    .catalog { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); list-style: none; margin: 0; padding: 0; }
    .catalog-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
    .catalog-item { position: relative; min-width: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--r-container); background: var(--surface); }
    .catalog-head { display: flex; align-items: start; justify-content: space-between; gap: var(--space-2); }
    .catalog .cell-name { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
    .catalog-actions, .catalog-item a:not(.row-link), .catalog-item form { position: relative; }
    .catalog-item .facts { margin-bottom: 0; }
    .catalog-item .show-sm { display: none; }
    .catalog-compact { gap: var(--space-2); }
    .catalog-compact .catalog-item { padding: var(--space-2) var(--space-3); }
    .catalog-compact .facts { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-2); margin-top: var(--space-2); font: var(--text-meta); }
    .catalog-compact .facts dd { margin: 0 var(--space-3) 0 0; }
    @media (hover: hover) { .catalog-item:has(.row-link):hover { background: linear-gradient(var(--hover), var(--hover)) var(--surface); } }
    .catalog-layout-row { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-5); margin-bottom: var(--space-5); }
    .catalog-layout-row > .section { min-width: 0; margin-top: 0; }
    @media (min-width: 1280px) {
      .catalog-layout-equal { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
      .catalog-layout-wide-left { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); }
      .catalog-layout-wide-right { grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
    }
`;
