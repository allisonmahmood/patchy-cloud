import { isPage } from "@patchy/core";
import type { CatalogSection } from "@patchy/core/workspace-design";
import type { Patches } from "@patchy/patches";

/** Membership is a union over the existing authorized live inventory. */
export function sectionRows(
  rows: readonly Patches.ReadPatch[],
  section: CatalogSection,
  viewerId: string
): Patches.ReadPatch[] {
  const selected = new Set(section.membership.patchIds);
  return rows.filter(
    (row) =>
      selected.has(row.patch.id) ||
      section.membership.rules.some(
        (rule) =>
          (rule.kind === "all" || (rule.kind === "pages" ? isPage(row) : !isPage(row))) &&
          (rule.owner === undefined ||
            row.owner.id === (rule.owner === "viewer" ? viewerId : rule.owner.userId))
      )
  );
}
