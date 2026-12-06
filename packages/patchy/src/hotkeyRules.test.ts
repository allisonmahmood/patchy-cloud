import {
  HotkeyManager,
  toHotkeyRegistrationView,
  type HotkeyChord
} from "@tanstack/preact-hotkeys";
import { afterEach, expect, it, vi } from "vitest";
import {
  characterShortcut,
  duplicateWarnings,
  permitted,
  steps,
  waitsInFields
} from "./hotkeyRules.js";

afterEach(() => {
  vi.restoreAllMocks();
  HotkeyManager.resetInstance();
});

const run = () => {};

it("skips a hotkey that binds Patchy's chord in any spelling or step, warning once each", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const bindings = [
    { hotkey: "Mod+K", run },
    { hotkey: "Mod+Shift+K", run },
    { hotkey: "G mod+shift+k", run },
    { hotkey: "Shift+Mod+K", run },
    { hotkey: "Mod+Shift+J", run }
  ];
  expect(permitted(bindings).map(({ hotkey }) => hotkey)).toEqual(["Mod+K", "Mod+Shift+J"]);
  expect(permitted(bindings)).toHaveLength(2);
  expect(warn.mock.calls).toEqual([
    [
      'patchy/hotkeys: "Mod+Shift+K" isn\'t registered. Patchy keeps Mod+Shift+K for its own shortcuts; choose another chord.'
    ],
    [
      'patchy/hotkeys: "G mod+shift+k" isn\'t registered. Patchy keeps Mod+Shift+K for its own shortcuts; choose another chord.'
    ],
    [
      'patchy/hotkeys: "Shift+Mod+K" isn\'t registered. Patchy keeps Mod+Shift+K for its own shortcuts; choose another chord.'
    ]
  ]);
});

it("warns once when two enabled hotkeys in one scope and place share a hotkey, naming both", () => {
  const warned = new Set<string>();
  const mounted = [
    { scope: "global", place: "page", hotkey: "Mod+K", label: "Search", enabled: true },
    { scope: "dialog", place: "page", hotkey: "Mod+K", label: "Find in dialog", enabled: true },
    { scope: "global", place: "element 1", hotkey: "Mod+K", label: "Find in list", enabled: true },
    { scope: "global", place: "page", hotkey: "Escape", label: "Close panel", enabled: true },
    { scope: "global", place: "page", hotkey: "Escape", label: "Close menu", enabled: false },
    { scope: "global", place: "page", hotkey: "Mod+K", label: "Open palette", enabled: true },
    { scope: "global", place: "element 1", hotkey: "Enter", label: "Open", enabled: true },
    { scope: "global", place: "element 2", hotkey: "Enter", label: "Save", enabled: true },
    { scope: "global", place: "element 1", hotkey: "Enter", label: "Edit", enabled: true }
  ];
  expect(duplicateWarnings(mounted, warned)).toEqual([
    'patchy/hotkeys: "Search" and "Open palette" both use Mod+K in the same scope, so both fire on each press.',
    'patchy/hotkeys: "Open" and "Edit" both use Enter within the same element, so both fire on each press.'
  ]);
  expect(duplicateWarnings(mounted, warned)).toEqual([]);
  expect(
    duplicateWarnings(
      [
        { scope: "global", place: "page", hotkey: "G H", enabled: true },
        { scope: "global", place: "page", hotkey: "G H", label: "Go home", enabled: true }
      ],
      new Set()
    )
  ).toEqual([
    'patchy/hotkeys: an unlabelled hotkey and "Go home" both use G H in the same scope, so both fire on each press.'
  ]);
});

it("holds back editing chords and sequences with any typing or editing step in text fields", () => {
  const waits = [
    "Mod+A",
    "Mod+a",
    "Mod+C",
    "Mod+X",
    "Mod+V",
    "Mod+Z",
    "Mod+Y",
    "Mod+Shift+Z",
    "Mod+Shift+V",
    "Mod+Backspace",
    "Mod+Delete",
    "Mod+ArrowLeft",
    "Mod+Shift+ArrowRight",
    "Mod+ArrowUp",
    "Mod+Home",
    "Mod+Shift+End",
    "Mod+Z G",
    "Mod+K A",
    "Mod+K Mod+A",
    "Escape A",
    "G Mod+A",
    "Alt+A",
    "A",
    "Backspace",
    "ArrowLeft"
  ];
  const fires = [
    "Mod+K",
    "Mod+S",
    "Mod+B",
    "Mod+Enter",
    "Mod+/",
    "Mod+Shift+A",
    "Mod+Alt+A",
    "Mod+PageUp",
    "Escape",
    "Shift+Escape",
    "F2",
    "Shift+F10",
    "Mod+K Mod+S",
    "Mod+K Escape",
    "Mod+K F2"
  ];
  expect(waits.filter((hotkey) => !waitsInFields(hotkey))).toEqual([]);
  expect(fires.filter(waitsInFields)).toEqual([]);
});

