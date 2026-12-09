import { button, field, select } from "../ui/controls.js";
import { escapeAttribute, escapeHtml } from "../escape.js";

/** Dev-only exercise controls. Recovery lives outside the movable modules. */
export function workspaceControls(
  destinations: ReadonlyArray<{ section: string; label: string }>
): string {
  const choice = (name: string, label: string, values: ReadonlyArray<string>) =>
    field({
      id: `workspace-dev-${name}`,
      label,
      control: (aria) =>
        select(aria, {
          name,
          choices: values.map((value) => ({
            value,
            label: value[0]!.toUpperCase() + value.slice(1)
          }))
        })
    });
  const order = destinations
    .map(
      ({ section, label }) =>
        `<li data-order-destination="${escapeAttribute(section)}"><span>${escapeHtml(label)}</span>${button("↑", { type: "button", size: "sm", ariaLabel: `Move ${label} up`, data: { reorder: section, direction: "-1" } })}${button("↓", { type: "button", size: "sm", ariaLabel: `Move ${label} down`, data: { reorder: section, direction: "1" } })}</li>`
    )
    .join("");
  return `<details class="workspace-dev"><summary class="btn btn-sm">Arrange workspace · Dev</summary><div class="workspace-dev-panel stack"><p class="meta">Local to you in this browser. Patch actions change real data.</p><form id="workspace-controls" class="stack">${choice("navigation", "Navigation", ["left", "right", "top"])}${choice("search", "Search", ["navigation", "main"])}${choice("settings", "Settings", ["navigation", "header"])}</form><div><p class="field-label">Destination order</p><ol class="workspace-order">${order}</ol></div>${button("Restore standard", { type: "button", data: { "workspace-restore": "" } })}<p class="meta" role="status" id="workspace-status"></p></div></details>`;
}
