// @effect-diagnostics globalConsole:off — Page code has no Effect runtime; warnings are for the builder's console.
/**
 * What `patchy/hotkeys` adds to TanStack Hotkeys at runtime, in Patchy's words: the reserved
 * chord, the duplicate warning, which chords edit text and which hotkeys the viewer's setting
 * stops. Internal: `hotkeys.ts` is the public entry and applies these when its hooks register.
 */
import { normalizeHotkey, parseHotkey, type HotkeyChord } from "@tanstack/preact-hotkeys";

/**
 * Patchy keeps this chord for its switcher. The relay Patchy puts ahead of every patch's code
 * claims it, so a registration for it could never fire: `Hotkey` refuses it at compile time and
 * `permitted` leaves it out. Nothing here forwards it; the relay alone tells the shell.
 */
const reservedChord = "Mod+Shift+K";

/** A hotkey's steps, split on spaces. A lone trailing lowercase letter is the same key as its capital. */
export const steps = (hotkey: string): string[] =>
  hotkey
    .trim()
    .split(/\s+/)
    .map((step) =>
      step.replace(
        /(^|\+)([a-z])$/,
        (_, before: string, letter: string) => before + letter.toUpperCase()
      )
    );

// Whether each hotkey seen binds the reserved chord. Normalizing reads the platform from the
// navigator, which costs enough to matter for a page that renders 50 hotkeys many times a second.
const reserves = new Map<string, boolean>();
const reserved = (hotkey: string): boolean => {
  let found = reserves.get(hotkey);
  if (found === undefined) {
    found = steps(hotkey).some((step) => normalizeHotkey(step) === reservedChord);
    reserves.set(hotkey, found);
  }
  return found;
};

// Physical keys that type text: letters, digits, the numpad's digits, operators and symbols,
// punctuation and Space. A hotkey names one only through a cast, as `"[KeyA]"`.
const typingCode =
  /^(Key[A-Z]|Digit\d|Numpad(\d|Add|Subtract|Multiply|Star|Divide|Decimal|Comma|Equal|Hash|Paren(Left|Right))|Backquote|Minus|Equal|Bracket(Left|Right)|Backslash|Semicolon|Quote|Comma|Period|Slash|Intl(Backslash|Ro|Yen)|Space)$/;

// Whether each hotkey seen types text at every step, cached as `reserves` is.
const typing = new Map<string, boolean>();
const typesText = (hotkey: string): boolean => {
  let found = typing.get(hotkey);
  if (found === undefined) {
    found = steps(hotkey).every((step) => {
      const chord = parseHotkey(step as HotkeyChord);
      if (chord.ctrl || chord.alt || chord.meta) return false;
      return chord.code === undefined
        ? chord.key === "Space" || [...chord.key].length === 1
        : typingCode.test(chord.code);
    });
    typing.set(hotkey, found);
  }
  return found;
};

/**
 * Whether a hotkey is a character shortcut, which a viewer who turns single-key shortcuts off
 * stops. TanStack does the stopping, in `suspendCharacterKeys`; this says the same of a hotkey for
 * the sheet, which draws a stopped command's keys as off. It is when every step, as TanStack
 * parses it, is a key that types text: a letter, digit, symbol or Space, Shift or not, with no
 * Mod, Ctrl or Alt anywhere in the hotkey. A character typed with AltGr or reached through a dead
 * key's position counts, and so do the numpad's digits and operators. Named keys, the arrows and
 * Home a numpad sends without NumLock among them, don't, and neither does a sequence with one. A
 * hotkey `within` an element is exempt, as its keys work only while focus is there, unless the
 * element is the page's body or root.
 */
export const characterShortcut = (hotkey: string, within: Element | undefined): boolean =>
  typesText(hotkey) &&
  (within === undefined ||
    within === within.ownerDocument.body ||
    within === within.ownerDocument.documentElement);

const editing =
  /^Mod\+(?:[ACVXYZ]|Shift\+[VZ]|(?:Shift\+)?(?:Backspace|Delete|Arrow(?:Left|Right|Up|Down)|Home|End))$/;

/**
 * Whether a hotkey is a chord a text field edits with: Mod with A, C, X, V, Z or Y, Mod+Shift
 * with Z or V, and Mod, Shift or not, with Backspace, Delete, an arrow, Home or End. TanStack
 * fires every Mod chord from a text field, so `hotkeys.ts` asks it to leave these to the field. A
 * sequence is read by its first step, as TanStack reads one.
 */
export const editsText = (hotkey: string): boolean => editing.test(steps(hotkey)[0] ?? "");

const refused = new Set<string>();

/**
 * The bindings that may register. One with a step that binds the reserved chord on this
 * platform, in any spelling, can only arrive through a cast; it is left out and warned about
 * once.
 */
export const permitted = <T extends { readonly hotkey: string }>(bindings: ReadonlyArray<T>): T[] =>
  bindings.filter(({ hotkey }) => {
    if (!reserved(hotkey)) return true;
    if (!refused.has(hotkey)) {
      refused.add(hotkey);
      // oxlint-disable-next-line no-console -- the warning is for the builder, in the page's console.
      console.warn(
        `patchy/hotkeys: "${hotkey}" isn't registered. Patchy keeps ${reservedChord} for its own shortcuts; choose another chord.`
      );
    }
    return false;
  });

/** A mounted hotkey as the duplicate check sees it. A sequence's steps are joined by a space. */
export interface Mounted {
  readonly scope: string;
  /** Where it listens: `"page"`, or a name for the one element it is `within`. */
  readonly place: string;
  readonly hotkey: string;
  readonly label?: string | undefined;
  readonly enabled: boolean;
}

const name = (hotkey: Mounted) =>
  hotkey.label === undefined ? "an unlabelled hotkey" : `"${hotkey.label}"`;

/**
 * A warning for each enabled hotkey that shares its hotkey, scope and place with an earlier one,
 * since both fire. Pairs already in `warned` are skipped; the returned ones are added to it.
 */
export const duplicateWarnings = (mounted: Iterable<Mounted>, warned: Set<string>): string[] => {
  const first = new Map<string, Mounted>();
  const warnings: string[] = [];
  for (const hotkey of mounted) {
    if (!hotkey.enabled) continue;
    const key = `${hotkey.scope}\n${hotkey.place}\n${hotkey.hotkey}`;
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, hotkey);
      continue;
    }
    const pair = `${key}\n${earlier.label}\n${hotkey.label}`;
    if (warned.has(pair)) continue;
    warned.add(pair);
    const where = hotkey.place === "page" ? "in the same scope" : "within the same element";
    warnings.push(
      `patchy/hotkeys: ${name(earlier)} and ${name(hotkey)} both use ${hotkey.hotkey} ${where}, so both fire on each press.`
    );
  }
  return warnings;
};
