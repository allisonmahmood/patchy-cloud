// @effect-diagnostics globalConsole:off globalTimers:off — Page code has no Effect runtime; warnings are for the builder's console.
/**
 * Keyboard shortcuts for Patchy pages.
 *
 * Patchy's own API. Pages write `"Mod+K"`, `"?"` or `"G H"` and never see TanStack Hotkeys,
 * which does the matching underneath; an upstream change is absorbed here, not in patches.
 */
// The adapter's `formatForDisplay` is deprecated for components; the core's is the same function.
import { formatForDisplay } from "@tanstack/hotkeys";
import {
  createHotkeyBindings,
  prepareHotkeyDefinitions,
  type AdapterHotkeyDefinition
} from "@tanstack/hotkeys/adapter";
import {
  HotkeysProvider,
  detectPlatform,
  getHotkeyManager,
  matchesKeyboardEvent,
  parseHotkey,
  useDefaultHotkeysOptions,
  useHotkeyRegistrations,
  type HotkeyChord,
  type HotkeyRegistrationView
} from "@tanstack/preact-hotkeys";
import { Fragment, createElement, createPortal, type ComponentChildren, type JSX } from "preact";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  characterShortcut,
  duplicateWarnings,
  fieldKeeps,
  focusedField,
  permitted,
  steps,
  type Mounted
} from "./hotkeyRules.js";
import { addSheetStyles, narrowest, sections, type Placed } from "./hotkeySheet.js";
import { keepTabInModals } from "./modalTab.js";
import {
  askShell,
  shortcutSetting,
  subscribeShortcutSetting,
  type ShortcutSetting
} from "./shortcutSetting.js";

type Letter =
  | "A"
  | "B"
  | "C"
  | "D"
  | "E"
  | "F"
  | "G"
  | "H"
  | "I"
  | "J"
  | "K"
  | "L"
  | "M"
  | "N"
  | "O"
  | "P"
  | "Q"
  | "R"
  | "S"
  | "T"
  | "U"
  | "V"
  | "W"
  | "X"
  | "Y"
  | "Z";
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
type Named =
  | "Enter"
  | "Escape"
  | "Space"
  | "Tab"
  | "Backspace"
  | "Delete"
  | "ArrowUp"
  | "ArrowDown"
  | "ArrowLeft"
  | "ArrowRight"
  | "Home"
  | "End"
  | "PageUp"
  | "PageDown"
  | `F${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12}`;
// Every ASCII symbol. TanStack reads a trailing `+` as the key, so `"+"` and `"Mod++"` parse.
type Punctuation =
  | "!"
  | '"'
  | "#"
  | "$"
  | "%"
  | "&"
  | "'"
  | "("
  | ")"
  | "*"
  | "+"
  | ","
  | "-"
  | "."
  | "/"
  | ":"
  | ";"
  | "<"
  | "="
  | ">"
  | "?"
  | "@"
  | "["
  | "\\"
  | "]"
  | "^"
  | "_"
  | "`"
  | "{"
  | "|"
  | "}"
  | "~";

/** A key as written in a hotkey. Letters match either case; a symbol is the character it types. */
export type Key = Letter | Lowercase<Letter> | Digit | Named | Punctuation;

// Patchy keeps it for its switcher, and the page never hears it.
type Reserved = "Mod+Shift+K" | "Mod+Shift+k";

/**
 * One chord. `Mod` is ⌘ on a Mac and Ctrl elsewhere. Modifiers come in this order: Mod, Alt,
 * Shift. Patchy keeps `Mod+Shift+K`.
 */
export type Chord = Exclude<`${"" | "Mod+"}${"" | "Alt+"}${"" | "Shift+"}${Key}`, Reserved>;

type Steps<S extends string> = S extends `${infer Step} ${infer Rest}`
  ? [Step, ...Steps<Rest>]
  : [S];
// Other names for Mod's keys, which a chord writes as Mod.
type ModName = "Ctrl" | "Control" | "Cmd" | "Command" | "Meta";
type Refusal<Step extends string> = Step extends Reserved
  ? `'${Step}' is kept by Patchy for its own shortcuts: choose another chord`
  : Step extends `${ModName}+${infer Rest}`
    ? `Mod+${Rest}` extends Reserved
      ? `'Mod+${Rest}' is kept by Patchy for its own shortcuts: choose another chord`
      : `'${Step}' isn't a chord: write 'Mod+${Rest}', which is ⌘ on a Mac and Ctrl elsewhere`
    : `'${Step}' isn't a chord: write keys like 'Mod+K', 'Escape', '?' or 'G H', modifiers in the order Mod, Alt, Shift`;
type FirstRefusal<T extends readonly string[]> = T extends readonly [
  infer Step extends string,
  ...infer Rest extends string[]
]
  ? Step extends Chord
    ? FirstRefusal<Rest>
    : Refusal<Step>
  : never;
// A space too many would otherwise read as an empty step.
type Problem<S extends string> = S extends `${string}  ${string}` | ` ${string}` | `${string} `
  ? `'${S}' isn't a hotkey: separate its steps with one space, as in 'G H'`
  : FirstRefusal<Steps<S>>;

