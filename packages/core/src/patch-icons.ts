/**
 * A patch supplies the ink, never markup. The same small drawing fits the tab, a row and the
 * large mark on the card. Coordinates are on a 24-unit square with a 4-unit margin on each side.
 */
export type PatchIcon = (
  { readonly glyph: string } | { readonly path: string; readonly cutout?: string }
) & {
  readonly tint?: string;
};

export const iconTints = {
  pink: "#ffb7d2",
  yellow: "#ffd35f",
  blue: "#add7ff",
  mint: "#9ce8c3",
  lilac: "#c8b7ff",
  coral: "#ffab85"
};

export const iconGlyphs = {
  brain: {
    path: "M10.8 2.8C8 1 4.8 3.8 5 6.5 1 7.5 1 13 3.5 15 2.7 19 7 23.8 10.8 21ZM13.2 2.8C16 1 19.2 3.8 19 6.5 23 7.5 23 13 20.5 15 21.3 19 17 23.8 13.2 21Z",
    cutout: "M3 13q4-1 4 3M21 11q-5 0-5 4M6 6q0 3 2 3"
  },
  pencil: {
    path: "M2 22l1.5-7.5L16 2a2 2 0 0 1 3 0l3 3a2 2 0 0 1 0 3L9.5 20.5Z",
    cutout: "M13 5l6 6M4 14l6 6"
  },
  building: { path: "M2 21V8L12 2l10 6v13h-8v-6h-4v6Z", cutout: "M7 10h.3m4.5 0h.4m4.5 0h.3" },
  megaphone: { path: "M2 9h4l13-6v17L6 15H2Zm2 7 5 1 1 5H6Z", cutout: "M15 8v7" },
  pulse: { path: "M0 11H5L8 2H11L14 15L16 9H19L20 11H24V15H18L15 22H12L9 10L8 15H0Z" },
  chart: { path: "M2 21V11h5v10Zm7 0V6h5v15Zm7 0V2h5v19Z" },
  target: {
    path: "M12 1a11 11 0 1 1 0 22 11 11 0 1 1 0-22Zm0 4a7 7 0 1 0 0 14 7 7 0 1 0 0-14Zm0 4a3 3 0 1 1 0 6 3 3 0 1 1 0-6Z"
  },
  receipt: { path: "M4 2h16v20l-4-2-4 2-4-2-4 2Z", cutout: "M8 7h8m-8 4h8m-8 4h4" },
  calendar: { path: "M2 5h4V2h3v3h6V2h3v3h4v17H2Zm4 7v3h4v-3Zm8 0v3h4v-3Z", cutout: "M3 9h18" },
  bolt: { path: "M13 1h7l-6 8h8L7 23l3-10H2Z" },
  sliders: {
    path: "M2 4h3V2h4v6H5V7H2Zm9 0h11v3H11Zm-9 7h11v3H2Zm13-2h4v2h3v3h-3v2h-4ZM2 18h5v-2h4v6H7v-1H2Zm11 0h9v3h-9Z"
  },
  check: { path: "M1 12l4-4 5 5L19 3l4 4-13 14Z" },
  book: { path: "M1 4q6-2 10 1v16Q7 18 1 19ZM23 4q-6-2-10 1v16q4-3 10-2Z", cutout: "M16 9l4-1" },
  flag: { path: "M3 2h3v1q4-3 9 0 3 2 7 0v11q-4 2-8 0t-8 0v8H3Z" },
  compass: {
    path: "M12 1a11 11 0 1 1 0 22 11 11 0 1 1 0-22ZM18 6l-9 3-3 9 9-3Zm-6 4a2 2 0 1 1 0 4 2 2 0 1 1 0-4Z"
  },
  layers: {
    path: "M1 7 12 1l11 6-11 6Zm0 5 3-1.6 8 4.5 8-4.5 3 1.6-11 6Zm0 5 3-1.5 8 4.4 8-4.4 3 1.5-11 6Z"
  },
  mail: { path: "M2 4h20v16H2Z", cutout: "M2 6l10 8L22 6" },
  chat: { path: "M2 3h20v15H11l-7 5v-5H2Z", cutout: "M7 10h.2m4.7 0h.2m4.7 0h.2" },
  cloud: { path: "M7 20a6 6 0 0 1-1-12 7 7 0 0 1 13 2 5 5 0 0 1-1 10Z" },
  spark: {
    path: "M10 1Q11 10 20 12 11 14 10 23 8 14 0 12 8 10 10 1ZM19 0Q20 4 24 5 20 6 19 10 18 6 14 5 18 4 19 0Z"
  },
  heart: { path: "M2 7q4-8 10-2 6-6 10 2 3 6-10 15Q-1 13 2 7Z" },
  gift: {
    path: "M1 8h22v5H1Zm2 7h18v7H3ZM4 5C2 0 9-1 12 5c3-6 10-5 8 0l-2 2H6Z",
    cutout: "M12 8v14"
  },
  flame: { path: "M10 1q8 4 8 11l3-4q5 14-9 15Q-1 22 4 9l3 3q4-4 3-11Zm2 11Q5 21 12 21q6-1 0-9Z" },
  globe: {
    path: "M12 1a11 11 0 1 1 0 22 11 11 0 1 1 0-22Z",
    cutout: "M2 12h20M12 2q-9 10 0 20M12 2q9 10 0 20"
  },
  clock: { path: "M12 1a11 11 0 1 1 0 22 11 11 0 1 1 0-22Z", cutout: "M12 5v8l5 3" },
  people: {
    path: "M9 3a4.5 4.5 0 1 1 0 9 4.5 4.5 0 1 1 0-9ZM1 21a8 7 0 0 1 16 0ZM15 5a4 4 0 1 1 0 6q2-3 0-6Zm1 9q7-1 7 7h-4q0-4-3-7Z"
  },
  folder: { path: "M1 4h9l3 3h10v13H1Z", cutout: "M2 10h15" },
  briefcase: { path: "M1 7H7V2H17V7H23V21H1ZM10 5V7H14V5Z", cutout: "M1 10L12 14L23 10M12 13V16" },
  document: { path: "M4 2h10l6 6v14H4Z", cutout: "M14 3v5h5m-11 5h8m-8 4h5" },
  rocket: {
    path: "M2 12l5-5h4q4-5 11-5 0 7-5 11v4l-5 5-1-5-4-4Zm14-6a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 1 0 0-4.6ZM2 22q0-7 4-7 6 6-4 7Z"
  },
  cursor: { path: "M3 2l20 9-9 2 5 7-4 3-5-8-5 6Z" },
  camera: { path: "M2 6h5l2-3h6l2 3h5v15H2Zm10 3a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9Z" },
  key: {
    path: "M16 2a6.5 6.5 0 1 1-2 13l-2 2H9v3H6v2H2v-5l8-8q0-6 6-7Zm1 4a2 2 0 1 0 0 4 2 2 0 1 0 0-4Z"
  },
  pin: {
    path: "M12 1a9 9 0 0 1 9 9q0 6-9 13Q3 16 3 10a9 9 0 0 1 9-9Zm0 5a4 4 0 1 0 0 8 4 4 0 1 0 0-8Z"
  },
  star: { path: "M12 1l3 7 8 1-6 6 2 8-7-4-7 4 2-8-6-6 8-1Z" },
  box: { path: "M1 6 12 1l11 5-11 5Zm1 3 9 4v10l-9-5Zm20 0-9 4v10l9-5Z" }
} as const;

