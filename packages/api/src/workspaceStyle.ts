const colorSchema = { type: "string", pattern: "^#[0-9a-fA-F]{6}$" } as const;
const paletteProperties = {
  background: colorSchema,
  surface: colorSchema,
  recessed: colorSchema,
  heading: colorSchema,
  text: colorSchema,
  muted: colorSchema,
  border: colorSchema,
  controlBorder: colorSchema,
  accent: colorSchema,
  accentText: colorSchema,
  link: colorSchema,
  selection: colorSchema,
  selectionText: colorSchema,
  focus: colorSchema
} as const;
export type WorkspacePalette = { readonly [K in keyof typeof paletteProperties]: string };
const numericProperties = {
  bodySize: { type: "number", minimum: 14, maximum: 18 },
  headingSize: { type: "number", minimum: 22, maximum: 36 },
  lineHeight: { type: "number", minimum: 1.4, maximum: 1.7 }
} as const;
export interface WorkspaceStyle {
  readonly colors: WorkspacePalette;
  readonly typography: {
    readonly bodySize: number;
    readonly headingSize: number;
    readonly headingWeight: 600 | 800;
    readonly lineHeight: number;
  };
  readonly spacing: number;
  readonly density: "compact" | "standard" | "comfortable";
}
export interface WorkspaceDesignIssue {
  readonly path: string;
  readonly code: "value" | "contrast" | "design";
  readonly message: string;
}
export const workspaceStyleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["colors", "typography", "spacing", "density"],
  properties: {
    colors: {
      type: "object",
      additionalProperties: false,
      required: Object.keys(paletteProperties),
      properties: paletteProperties
    },
    typography: {
      type: "object",
      additionalProperties: false,
      required: ["bodySize", "headingSize", "headingWeight", "lineHeight"],
      properties: { ...numericProperties, headingWeight: { enum: [600, 800] } }
    },
    spacing: { type: "number", minimum: 0.75, maximum: 1.5 },
    density: { enum: ["compact", "standard", "comfortable"] }
  }
} as const;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: ReadonlyArray<string>): boolean {
  return (
    Object.keys(value).length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}
function bounded(value: unknown, minimum: number, maximum: number): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum
  );
}
function luminance(color: string): number {
  const linear = (offset: number) => {
    const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}
export function workspaceContrast(foreground: string, background: string): number {
  const a = luminance(foreground),
    b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Derivations shared with Core: hover overlays never invent a second contrast model. */
export function workspaceHover(colors: WorkspacePalette, background: string): string {
  const channel = (color: string, offset: number) =>
    Number.parseInt(color.slice(offset, offset + 2), 16);
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(
        channel(background, offset) * (242 / 255) + channel(colors.heading, offset) * (13 / 255)
      )
        .toString(16)
        .padStart(2, "0")
    )
    .join("")}`;
}

/** Keep semantic danger labels readable at rest and on every maintained hover surface. */
export function workspaceDanger(colors: WorkspacePalette): {
  readonly color: string;
  readonly readable: boolean;
} {
  const backgrounds = [
    colors.background,
    colors.surface,
    colors.recessed,
    colors.selection
  ].flatMap((background) => [background, workspaceHover(colors, background)]);
  const candidates = ["#9a1d0c", "#ffb3a7"].map((color) => ({
    color,
    minimum: Math.min(...backgrounds.map((background) => workspaceContrast(color, background)))
  }));
  const best = candidates.reduce((a, b) => (a.minimum >= b.minimum ? a : b));
  return { color: best.color, readable: best.minimum >= 4.5 };
}

export function validateWorkspaceStyle(
  input: unknown
):
  | { readonly kind: "valid"; readonly style: WorkspaceStyle }
  | { readonly kind: "invalid"; readonly issues: ReadonlyArray<WorkspaceDesignIssue> } {
  const issues: Array<WorkspaceDesignIssue> = [];
  const invalid = (path: string, message: string) =>
    issues.push({ path: `style.${path}`, code: "value", message });
  if (!record(input) || !keys(input, workspaceStyleSchema.required)) {
    invalid("", "Provide exactly colors, typography, spacing and density.");
    return { kind: "invalid", issues };
  }
  const colors = input.colors,
    typography = input.typography;
  if (!record(colors) || !keys(colors, Object.keys(paletteProperties)))
    invalid("colors", "Provide every advertised palette role and no other keys.");
  else
    for (const key of Object.keys(paletteProperties)) {
      const color = colors[key];
      if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(color))
        invalid(`colors.${key}`, "Use an opaque six-digit hex color, such as #17232f.");
    }
  if (!record(typography) || !keys(typography, workspaceStyleSchema.properties.typography.required))
    invalid("typography", "Provide bodySize, headingSize, headingWeight and lineHeight.");
  else {
    for (const [key, bounds] of Object.entries(numericProperties))
      if (!bounded(typography[key], bounds.minimum, bounds.maximum))
        invalid(
          `typography.${key}`,
          `Use a finite number from ${bounds.minimum} to ${bounds.maximum}.`
        );
    if (typography.headingWeight !== 600 && typography.headingWeight !== 800)
      invalid("typography.headingWeight", "Use 600 or 800 with the existing fonts.");
  }
  if (!bounded(input.spacing, 0.75, 1.5))
    invalid("spacing", "Use a finite multiplier from 0.75 to 1.5.");
  if (
    input.density !== "compact" &&
    input.density !== "standard" &&
    input.density !== "comfortable"
  )
    invalid("density", "Use compact, standard or comfortable.");
  if (issues.length > 0) return { kind: "invalid", issues };
  // All keys and primitive values have been checked above; clone to detach author-owned state.
  const style = structuredClone(input) as unknown as WorkspaceStyle;
  const palette = style.colors;
  const contrast = (
    foreground: keyof WorkspacePalette,
    background: keyof WorkspacePalette,
    minimum: number,
    hover = false
  ) => {
    const ratio = workspaceContrast(
      palette[foreground],
      hover ? workspaceHover(palette, palette[background]) : palette[background]
    );
    if (ratio < minimum)
      issues.push({
        path: `style.colors.${foreground}`,
        code: "contrast",
        message: `${foreground} on ${background}${hover ? " (hover)" : ""} has contrast ${ratio.toFixed(2)}:1; requires ${minimum}:1.`
      });
  };
  for (const background of ["background", "surface", "recessed", "selection"] as const) {
    for (const foreground of ["heading", "text", "muted", "link"] as const) {
      contrast(foreground, background, 4.5);
      contrast(foreground, background, 4.5, true);
    }
    contrast("controlBorder", background, 3);
    contrast("focus", background, 3);
  }
  if (!workspaceDanger(palette).readable)
    issues.push({
      path: "style.colors",
      code: "contrast",
      message:
        "The surfaces must support readable maintained danger labels together; use a consistently light or dark palette."
    });
  contrast("selectionText", "selection", 4.5);
  contrast("accentText", "accent", 4.5);
  return issues.length ? { kind: "invalid", issues } : { kind: "valid", style };
}