/**
 * A chord such as `"Mod+K"` or `"?"`, or a sequence of chords separated by single spaces,
 * such as `"G H"`. A string that isn't one becomes an error naming the step to fix.
 */
export type Hotkey<S extends string> = [Problem<S>] extends [never] ? S : Problem<S>;

// Modifiers alone, for a hint such as "⌘ scroll".
type Modifiers = "Mod" | "Alt" | "Shift" | "Mod+Alt" | "Mod+Shift" | "Alt+Shift" | "Mod+Alt+Shift";

// What the display helpers take: a hotkey, modifiers alone, or a string that isn't a literal,
// such as a `useHotkeyList` row's. A literal that is none of these names the step to fix.
type Shown<S extends string> = string extends S ? S : S extends Modifiers ? S : Hotkey<S>;

export interface HotkeyOptions {
  /** What the hotkey does, in the viewer's words. Labelled hotkeys appear in `useHotkeyList`. */
  readonly label?: string;
  /** The heading `HotkeySheet` lists it under. Ungrouped hotkeys are listed under General. */
  readonly group?: string;
  /** While false, the hotkey stays mounted but doesn't fire or list. Defaults to true. */
  readonly enabled?: boolean;
  /**
   * Fire on the keys a focused control uses, such as a button's Enter or a checkbox's Space. In
   * text fields true changes nothing: by default Mod chords and Escape fire there and other keys
   * wait. False makes the hotkey wait in every text field, even one it is `within`.
   */
  readonly whileTyping?: boolean;
  /**
   * Holding a chord's keys fires it again with each key repeat. Set false to fire once per
   * press. A sequence fires once per completion either way. Defaults to true.
   */
  readonly repeat?: boolean;
  /**
   * Fire only while focus is on this element or inside it, as CSS `:focus-within` reads it, for
   * keys that belong to one part of the page: arrows in a list, Enter in an inline editor. The
   * narrowest place wins: an element's hotkey beats the same keys in a dialog or on the page,
   * and a key it doesn't take goes on to them. Pass the element's ref; until the element
   * renders, the hotkey isn't registered. The ref is read after each render of the component
   * that registers the hotkey, so an element that changes because only a child re-rendered is
   * picked up at this component's next render.
   */
  readonly within?: { readonly current: Element | null };
}

export interface HotkeyBinding<S extends string> extends HotkeyOptions {
  readonly hotkey: Hotkey<S>;
  readonly run: (event: KeyboardEvent) => void;
}

// A binding after its hotkey passed the type check, with what only Patchy's own bindings set.
type Checked = HotkeyOptions & {
  readonly hotkey: string;
  readonly run: (event: KeyboardEvent) => void;
  /**
   * Whether the viewer's setting stops it, for the sheet's copy of a command, which listens on the
   * page but keeps the place of the command it copies. Others work it out from where they listen.
   */
  readonly character?: boolean;
};

type Within = NonNullable<HotkeyOptions["within"]>;

// Our Chord type is the contract; TanStack parses the same names at runtime.
const toTanStack = (hotkey: string): HotkeyChord | ReadonlyArray<HotkeyChord> => {
  const split = steps(hotkey) as HotkeyChord[];
  return split.length === 1 ? split[0]! : split;
};

// Keys a hotkey of Patchy's took. One something else already prevented stands every hotkey down;
// one Patchy took doesn't, so `G` beside `G H` fires on every `G H`.
const consumed = new WeakSet<Event>();

/**
 * Whether a hotkey listening on `target` may take this key: not one something else already
 * handled, and not one the focused field keeps from it. Chords ask in their callback; TanStack
 * asks for each sequence step, as `allowStep`, also while it works out which sequence a key
 * continues, so this only looks.
 */
const eligible = (
  event: KeyboardEvent,
  target: EventTarget | null,
  whileTyping: boolean | undefined
): boolean => {
  if (event.defaultPrevented && !consumed.has(event)) return false;
  const focused = focusedField(document);
  return (
    focused === undefined ||
    !fieldKeeps(
      event,
      focused.field,
      { within: target === focused.element, whileTyping },
      detectPlatform() === "mac"
    )
  );
};

// A hotkey takes the key: the browser's own action for it stops, and it is marked as Patchy's. A
// chord does this in its callback, and a sequence for each step it takes, as `onStep`.
const consume = (event: KeyboardEvent) => {
  consumed.add(event);
  event.preventDefault();
};

// From the metadata TanStack keeps for a labelled registration to the binding's `run` as last
// rendered, so the sheet can run what it lists. A registration holds an older metadata object or
// an equal newer one, which TanStack swaps in without telling subscribers; both lead to the same
// `run`.
const runs = new WeakMap<object, (event: KeyboardEvent) => void>();