export type Glyph = keyof typeof iconGlyphs;
export const isGlyph = (key: string): key is Glyph => Object.hasOwn(iconGlyphs, key);
type Tint = keyof typeof iconTints;
export const isTint = (key: string): key is Tint => Object.hasOwn(iconTints, key);

export interface IconDrawing {
  readonly background: string;
  readonly path: string;
  readonly cutout?: string;
}

const arity: Readonly<Record<string, number>> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0
};

// Accept only path data. Bound coordinates and check command groups, including the two flags
// of an arc. A filled silhouette needs more than a move and a straight line.
const validPath = (value: unknown, filled: boolean): boolean => {
  if (typeof value !== "string" || value.length > 1024 || !/^[Mm]/.test(value)) return false;
  const token = /[a-zA-Z]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
  let command = "";
  let count = 0;
  let weight = 0;
  let index = 0;
  const complete = () => command === "Z" || (count > 0 && count % arity[command]! === 0);
  while (index < value.length) {
    if (value[index] === " ") {
      index++;
      continue;
    }
    const comma = value[index] === ",";
    if (comma) {
      if (count === 0) return false;
      while (value[++index] === " ") {
        /* skip spaces */
      }
    }
    token.lastIndex = index;
    const part = token.exec(value)?.[0];
    if (!part) return false;
    index = token.lastIndex;
    const upper = part.toUpperCase();
    if (Object.hasOwn(arity, upper)) {
      if (comma || (command && !complete())) return false;
      command = upper;
      count = 0;
    } else {
      if (command === "Z" || !(Math.abs(Number(part)) <= 1024)) return false;
      if (command === "A" && (count % 7 === 3 || count % 7 === 4) && !/^[01]$/.test(part))
        return false;
      count++;
      if (count % arity[command]! === 0 && !(command === "M" && count === 2)) {
        weight += arity[command]! > 2 ? 2 : 1;
      }
    }
  }
  return complete() && weight >= (filled ? 2 : 1);
};

