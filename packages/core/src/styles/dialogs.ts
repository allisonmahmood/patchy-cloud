/**
 * Dialogs: a URL rendered over its page, which goes inert behind a static scrim. Modal elevation,
 * the deepest shadow there is. On a phone a dialog is a bottom sheet. Without script the dialog is
 * the page: the inert page behind it and the scrim are left out, and it sits in the flow. A long
 * unbroken name, such as a computer's, breaks anywhere rather than pushing Close off a phone. A
 * wide one holds a table of several columns, such as a model role's calls.
 */
export const dialogs = `
    .app[inert] { user-select: none; }
    .modal-scrim { position: fixed; inset: 0; z-index: 40; background: var(--scrim); }
    .dialog {
      position: fixed; top: 72px; left: 50%; z-index: 41;
      width: min(var(--w-dialog), calc(100% - 32px)); max-height: calc(100dvh - 120px); overflow-y: auto;
      border: 2px solid var(--ink); border-radius: var(--r-modal);
      background: var(--surface); box-shadow: var(--modal);
      transform: translateX(-50%);
    }
    .dialog-md { width: min(var(--w-dialog-md), calc(100% - 32px)); }
    .dialog-wide { width: min(var(--w-dialog-wide), calc(100% - 32px)); }
    .dialog-head { display: flex; align-items: flex-start; gap: var(--space-3); padding: 20px 20px 0 var(--space-5); }
    .dialog-head > h2 { flex: 1; min-width: 0; margin: 0; padding-top: 2px; color: var(--ink); font: var(--text-title-sm); overflow-wrap: anywhere; }
    .dialog-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); padding: var(--space-4) var(--space-5) var(--space-5); overflow-wrap: anywhere; }
    .dialog-body > * { margin: 0; }
    .dialog-foot {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-2);
      padding: var(--space-3) var(--space-4) var(--space-3) var(--space-5);
      border-top: 1px solid var(--border-subtle); border-radius: 0 0 var(--r-modal) var(--r-modal); background: var(--sunken);
    }
    .dialog-foot > .dialog-foot-start { order: -1; margin-right: auto; }
    @media (max-width: 639px) {
      .dialog {
        top: auto; right: 0; bottom: 0; left: 0; width: auto; max-height: 88dvh;
        border-radius: var(--r-modal) var(--r-modal) 0 0; box-shadow: none; transform: none;
      }
    }
    @media (scripting: none) {
      body:has(> .dialog) > :is(.app[inert], .modal-scrim) { display: none; }
      .dialog {
        position: static; width: min(var(--w-dialog-md), calc(100% - 32px)); max-height: none;
        margin: var(--space-6) auto; box-shadow: var(--float); transform: none;
      }
      .dialog-wide { width: min(var(--w-dialog-wide), calc(100% - 32px)); }
    }
`;