// What a binding registers. Its callback runs `current()`, the binding as last rendered, so a
// render that changes only `run` or `repeat` leaves the registration as it is. `shape` names
// every field read here besides those two and `within`, whose element is compared on its own.
const definition = (binding: Checked, current: () => Checked): AdapterHotkeyDefinition<Within> => {
  const sequence = steps(binding.hotkey).length > 1;
  const meta =
    binding.label === undefined ? undefined : { name: binding.label, group: binding.group };
  if (meta !== undefined) runs.set(meta, (event) => current().run(event));
  const character =
    binding.character ?? characterShortcut(binding.hotkey, binding.within?.current ?? undefined);
  // While the viewer has single-key shortcuts off, a character shortcut fires nothing, takes no
  // key and steps no sequence. It is read as each key arrives and never through `enabled`, so the
  // hotkey stays listed.
  const stopped = () => character && !shortcutSetting().on;
  return {
    hotkey: toTanStack(binding.hotkey),
    callback: (event) => {
      // Patchy consumes a chord itself, once it knows the key is the hotkey's to take; TanStack's
      // own consume would come too late to leave a key to a field. A sequence's steps are
      // consumed as TanStack takes each one, and its last stops propagation there.
      if (!sequence) {
        if (stopped() || !eligible(event, event.currentTarget, binding.whileTyping)) return;
        consume(event);
        event.stopPropagation();
      }
      // Each repeat of a held key is kept from the page either way. Whether this keydown is one
      // is the event's to say: TanStack's `requireReset` is per registration, and a component
      // that remounts while the key is held registers afresh.
      const { run, repeat } = current();
      if (repeat === false && event.repeat) return;
      run(event);
    },
    options: {
      enabled: binding.enabled ?? true,
      ignoreInputs: binding.whileTyping === undefined ? "auto" : !binding.whileTyping,
      preventDefault: false,
      ...(sequence
        ? {
            allowStep: (event: KeyboardEvent, target: EventTarget) =>
              !stopped() && eligible(event, target, binding.whileTyping),
            onStep: consume
          }
        : { stopPropagation: false }),
      // TanStack's own warning names options this API doesn't have; ours follows registration.
      conflictBehavior: "allow",
      ...(binding.within === undefined ? {} : { target: binding.within }),
      ...(meta === undefined ? {} : { meta })
    }
  };
};

// Everything `definition` registers apart from the callback and the element. While it and the
// element hold, so does each registration.
const shape = (bindings: ReadonlyArray<Checked>): string =>
  JSON.stringify(
    bindings.map(({ hotkey, label, group, enabled, whileTyping, character }) => [
      hotkey,
      label,
      group,
      enabled,
      whileTyping,
      character
    ])
  );

type Target = HotkeyRegistrationView["target"];

let places = 0;
const placeNames = new WeakMap<Element, string>();
// The page, or a name for the element a hotkey is `within`.
const placeOf = (target: Target): string => {
  if (!(target instanceof Element)) return "page";
  let name = placeNames.get(target);
  if (name === undefined) placeNames.set(target, (name = `element ${++places}`));
  return name;
};

// A TanStack registration, or its view, as the duplicate check, `useHotkeyList` and the sheet read it.
const mounted = ({
  hotkey,
  options,
  target
}: Pick<HotkeyRegistrationView, "hotkey" | "options" | "target">): Mounted => ({
  scope: options.scope ?? "global",
  place: placeOf(target),
  hotkey: typeof hotkey === "string" ? hotkey : hotkey.join(" "),
  label: options.meta?.name,
  enabled: options.enabled !== false
});

const warned = new Set<string>();
let checking = false;
// Preact runs a commit's effects one component after another in a single task, so while two
// siblings swap keys, both hold the same one until the second updates. One check, in a
// microtask after them all, sees where every hook landed.
const checkDuplicates = () => {
  if (checking) return;
  checking = true;
  queueMicrotask(() => {
    checking = false;
    const registrations = [...getHotkeyManager().registrations.state.values()].map(mounted);
    // oxlint-disable-next-line no-console -- the warning is for the builder, in the page's console.
    for (const warning of duplicateWarnings(registrations, warned)) console.warn(warning);
  });
};

// Registers a component's hotkeys from the commit that mounts it to the one that removes it, in
// layout effects, as TanStack's `useHotkeys` also does. Unlike that hook, a commit that changes no
// binding's shape or element, such as a whiteboard's on each collaborator's move, leaves the
// registrations alone: TanStack parses every hotkey again on each update. One that does updates
// the same registrations in place, so it doesn't restart a sequence. It leaves out bindings of
// Patchy's reserved chord, reads the `within` refs at each commit, which Preact has set by then,
// and checks for duplicates once every hook has landed. `scope` puts the hotkeys in a scope of
// Patchy's own instead of the enclosing `HotkeyScope`'s.
function useBindings(bindings: ReadonlyArray<Checked>, scope?: string): void {
  const kept = permitted(bindings);
  // A `HotkeyScope` above puts its scope here.
  const enclosing = useDefaultHotkeysOptions().hotkey?.scope;
  const placed = scope ?? enclosing;
  const [registered] = useState(createHotkeyBindings);
  const latest = useRef(kept);
  const last = useRef<{ readonly shape: string; readonly elements: ReadonlyArray<unknown> }>(
    undefined
  );
  useLayoutEffect(() => {
    latest.current = kept;
    const now = {
      shape: JSON.stringify([placed, shape(kept)]),
      elements: kept.map((binding) => binding.within?.current)
    };
    const before = last.current;
    if (
      before?.shape === now.shape &&
      before.elements.every((element, index) => element === now.elements[index])
    )
      return;
    last.current = now;
    registered.update(
      prepareHotkeyDefinitions(
        kept.map((binding, index) => definition(binding, () => latest.current[index]!)),
        {
          ...(placed === undefined ? {} : { defaults: { scope: placed } }),
          resolveTarget: (within: Within) => within.current
        }
      )
    );
    checkDuplicates();
  });
  useLayoutEffect(() => () => registered.destroy(), [registered]);
}