// Custom company colors keep a minimum 4.5:1 contrast against Patchy's dark ink.
const validTint = (tint: unknown): boolean => {
  if (typeof tint !== "string") return false;
  if (isTint(tint)) return true;
  if (!/^#[a-fA-F0-9]{6}$/.test(tint)) return false;
  const channel = (at: number) => {
    const n = parseInt(tint.slice(at, at + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) >= 0.201;
};

export const isPatchIcon = (value: unknown): value is PatchIcon => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if ("tint" in value && !validTint(value.tint)) return false;
  if ("glyph" in value)
    return (
      typeof value.glyph === "string" &&
      isGlyph(value.glyph) &&
      Object.keys(value).every((key) => key === "glyph" || key === "tint")
    );
  return (
    "path" in value &&
    validPath(value.path, true) &&
    (!("cutout" in value) || validPath(value.cutout, false)) &&
    Object.keys(value).every((key) => key === "path" || key === "cutout" || key === "tint")
  );
};

// Specific jobs before general ones, so e.g. a sales pulse and a sales forecast differ.
// Unknown names get abstract shapes, never an unrelated business symbol.
const keywords: ReadonlyArray<readonly [Glyph, string]> = [
  ["check", "review approve approval approvals checklist tasks todo reconcile verification"],
  ["pulse", "pulse health heartbeat uptime status"],
  ["brain", "brain memory knowledge"],
  ["pencil", "draw drawing sketch design whiteboard canvas"],
  ["building", "founders office headquarters"],
  ["megaphone", "gtm marketing outreach campaigns campaign announcements"],
  ["chart", "trading analytics dashboard metrics stats forecast revenue reports reporting"],
  ["target", "sales pipeline leads deals crm targets prospects business"],
  [
    "receipt",
    "reconciliation spend expenses expense ledger invoices invoice budget finance billing payroll payments"
  ],
  ["building", "hq"],
  ["sliders", "operations ops control settings admin"],
  ["compass", "strategy roadmap planning"],
  ["calendar", "calendar schedule scheduling bookings events shifts"],
  ["clock", "time timesheet timer history restore"],
  ["mail", "email inbox mail newsletter"],
  ["chat", "chat messages feedback support helpdesk comments"],
  ["cloud", "cloud azure storage"],
  ["flame", "diwali lights incident incidents fire"],
  ["gift", "christmas gifts birthday holidays"],
  ["bolt", "button automation automations live"],
  ["heart", "kudos thanks recognition wellness"],
  ["book", "book handbook wiki guide docs library training"],
  ["people", "team teams people hiring directory members contacts recruiting hr"],
  ["folder", "folder files archive assets"],
  ["globe", "website web site browser domains"],
  ["pin", "locations location map travel places"],
  ["key", "access login security permissions passwords"],
  ["camera", "photos gallery camera images"],
  ["rocket", "launch releases deploy deployment"],
  ["flag", "milestones goals checkpoint war"],
  ["document", "notes document documents brief forms form"],
  ["briefcase", "clients accounts projects"]
];

const jobs = keywords.map(([glyph, words]) => ({ glyph, words: words.split(" ") }));
const colors = Object.keys(iconTints) as Tint[];
const abstract = ["spark", "layers", "box", "star", "cursor", "compass"] as const;

/** Stable across users, companies and edits to a patch's title or description. */
export function automaticIcon(name: string, tier: number) {
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  const words = new Set(name.toLowerCase().split("-"));
  const match = jobs.find((job) => job.words.some((word) => words.has(word)));
  const glyph = match?.glyph ?? (tier === 1 ? "document" : abstract[hash % abstract.length]!);
  return { glyph, tint: colors[(hash >>> 16) % colors.length]! };
}

export const resolveIcon = (name: string, tier: number, icon?: PatchIcon): IconDrawing => {
  const fallback = automaticIcon(name, tier);
  const mark = icon ?? fallback;
  const tint = mark.tint ?? fallback.tint;
  const { path, cutout }: Omit<IconDrawing, "background"> =
    "glyph" in mark ? iconGlyphs[isGlyph(mark.glyph) ? mark.glyph : fallback.glyph] : mark;
  return {
    background: isTint(tint) ? iconTints[tint] : tint,
    path,
    ...(cutout === undefined ? {} : { cutout })
  };
};