it("splits a sequence into steps and gives a lone trailing letter its capital", () => {
  expect(steps("g  h")).toEqual(["G", "H"]);
  expect(steps("Mod+k")).toEqual(["Mod+K"]);
  expect(steps("Alt+ArrowUp ?")).toEqual(["Alt+ArrowUp", "?"]);
});

it("calls a hotkey a character shortcut when every step types text, with no Mod, Ctrl or Alt", () => {
  const page = (hotkey: string) => characterShortcut(hotkey, undefined);
  const characters = [
    // Letters, digits and symbols, Shift or not: Shift doesn't exempt a step.
    "A",
    "a",
    "7",
    "?",
    "Shift+A",
    "Shift+/",
    "Shift+7",
    // Space, and a literal plus.
    "Space",
    "Shift+Space",
    "+",
    "Shift++",
    // What AltGr types on other layouts, such as German's @, { and \\, and a key it types a
    // non-ASCII character with.
    "@",
    "{",
    "\\",
    "|",
    "€",
    // What a dead key's position falls back to.
    "`",
    "^",
    "~",
    "'",
    // The numpad with NumLock on types its digits and operators, by key or by position.
    "5",
    "*",
    "-",
    "/",
    ".",
    "[Numpad5]",
    "[NumpadAdd]",
    "[NumpadDecimal]",
    "[NumpadParenLeft]",
    "[NumpadParenRight]",
    "[NumpadHash]",
    "[NumpadStar]",
    "[NumpadEqual]",
    "[NumpadComma]",
    "[KeyA]",
    "[Slash]",
    // Sequences of them.
    "G H",
    "P 5",
    "G Shift+H",
    "Space +"
  ];
  const exempt = [
    // A Mod, Ctrl or Alt anywhere.
    "Mod+K",
    "Mod+/",
    "Mod+Shift+A",
    "Alt+K",
    "Alt+Shift+2",
    "Control+A",
    "Meta+A",
    "Mod+[KeyA]",
    // Keys that don't type, the numpad's without NumLock among them.
    "Escape",
    "Enter",
    "Tab",
    "Shift+Tab",
    "Backspace",
    "Delete",
    "F1",
    "ArrowUp",
    "ArrowLeft",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Insert",
    "Clear",
    "[NumpadEnter]",
    "[NumpadBackspace]",
    "[NumpadClear]",
    "[NumpadMemoryAdd]",
    // A sequence with any step that doesn't type.
    "G Escape",
    "G Mod+K",
    "Mod+K G",
    "Tab A"
  ];
  expect(characters.filter((hotkey) => !page(hotkey))).toEqual([]);
  expect(exempt.filter(page)).toEqual([]);

  // TanStack does the stopping and the sheet draws it from this rule, so the two must agree: each
  // hotkey registered page-wide, with character keys suspended, is suspended only if it is one.
  const manager = HotkeyManager.getInstance();
  const document = { nodeType: 9, addEventListener: () => {}, removeEventListener: () => {} };
  manager.suspendCharacterKeys();
  for (const hotkey of [...characters, ...exempt])
    manager.register(steps(hotkey) as HotkeyChord[], () => {}, {
      target: document as unknown as Document,
      conflictBehavior: "allow"
    });
  const stopped = [...manager.registrations.state.values()]
    .filter((registration) => toHotkeyRegistrationView(registration).status === "suspended")
    .map(({ hotkey }) => (typeof hotkey === "string" ? hotkey : hotkey.join(" ")));
  expect(stopped).toEqual(characters.map((hotkey) => steps(hotkey).join(" ")));
});

it("leaves a hotkey within an element to it, but not one within the page's body or root", () => {
  const document = { body: {}, documentElement: {} };
  const owned = (node: object) =>
    Object.assign(node, { ownerDocument: document }) as unknown as Element;
  const [list, body, root] = [owned({}), owned(document.body), owned(document.documentElement)];
  expect(characterShortcut("A", list)).toBe(false);
  expect(characterShortcut("G H", list)).toBe(false);
  expect(characterShortcut("A", body)).toBe(true);
  expect(characterShortcut("G H", root)).toBe(true);
  expect(characterShortcut("Escape", body)).toBe(false);
});