/**
 * Run `run` when the viewer presses `hotkey`, while the calling component is mounted.
 *
 * ```tsx
 * useHotkey("G H", () => patchy.route.set("/"), { label: "Go home" });
 * useHotkey("Mod+K", openSearch, { label: "Search" });
 * useHotkey("Enter", save, { within: field });
 * ```
 */
export function useHotkey<const S extends string>(
  hotkey: Hotkey<S>,
  run: (event: KeyboardEvent) => void,
  options: HotkeyOptions = {}
): void {
  useBindings([{ ...options, hotkey, run }]);
}

/** Several hotkeys in one call, for lists that change length, such as one per menu item. */
export function useHotkeys<const T extends readonly string[]>(bindings: {
  readonly [I in keyof T]: HotkeyBinding<T[I]>;
}): void {
  useBindings(bindings as ReadonlyArray<Checked>);
}

// The shortcuts sheet's openers listen in this scope, which every `HotkeyScope` lets through, so
// the sheet opens over a dialog and lists the dialog's commands.
const sheetOpener = "patchy-hotkey-sheet";

/**
 * While mounted, only the hotkeys registered inside it fire, for a dialog: the rest of the
 * page's hotkeys, sequences included, wait until it unmounts. The shortcuts sheet still opens.
 */
export function HotkeyScope(props: { readonly children: ComponentChildren }): JSX.Element {
  const scope = useId();
  const parent = useDefaultHotkeysOptions().hotkey?.scope;
  // Holds back every hotkey outside this scope except the sheet's openers, from the commit that
  // mounts it to the one that removes it. TanStack's provider, given `scope` and `exclusive`, has
  // done the same in a layout effect since 0.19.2; this activation predates that.
  useLayoutEffect(
    () => getHotkeyManager().activateScope(scope, { exclusive: { allow: [sheetOpener] }, parent }),
    [scope, parent]
  );
  // Without a `scope` prop the provider activates nothing; it only puts its hotkeys in ours.
  const defaultOptions = useMemo(() => ({ hotkey: { scope } }), [scope]);
  return createElement(HotkeysProvider, { defaultOptions, children: props.children });
}

// Their symbols, ↵ ␣ ⌫ ⌦ ⇥, are a Mac's; elsewhere these keys read as words, as in "Ctrl+Enter".
const words = {
  Enter: "Enter",
  Space: "Space",
  Backspace: "Backspace",
  Delete: "Delete",
  Tab: "Tab"
};

const display = () => {
  const platform = detectPlatform();
  return platform === "mac" ? { platform } : { platform, keyLabels: words };
};

/**
 * How the viewer's keyboard writes a hotkey: `"⌘ K"` on a Mac, `"Ctrl+K"` elsewhere, `"G H"`.
 * Modifiers alone, such as `"Mod"`, are written too, for a hint like "⌘ scroll".
 */
export function formatHotkey<const S extends string>(hotkey: Shown<S>): string {
  return formatForDisplay(toTanStack(hotkey), display());
}

/** The keys of each step, for drawing keycaps: `"Mod+K"` is `[["⌘", "K"]]` on a Mac. */
export function hotkeyKeys<const S extends string>(
  hotkey: Shown<S>
): ReadonlyArray<ReadonlyArray<string>> {
  return steps(hotkey).map((step) =>
    formatForDisplay(step as HotkeyChord, { ...display(), parts: true })
  );
}

export interface ListedHotkey {
  readonly hotkey: string;
  readonly label: string;
  /** Its `group` option, when it has one. */
  readonly group?: string;
}

/**
 * Every labelled, enabled hotkey that is mounted, for a shortcuts sheet of the page's own. It
 * includes hotkeys a `HotkeyScope` is holding back, such as the page's under a dialog's, and
 * those `within` an element that doesn't have focus.
 */
export function useHotkeyList(): ReadonlyArray<ListedHotkey> {
  return useHotkeyRegistrations().flatMap((registration) => {
    const { hotkey, label, enabled } = mounted(registration);
    const group = registration.options.meta?.group;
    if (!enabled || label === undefined) return [];
    return [group === undefined ? { hotkey, label } : { hotkey, label, group }];
  });
}

