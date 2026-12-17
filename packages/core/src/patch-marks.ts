import { escapeAttribute } from "./escape.js";
import { resolveIcon, type PatchIcon, type IconDrawing } from "./patch-icons.js";

/**
 * What people see a patch called, everywhere Patchy lists or heads it: its title, less the
 * " · Brightline Studio" its own HTML often ends with, since Patchy already says whose it is; else
 * its name. `company` is the name of the company the patch belongs to, which for a patch shared
 * with a guest is the one that shared it. Addresses, and anything typed to confirm, use the name.
 */
export const patchTitle = (
  patch: { readonly name: string; readonly title: string },
  company: string
): string => {
  const title = patch.title.trim() || patch.name;
  // The whole company name first, so one with a separator of its own, "Harbor - Pine", still
  // matches; then the spaced separator before it.
  const suffix = company.trim();
  const end = title.slice(title.length - suffix.length);
  if (suffix === "" || end.toLowerCase() !== suffix.toLowerCase()) return title;
  return (
    title.slice(0, title.length - suffix.length).match(/^(.*\S)\s+[·•|–—-]\s+$/u)?.[1] ?? title
  );
};

/**
 * A page runs only in the viewer's browser: a tier 1 patch. A tool is tier 2, with code on the
 * server. Shelves tell them apart.
 */
export const isPage = (patch: { readonly tier: number }): boolean => patch.tier === 1;

/** Picks one of `choices` from a key, so the same person or patch always gets the same one. */
export const pick = <T>(key: string, choices: readonly [T, ...T[]]): T =>
  choices[Array.from(key).reduce((sum, char) => sum + char.charCodeAt(0), 0) % choices.length]!;

export interface IconSource {
  readonly name: string;
  readonly publishedIcon?: PatchIcon;
  readonly iconOverride?: PatchIcon;
}

/** A human choice survives every publish. Reset reveals the latest published drawing. */
export const patchDrawing = (patch: IconSource, tier: number) =>
  resolveIcon(patch.name, tier, patch.iconOverride ?? patch.publishedIcon);

const artwork = ({ background, path, cutout }: IconDrawing, radius = 0) =>
  `<rect x="-4" y="-4" width="32" height="32" rx="${radius}" fill="${escapeAttribute(background)}"/><path fill="#12110f" fill-rule="evenodd" d="${escapeAttribute(path)}"/>${cutout === undefined ? "" : `<path fill="none" stroke="${escapeAttribute(background)}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="${escapeAttribute(cutout)}"/>`}`;

/** The shared mark on the portal and in the switcher over an open patch. */
export const patchMark = (patch: IconSource, tier: number, large = false) =>
  `<svg class="mono${large ? " mono-lg" : ""}" aria-hidden="true" viewBox="-4 -4 32 32">${artwork(patchDrawing(patch, tier))}</svg>`;

export const patchFavicon = (patch: IconSource, tier: number) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 32 32">${artwork(patchDrawing(patch, tier), 7)}</svg>`;
  return `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(svg)}">`;
};
