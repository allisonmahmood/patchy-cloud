import { escapeAttribute, escapeHtml } from "./escape.js";
import { automaticIcon, iconGlyphs, iconTints, isTint } from "./patch-icons.js";
import { type IconSource, patchMark } from "./patch-marks.js";

/** Native radio groups work without the live preview, including on a phone. */
export const iconPicker = (patch: IconSource, tier: number, title: string) => {
  const fallback = automaticIcon(patch.name, tier);
  const current = patch.iconOverride ?? patch.publishedIcon ?? fallback;
  const tint = current.tint ?? fallback.tint;
  const palette = Object.entries(iconTints);
  for (const color of new Set([tint, patch.publishedIcon?.tint])) {
    if (color && !isTint(color)) palette.push([color, color]);
  }

  const colors = palette.map(([value, hex]) => {
    const label = isTint(value) ? value : `Company color ${escapeAttribute(value)}`;
    return `<label class="icon-choice" title="${label}"><input class="sr-only" type="radio" name="tint" aria-label="${label}" value="${escapeAttribute(value)}"${value === tint ? " checked" : ""}><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="${escapeAttribute(hex)}"/></svg></label>`;
  });

  const choices = Object.keys(iconGlyphs);
  if ("path" in current) choices.unshift("custom");
  const glyphs = choices.map((glyph) => {
    const checked = ("glyph" in current ? current.glyph : "custom") === glyph;
    const label = glyph[0]!.toUpperCase() + glyph.slice(1);
    return `<label class="icon-choice" title="${label}"><input class="sr-only" type="radio" name="glyph" value="${glyph}" aria-label="${label}"${checked ? " checked autofocus" : ""}>${patchMark(glyph === "custom" ? patch : { name: patch.name, publishedIcon: { glyph, tint } }, tier)}</label>`;
  });

  return `<div class="icon-picker">
    <div class="icon-preview">${patchMark(patch, tier, true)}<span>${patchMark(patch, tier)}${escapeHtml(title)}</span></div>
    <div class="icon-colors" role="radiogroup" aria-label="Color">${colors.join("")}</div>
    <div class="icon-glyphs" role="radiogroup" aria-label="Symbol">${glyphs.join("")}</div>
  </div>`;
};