// Each step's keys as keycaps, with "then" between a sequence's steps. Keys the viewer's setting
// stops are drawn inactive and said to be off.
const keycaps = (hotkey: string, off = false) => [
  createElement(
    "span",
    { class: "hotkey-keys" },
    hotkeyKeys(hotkey).flatMap((keys, step) => [
      step > 0 && createElement("span", { class: "hotkey-then" }, "then"),
      // A symbol outside ASCII, such as ⌘, draws larger than a letter.
      ...keys.map((key) =>
        createElement(
          "kbd",
          {
            class: `hotkey-key${/^[^ -~]$/.test(key) ? " hotkey-symbol" : ""}${off ? " hotkey-key-off" : ""}`
          },
          key
        )
      )
    ])
  ),
  off && createElement("span", { class: "hotkey-hidden" }, ", key off")
];

/** A row the sheet lists, and whether the viewer's setting stops its keys where they listen. */
interface Row extends ListedHotkey {
  readonly character: boolean;
}

/** A command the sheet lists: a labelled hotkey that works where focus was, and its `run`. */
interface Command extends Row {
  readonly run: (event: KeyboardEvent) => void;
}

// What the text selection was in the focused element: a text field's range, or the page's.
type Selected =
  | {
      readonly start: number;
      readonly end: number;
      readonly direction: "forward" | "backward" | "none";
    }
  | {
      readonly anchor: Node;
      readonly anchorOffset: number;
      readonly focus: Node;
      readonly focusOffset: number;
    };

/** Where the viewer was as the sheet opened: what had focus, its selection, its dialog. */
interface From {
  readonly focus: Element | null;
  readonly selection: Selected | undefined;
  readonly dialog: Element | null;
  /** The scopes held back before the sheet's own: the page's, under a dialog. */
  readonly heldBack: ReadonlySet<string>;
}

const selectionOf = (focus: Element | null): Selected | undefined => {
  if (focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement) {
    const { selectionStart: start, selectionEnd: end, selectionDirection } = focus;
    return start === null || end === null
      ? undefined
      : { start, end, direction: selectionDirection ?? "none" };
  }
  // Only a selection inside it: putting back one elsewhere, as in an editor beside a toolbar
  // button, would take focus from the button.
  const selection = document.getSelection();
  return focus !== null &&
    selection?.anchorNode &&
    selection.focusNode &&
    focus.contains(selection.anchorNode) &&
    focus.contains(selection.focusNode)
    ? {
        anchor: selection.anchorNode,
        anchorOffset: selection.anchorOffset,
        focus: selection.focusNode,
        focusOffset: selection.focusOffset
      }
    : undefined;
};

const where = (): From => {
  const focus = document.activeElement;
  return {
    focus,
    selection: selectionOf(focus),
    dialog: focus?.closest("dialog, [role=dialog], [role=alertdialog]") ?? null,
    heldBack: new Set(getHotkeyManager().scopes.state.suspended)
  };
};

// The modal `<dialog>` around an element, or the page's body outside one. A modal dialog makes the
// rest of the page inert, so a live region outside it goes unheard.
const modalAround = (element: Element | null): Element =>
  element?.closest("dialog:modal") ?? document.body;

const focusable = (element: Element | null): element is HTMLElement | SVGElement =>
  element instanceof HTMLElement || element instanceof SVGElement;

// Focus and the selection back where the viewer was, or `rescue` when that element is gone.
const restore = (from: From): void => {
  const { focus, selection } = from;
  if (!focusable(focus) || !focus.isConnected) return rescue(from);
  focus.focus({ preventScroll: true });
  if (selection === undefined) return;
  if ("start" in selection) {
    if (focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement)
      focus.setSelectionRange(selection.start, selection.end, selection.direction);
  } else if (selection.anchor.isConnected && selection.focus.isConnected)
    document
      .getSelection()
      ?.setBaseAndExtent(
        selection.anchor,
        selection.anchorOffset,
        selection.focus,
        selection.focusOffset
      );
};

// While the element the viewer was on is gone and focus fell to the page's body, focus goes to its
// dialog, made focusable for it. With no dialog, it stays on the body, the page's root.
const rescue = (from: From): void => {
  const { focus, dialog } = from;
  const lost = document.activeElement === null || document.activeElement === document.body;
  if (focus?.isConnected || !lost || !focusable(dialog) || !dialog.isConnected) return;
  if (!dialog.hasAttribute("tabindex")) dialog.setAttribute("tabindex", "-1");
  dialog.focus({ preventScroll: true });
};

// A keydown for a hotkey's last step, for a command run from its button.
const pressed = (hotkey: string): KeyboardEvent => {
  const { key, ctrl, shift, alt, meta } = parseHotkey(steps(hotkey).at(-1) as HotkeyChord);
  return new KeyboardEvent("keydown", {
    key,
    ctrlKey: ctrl,
    shiftKey: shift,
    altKey: alt,
    metaKey: meta,
    cancelable: true
  });
};

// How deep an element sits, for which of two around focus is the narrower.
const depth = (element: Element): number => {
  let count = 0;
  for (let node = element.parentNode; node !== null; node = node.parentNode) count++;
  return count;
};

