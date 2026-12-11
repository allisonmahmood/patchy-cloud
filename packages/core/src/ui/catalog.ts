import { escapeAttribute } from "../escape.js";
import { region } from "./region.js";
import { facts, table } from "./structure.js";

/**
 * The same labelled cells and controls arranged as a table, tiles or compact records.
 * Cells are trusted HTML from maintained renderers; this module owns presentation only.
 * The first cell names/opens the record and a hidden Actions column stays beside it.
 */
export function catalog(
  spec: Parameters<typeof table>[0] & {
    readonly presentation: "rows" | "grid" | "compact";
  }
): string {
  if (spec.presentation === "rows") return table(spec);
  const actions = spec.columns.findIndex((column) => column.hidden && column.label === "Actions");
  return `<ul class="catalog catalog-${spec.presentation}" aria-label="${escapeAttribute(spec.label)}">${spec.rows
    .map(
      (cells) =>
        `<li class="catalog-item"><div class="catalog-head">${cells[0] ?? ""}<div class="catalog-actions">${cells[actions] ?? ""}</div></div>${facts(spec.columns.flatMap((column, index) => (index === 0 || index === actions ? [] : [[column.label, cells[index] ?? ""] as const])))}</li>`
    )
    .join("")}</ul>`;
}

/** Responsive catalog composition. Section bodies and actions are maintained trusted HTML. */
export function catalogLayout(
  rows: ReadonlyArray<{
    readonly widths?: "equal" | "wide-left" | "wide-right";
    readonly sections: ReadonlyArray<{
      readonly id: string;
      readonly title: string;
      readonly action: string;
      readonly body: string;
    }>;
  }>
): string {
  return rows
    .map(
      (row) =>
        `<div class="catalog-layout-row catalog-layout-${row.widths ?? "single"}">${row.sections
          .map((section) =>
            region({
              ...section,
              id: `catalog-section-${section.id}--region`
            })
          )
          .join("")}</div>`
    )
    .join("");
}
