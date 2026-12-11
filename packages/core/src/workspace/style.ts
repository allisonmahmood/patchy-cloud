import { workspaceContrast, type WorkspaceStyle } from "@patchy/api/workspace-design";
import { colorTokens } from "../styles/tokens.js";

/** Only validated values and maintained property/selector names cross this CSS boundary. */
export function workspaceStyleSheet(style: WorkspaceStyle): string {
  const c = style.colors,
    t = style.typography;
  const control = style.density === "compact" ? 32 : style.density === "comfortable" ? 42 : 36;
  const row = style.density === "compact" ? 40 : style.density === "comfortable" ? 56 : 44;
  const line = (size: number) => `${Math.ceil(size * t.lineHeight)}px`;
  const meta = Math.max(12, t.bodySize - 1);
  const declarations = {
    "--paper": c.background,
    "--surface": c.surface,
    "--sunken": c.recessed,
    "--ink": c.heading,
    "--text": c.text,
    "--muted": c.muted,
    "--placeholder": c.muted,
    "--border-subtle": c.border,
    "--border": c.border,
    "--border-strong": c.controlBorder,
    "--blue": c.accent,
    "--blue-hover": c.accent,
    "--on-blue": c.accentText,
    "--link": c.link,
    "--selected": c.selection,
    "--chosen": c.selection,
    "--hover": `${c.heading}0d`,
    "--highlight": c.selection,
    "--workspace-selection-text": c.selectionText,
    "--workspace-focus": c.focus,
    "--workspace-danger": [c.background, c.surface, c.recessed, c.selection].every(
      (background) => workspaceContrast("#9a1d0c", background) >= 4.5
    )
      ? "#9a1d0c"
      : "#ffb3a7",

    "--text-title": `${t.headingWeight} ${t.headingSize}px/${line(t.headingSize)} var(--font-display)`,
    "--text-title-sm": `${t.headingWeight} ${Math.min(t.headingSize, 28)}px/${line(Math.min(t.headingSize, 28))} var(--font-display)`,
    "--text-title-phone": `${t.headingWeight} ${Math.min(t.headingSize, 28)}px/${line(Math.min(t.headingSize, 28))} var(--font-display)`,
    "--text-section": `600 ${t.bodySize + 2}px/${line(t.bodySize + 2)} var(--font-ui)`,
    "--text-body": `400 ${t.bodySize}px/${line(t.bodySize)} var(--font-ui)`,
    "--text-prose": `400 ${t.bodySize}px/${line(t.bodySize)} var(--font-ui)`,
    "--text-label": `500 ${t.bodySize}px/${line(t.bodySize)} var(--font-ui)`,
    "--text-meta": `400 ${meta}px/${line(meta)} var(--font-ui)`,
    "--text-badge": `500 ${Math.max(12, t.bodySize - 2)}px/${line(Math.max(12, t.bodySize - 2))} var(--font-ui)`,
    "--text-code": `400 ${meta}px/${line(meta)} var(--font-mono)`,
    "--line-body": line(t.bodySize),
    "--weight-title": t.headingWeight,
    "--field-text": `${t.bodySize}px`,
    "--field-text-mono": `${meta}px`,
    "--h-control": `${control}px`,
    "--h-sm": `${control}px`,
    "--h-row": `${row}px`,
    "--h-row-2": `${row + 12}px`,
    "--h-tab": `${Math.max(36, control)}px`,
    "--h-seg": `${control}px`,
    "--h-chip": `${control}px`,
    "--h-command": `${row + 8}px`
  };
  const spacing = [4, 8, 12, 16, 24, 32, 48, 64]
    .map((size, index) => `--space-${index + 1}:${size * style.spacing}px;`)
    .join("");
  const values = Object.entries(declarations)
    .map(([key, value]) => `${key}:${value};`)
    .join("");
  return `
    [data-workspace-style] { ${values}${spacing} color:var(--text); font:var(--text-body); background:var(--paper); }
    [data-workspace-overlay] { display:contents; }
    [data-workspace-style] :is(.notice,.note,.receipt,.badge,.tag,.mono,.mark,.patch-mark,.avatar,.product-mark,.glyph,.switch) { ${colorTokens} --workspace-focus:var(--ink); --workspace-danger:var(--danger); --workspace-selection-text:var(--ink); }
    [data-workspace-style] :is(.notice,.note,.receipt) { color:var(--text); font:var(--text-body); }
    [data-workspace-style] :is(.btn-danger,.danger-text,.field-error,.menu-item-danger,.menu-item-danger svg) { color:var(--workspace-danger); }
    [data-workspace-style] .btn-danger { border-color:var(--workspace-danger); }
    [data-workspace-style] .btn-danger-solid { color:var(--on-danger); }
    [data-workspace-style] .btn-danger:not(.btn-quiet):hover { color:var(--danger); }
    [data-workspace-style] :is(.field[aria-invalid="true"],.field-group:has(>[aria-invalid="true"])) { border-color:var(--workspace-danger); box-shadow:inset 0 0 0 1px var(--workspace-danger); }
    [data-workspace-style] :is(.app-place[aria-current="page"],.chip[aria-current],.chip-on,.whats-new-bell:has(+.app-whats-new:popover-open),.tell-patchy-button:has(~.app-tell-patchy:popover-open)) { color:var(--workspace-selection-text); }
    [data-workspace-style] ::selection { background:var(--selected); color:var(--workspace-selection-text); }
    [data-workspace-style] :focus-visible { outline:2px solid var(--workspace-focus); outline-offset:2px; box-shadow:0 0 0 2px var(--paper); }
    [data-workspace-style] :is(.field-group:has(>input:focus-visible),.refusal:focus-visible>.notice) { outline:2px solid var(--workspace-focus); outline-offset:2px; }
    @media (pointer:coarse) { [data-workspace-style] { --h-control:${Math.max(44, control)}px; --h-sm:${Math.max(44, control)}px; --h-row:${Math.max(52, row)}px; --h-row-2:${Math.max(64, row + 12)}px; --field-text:${Math.max(16, t.bodySize)}px; --field-text-mono:${Math.max(16, meta)}px; --h-tab:44px; --h-seg:44px; --h-chip:44px; } }
  `;
}