/**
 * The commands for the current context: the labelled hotkeys that work where the viewer was, so
 * not held back there, on the page or `within` an element around focus, the narrowest for each
 * hotkey. Neither the sheet's own scope nor its openers are commands.
 */
const commandsFor = (
  registrations: ReadonlyArray<HotkeyRegistrationView>,
  from: From,
  own: string | undefined
): Command[] =>
  narrowest(
    registrations.flatMap((registration): Array<Command & Placed> => {
      const { hotkey, label, enabled, scope } = mounted(registration);
      const meta = registration.options.meta;
      const run = meta === undefined ? undefined : runs.get(meta);
      const { target } = registration;
      const element = target instanceof Element ? target : undefined;
      if (
        !enabled ||
        label === undefined ||
        run === undefined ||
        scope === own ||
        scope === sheetOpener ||
        from.heldBack.has(scope) ||
        (element !== undefined && !element.contains(from.focus))
      )
        return [];
      const group = meta?.group;
      const placed = {
        hotkey,
        label,
        run,
        character: characterShortcut(hotkey, element),
        depth: element === undefined ? -1 : depth(element)
      };
      return [group === undefined ? placed : { ...placed, group }];
    })
  );

// Whether a hotkey uses the sheet's own keys at any step: Escape closes the sheet, and Tab moves
// through its buttons. While it is open, such a command runs from its button alone.
const usesSheetKeys = (hotkey: string): boolean =>
  steps(hotkey).some((step) => /(^|\+)(Escape|Tab)$/.test(step));

// The viewer's setting as the sheet draws it, rendering again as it changes.
function useShortcutSetting(): ShortcutSetting {
  const [setting, setSetting] = useState(shortcutSetting);
  useLayoutEffect(() => {
    setSetting(shortcutSetting());
    return subscribeShortcutSetting(() => setSetting(shortcutSetting()));
  }, []);
  return setting;
}

// A modal dialog: the page behind it is inert and Escape asks it to close. Its state is the
// sheet's: the dialog closes as it unmounts, which returns focus to where it was. Chrome fires
// the dialog's own close event late, after the next key, so nothing waits on it. It opens and
// closes in a layout effect, in the commits that switch its scope on and off: Preact 11 runs a
// passive cleanup after the dialog has left the page, and a dialog closed then returns focus
// nowhere.
function Sheet(props: {
  readonly title: string;
  readonly from: From;
  readonly own: ReadonlyArray<Row>;
  /** Whether it opens on its setting row, as it comes back from the shell's dialog. */
  readonly onSetting: boolean;
  readonly onClose: () => void;
  readonly onRun: (command: Command, event?: KeyboardEvent) => void;
  readonly onAsk: () => void;
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  // Whether the last press on the dialog has been on its scrim alone, for a tap outside the card.
  const tap = useRef(false);
  const settingRow = useRef<HTMLButtonElement>(null);
  const title = useId();
  const setting = useShortcutSetting();
  const commands = commandsFor(
    useHotkeyRegistrations(),
    props.from,
    useDefaultHotkeysOptions().hotkey?.scope
  );
  // A command's keys run it here too, unless a step of them is the sheet's own Escape or Tab.
  useBindings(
    commands
      .filter((command) => !usesSheetKeys(command.hotkey))
      .map((command) => ({
        hotkey: command.hotkey,
        run: (event: KeyboardEvent) => props.onRun(command, event),
        character: command.character
      }))
  );
  useLayoutEffect(() => {
    const element = dialog.current;
    // Its reset back first in `<head>`, ahead of any stylesheet prepended since it last opened.
    addSheetStyles();
    element?.showModal();
    // Focus on the row says its new state.
    if (props.onSetting) settingRow.current?.focus();
    return () => element?.close();
  }, []);
  return createElement(
    "dialog",
    {
      ref: dialog,
      class: "hotkey-sheet-dialog",
      "aria-labelledby": title,
      onCancel: props.onClose,
      // The dialog is the scrim around the card, so a click on the dialog itself is outside it.
      // A drag into or out of the card, such as one selecting a label, clicks the dialog too, so a
      // tap closes the sheet only when its press went down and came up on the scrim. Where it came
      // up is hit-tested: a touch's release targets the element its press went down on.
      onPointerDown: (event: PointerEvent) => {
        tap.current = event.target === event.currentTarget;
      },
      onPointerUp: (event: PointerEvent) => {
        tap.current &&=
          document.elementFromPoint(event.clientX, event.clientY) === event.currentTarget;
      },
      onClick: (event: MouseEvent) => {
        if (tap.current && event.target === event.currentTarget) props.onClose();
      },
      // Tab goes round the sheet's buttons; past the last it would leave the frame for Patchy's bar.
      // They are all the sheet holds, so this holds while it scrolls too, where `keepTabInModals`
      // leaves Tab to the browser.
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key !== "Tab") return;
        const stops = [...(dialog.current?.querySelectorAll("button") ?? [])];
        const [first, last] = [stops[0], stops.at(-1)];
        if (document.activeElement !== (event.shiftKey ? first : last)) return;
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    },
    createElement(
      "div",
      { class: "hotkey-sheet" },
      createElement(
        "div",
        { class: "hotkey-sheet-head" },
        createElement("h2", { id: title }, props.title),
        createElement(
          "button",
          {
            type: "button",
            class: "hotkey-sheet-close",
            "aria-label": "Close",
            onClick: props.onClose
          },
          keycaps("Escape"),
          createElement("span", { class: "hotkey-sheet-close-word" }, "Close")
        )
      ),
      // Only the shell changes the setting, in its own dialog, so patch code can't turn it off.
      setting.shown &&
        createElement(
          "div",
          { class: "hotkey-setting" },
          createElement(
            "div",
            { class: "hotkey-row" },
            createElement(
              "button",
              {
                ref: settingRow,
                type: "button",
                class: "hotkey-command",
                "aria-haspopup": "dialog",
                // Its two parts, read as one: the label, then the state.
                "aria-label": `Single-key shortcuts: ${setting.on ? "On" : "Off"}`,
                onClick: props.onAsk
              },
              createElement("span", { class: "hotkey-label" }, "Single-key shortcuts"),
              createElement("span", { class: "hotkey-state" }, setting.on ? "On" : "Off")
            )
          )
        ),
      createElement(
        "div",
        { class: "hotkey-groups" },
        sections<Row & { readonly run?: Command["run"] }>(commands, props.own).map(([name, rows]) =>
          createElement(
            "section",
            { class: "hotkey-group", key: name },
            name !== undefined && createElement("h3", null, name),
            createElement(
              "ul",
              null,
              rows.map((row) => {
                const label = createElement("span", { class: "hotkey-label" }, row.label);
                // A command whose keys are off stays a button.
                const keys = keycaps(row.hotkey, row.character && !setting.on);
                const { run } = row;
                return createElement(
                  "li",
                  { class: "hotkey-row", key: `${row.hotkey}\n${row.label}` },
                  // The sheet's own rows are what opened it, listed so the viewer learns them.
                  run === undefined
                    ? [label, keys]
                    : createElement(
                        "button",
                        {
                          type: "button",
                          class: "hotkey-command",
                          onClick: () => props.onRun({ ...row, run })
                        },
                        label,
                        keys
                      )
                );
              })
            )
          )
        )
      )
    )
  );
}

