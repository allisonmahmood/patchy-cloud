import { describe, expect, it } from "vitest";
import { automaticIcon, iconGlyphs, isPatchIcon } from "./patch-icons.js";
import { patchDrawing, patchFavicon } from "./patch-marks.js";

describe("patch artwork", () => {
  it("uses whole words, distinguishing jobs with the same initials", () => {
    expect(automaticIcon("company-brain", 2).glyph).toBe("brain");
    expect(automaticIcon("draw", 2).glyph).toBe("pencil");
    expect(automaticIcon("gtm-desk", 2).glyph).toBe("megaphone");
    expect(automaticIcon("gtm-desk-review", 2).glyph).toBe("check");
    expect(automaticIcon("withdraw", 2).glyph).not.toBe("pencil");
  });

  it("accepts each built-in drawing and rejects markup, unbounded and broken paths and low contrast", () => {
    for (const drawing of Object.values(iconGlyphs)) expect(isPatchIcon(drawing)).toBe(true);
    for (const spec of [
      { glyph: "constructor" },
      { glyph: "brain", tint: "#12110F" },
      { glyph: "brain", tint: "url(https://example.com)" },
      { glyph: "brain", path: "M2 3H4V6Z" },
      { path: "M0 0H4V6Z", cutout: 'M1 1L4 2" onload="bad' },
      { path: "M1 1Z" },
      { path: "M1 1 L2 2 3" },
      { path: "M1 0 A9 9 0 0 2 1 4" },
      { path: "M1 1l2 1e99Z" },
      { path: "M0 0" + "L2 2".repeat(300) }
    ])
      expect(isPatchIcon(spec)).toBe(false);
  });

  it("uses the same custom artwork for the tab and the catalog until someone overrides it", () => {
    const publishedIcon = { path: "M2 2H22V22H2Z", cutout: "M5 6H14", tint: "#CAEE90" };
    const patch = { name: "stock", publishedIcon };
    const favicon = decodeURIComponent(patchFavicon(patch, 2));
    expect(favicon).toContain(publishedIcon.path);
    expect(favicon).toContain(publishedIcon.cutout);
    expect(patchDrawing(patch, 2).background).toBe(publishedIcon.tint);
    const edited = { ...patch, iconOverride: { glyph: "box" } };
    expect(patchDrawing(edited, 2).path).toBe(iconGlyphs.box.path);
    expect(patchFavicon(edited, 2)).not.toContain(encodeURIComponent(publishedIcon.path));
  });
});