export interface HotkeySheetProps<S extends string> {
  /** The sheet's heading and accessible name. Defaults to "Keyboard shortcuts". */
  readonly title?: string;
  /**
   * The hotkey that opens it, listed as "Show shortcuts". Defaults to `"?"`. Mod+/ opens it too,
   * whatever this is, from a text field and ahead of every other hotkey.
   */
  readonly hotkey?: Hotkey<S>;
  /** The heading its "Show shortcuts" rows list under, after the commands either way. */
  readonly group?: string;
}

// The mounted sheet's way to open, for `openHotkeySheet`.
let openMounted: (() => void) | undefined;

/**
 * Opens the mounted `HotkeySheet` from a control of the page's own, such as a menu item or a
 * dialog's button. It lists the commands where focus is, and focus goes back there when it closes,
 * as with its `?` button.
 */
export function openHotkeySheet(): void {
  if (openMounted) openMounted();
  // oxlint-disable-next-line no-console -- the warning is for the builder, in the page's console.
  else console.warn("patchy/hotkeys: openHotkeySheet() found no <HotkeySheet /> mounted to open.");
}

/**
 * A `?` button where it is mounted, and a sheet that it, `?` and Mod+/ open over the whole page,
 * dialogs included. Mod+/ always opens it, ahead of every other hotkey. It lists the commands for
 * the current context: the labelled hotkeys that work where focus was, under their groups. Each is
 * a button, and its keys run it too, unless a step of them is the sheet's own Escape or Tab: the
 * sheet closes, focus and the selection go back, then the command runs, and a polite live region
 * announces its label. Other hotkeys wait while it is open. Escape, its close button and a click
 * outside close it alone. Where Patchy's shell says the viewer's single-key shortcut setting, a
 * row at the top shows it and asks the shell to change it; while it is off, the keys of character
 * shortcuts, `?` among them, show inactive and their commands stay buttons. Mount one per page. It
 * draws in the company look, its button one of the look's, or in the page's font and text colour
 * without one. The page's unlayered rules aimed at its `hotkey-*` classes restyle it; element rules
 * in its stylesheets, layered or not, don't reach it.
 *
 * ```tsx
 * <HotkeySheet />
 * <HotkeySheet title="Tracker shortcuts" hotkey="Mod+/" group="Help" />
 * ```
 */
export function HotkeySheet<const S extends string = "?">(props: HotkeySheetProps<S>): JSX.Element {
  const title = props.title ?? "Keyboard shortcuts";
  // Where the viewer was while the sheet is open, and nothing while it is closed.
  const [from, setFrom] = useState<From>();
  // How it last closed, for the commit that removes it: where to put focus back, and what to run.
  const closed = useRef<{
    readonly from: From;
    readonly command?: Command;
    readonly event?: KeyboardEvent;
  }>(undefined);
  const [said, setSaid] = useState<{ readonly label: string; readonly count: number }>();
  // Where the live region lives: the modal dialog around where the viewer was, or the body. It
  // moves there as the sheet opens, so it is in place before a command runs, and again after one
  // that moves focus to another modal context.
  const [home, setHome] = useState<Element>(() => document.body);
  // While the shell's dialog asks the viewer about the setting, the sheet steps aside; once it has
  // answered, the sheet comes back on its row.
  const [asking, setAsking] = useState<"asking" | "answered">();
  const own = [...new Set([props.hotkey ?? "?", "Mod+/"])].map((hotkey) => ({
    hotkey,
    label: "Show shortcuts",
    character: characterShortcut(hotkey, undefined),
    ...(props.group === undefined ? {} : { group: props.group })
  }));
  const close = (command?: Command, event?: KeyboardEvent) => {
    if (from === undefined) return;
    closed.current = {
      from,
      ...(command === undefined ? {} : { command }),
      ...(event === undefined ? {} : { event })
    };
    setFrom(undefined);
    setAsking(undefined);
  };
  const ask = () => {
    setAsking("asking");
    void askShell()
      .catch(() => {})
      .finally(() => setAsking((now) => now && "answered"));
  };
  useLayoutEffect(addSheetStyles, []);
  // For the page's own dialogs, where it mounts the sheet without `patchy/preact` or the generated
  // client.
  useLayoutEffect(keepTabInModals, []);
  useLayoutEffect(() => getHotkeyManager().activateScope(sheetOpener), []);
  // Reads where the viewer is as it opens, before the sheet takes focus or holds anything back.
  const show = useCallback(() => {
    const opened = where();
    setFrom((open) => open ?? opened);
    setHome(modalAround(opened.focus));
  }, []);
  useLayoutEffect(() => {
    openMounted = show;
    return () => {
      if (openMounted === show) openMounted = undefined;
    };
  }, [show]);
  // Once the sheet has left the page, focus goes back, then the command runs: its own focus wins.
  useLayoutEffect(() => {
    const last = closed.current;
    if (from !== undefined || last === undefined) return;
    closed.current = undefined;
    restore(last.from);
    const { command } = last;
    if (command === undefined) return;
    command.run(last.event ?? pressed(command.hotkey));
    setSaid((before) => ({ label: command.label, count: (before?.count ?? 0) + 1 }));
    // Once the page has rendered: a command that removed the element leaves focus with its
    // dialog. Where focus settled decides where the live region is heard: a command that closed
    // a modal dialog, opened one or took the region's away moves it there to say it again.
    setTimeout(() => {
      rescue(last.from);
      const settled = modalAround(document.activeElement);
      if (settled === home) return;
      setHome(settled);
      setSaid((before) => before && { ...before, count: before.count + 1 });
    }, 0);
  }, [from]);
  // Pressed again while it is open, either opener closes it.
  const toggle = useRef(() => {});
  toggle.current = () => (from === undefined ? show() : close());
  // `?`, or the `hotkey` that replaces it, in the openers' scope, which every `HotkeyScope` lets
  // through.
  useBindings(
    own
      .filter((row) => row.hotkey !== "Mod+/")
      .map((row) => ({ ...row, run: () => toggle.current() })),
    sheetOpener
  );
  // Mod+/ opens it from a text field too, where `?` is typed, and nothing on the page can take it
  // first: it is caught on the window as the key goes down, outside the matching that lets a
  // narrower hotkey or a sequence under way claim a key, and goes no further. A sequence part-way
  // through starts over. A held key's repeats are kept from the page and toggle nothing.
  useLayoutEffect(() => {
    const opener = parseHotkey("Mod+/");
    const listen = (event: KeyboardEvent) => {
      if (!matchesKeyboardEvent(event, opener) || !eligible(event, window, undefined)) return;
      consume(event);
      event.stopPropagation();
      if (event.repeat) return;
      getHotkeyManager().resetSequenceProgress();
      toggle.current();
    };
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);
  return createElement(
    Fragment,
    null,
    createElement(
      "button",
      {
        type: "button",
        class: "hotkey-opener",
        "aria-label": title,
        "aria-haspopup": "dialog",
        onClick: show
      },
      "?"
    ),
    // Not beside the button: a live region in a container the page hides at this width would say
    // nothing, and the sheet's dialog there would open modal with nothing drawn.
    createPortal(
      createElement(
        "div",
        { class: "hotkey-announce", role: "status", "aria-live": "polite" },
        said && createElement("span", { key: said.count }, said.label)
      ),
      home
    ),
    from !== undefined &&
      asking !== "asking" &&
      createPortal(
        createElement(HotkeyScope, {
          children: createElement(Sheet, {
            title,
            from,
            own,
            onSetting: asking === "answered",
            onClose: () => close(),
            onRun: close,
            onAsk: ask
          })
        }),
        document.body
      )
  );
}
