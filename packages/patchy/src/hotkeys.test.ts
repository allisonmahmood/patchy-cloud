import { matchesKeyboardEvent, type HotkeyChord } from "@tanstack/preact-hotkeys";
import { afterEach, expect, it, vi } from "vitest";
import { typecheck } from "../../../test/typescript.js";
import { formatHotkey, hotkeyKeys } from "./hotkeys.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

// TanStack reads the platform from the navigator each time it formats.
const on = (platform: string) => vi.stubGlobal("navigator", { platform, userAgent: "" });

it("accepts chords, sequences, data-built chords and a sheet against the published types", () => {
  const source = `import { HotkeySheet, openHotkeySheet, useHotkey, useHotkeys, type Chord, type HotkeyBinding } from "patchy/hotkeys";
const run = () => {};
useHotkey("Mod+K", run);
useHotkey("?", run);
useHotkey("+", run);
useHotkey("Mod++", run);
useHotkey("G +", run);
const shifted: Chord[] = ["~", "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "+", "{", "}", "|", ":", '"', "<", ">", "?"];
for (const hotkey of shifted) useHotkey(hotkey, run);
useHotkey("G H", run, { label: "Go home", group: "Navigation" });
useHotkey("Alt+ArrowUp", run);
const list: { current: HTMLUListElement | null } = { current: null };
const chart: { current: SVGSVGElement | null } = { current: null };
const anything: { readonly current: Element | null } = { current: null };
useHotkey("Enter", run, { within: list, label: "Open task" });
useHotkey("ArrowRight", run, { within: chart });
useHotkey("Escape", run, { within: anything, whileTyping: false });
useHotkeys([{ hotkey: "ArrowDown", run, within: list }, { hotkey: "G H", run, within: chart }]);
const digits: Chord[] = ["1", "2"];
useHotkeys(digits.map((hotkey) => ({ hotkey, run })));
for (const hotkey of digits) useHotkey(hotkey, run);
const table: HotkeyBinding<Chord | "G H">[] = [{ hotkey: "Mod+K", run }, { hotkey: "G H", run }];
useHotkeys(table);
HotkeySheet({});
HotkeySheet({ title: "Tracker shortcuts", hotkey: "Mod+/", group: "Help" });
openHotkeySheet();
`;
  expect(typecheck({ "consumer.ts": source })).toEqual([]);
});

it("refuses a within that isn't an element's ref", () => {
  const source = `import { useHotkey } from "patchy/hotkeys";
const page: { current: Document | null } = { current: null };
useHotkey("Enter", () => {}, { within: page });
useHotkey("Enter", () => {}, { within: document.body });
`;
  // Each error's first line; the lines after it explain the mismatch.
  const lines = typecheck({ "consumer.ts": source })
    .filter((line) => line.includes("consumer.ts("))
    .map((line) => line.slice(line.indexOf("consumer.ts")));
  expect(lines).toEqual([
    "consumer.ts(3,32): error TS2322: Type '{ current: Document | null; }' is not assignable to type '{ readonly current: Element | null; }'.",
    "consumer.ts(4,32): error TS2741: Property 'current' is missing in type 'HTMLElement' but required in type '{ readonly current: Element | null; }'."
  ]);
});

it("refuses each string that isn't a hotkey, saying what to write instead", () => {
  const refused = {
    "Ctrl+K": "'Ctrl+K' isn't a chord: write 'Mod+K', which is ⌘ on a Mac and Ctrl elsewhere",
    "Control+K": "'Control+K' isn't a chord: write 'Mod+K', which is ⌘ on a Mac and Ctrl elsewhere",
    "Cmd+K": "'Cmd+K' isn't a chord: write 'Mod+K', which is ⌘ on a Mac and Ctrl elsewhere",
    Esc: "'Esc' isn't a chord: write keys like 'Mod+K', 'Escape', '?' or 'G H', modifiers in the order Mod, Alt, Shift",
    "Shift+Mod+K":
      "'Shift+Mod+K' isn't a chord: write keys like 'Mod+K', 'Escape', '?' or 'G H', modifiers in the order Mod, Alt, Shift",
    "Mod+Shift+K": "'Mod+Shift+K' is kept by Patchy for its own shortcuts: choose another chord",
    "Mod+Shift+k": "'Mod+Shift+k' is kept by Patchy for its own shortcuts: choose another chord",
    "G Mod+Shift+K": "'Mod+Shift+K' is kept by Patchy for its own shortcuts: choose another chord",
    "Ctrl+Shift+K": "'Mod+Shift+K' is kept by Patchy for its own shortcuts: choose another chord",
    "Ctrl++": "'Ctrl++' isn't a chord: write 'Mod++', which is ⌘ on a Mac and Ctrl elsewhere",
    "Mod+":
      "'Mod+' isn't a chord: write keys like 'Mod+K', 'Escape', '?' or 'G H', modifiers in the order Mod, Alt, Shift",
    "G  H": "'G  H' isn't a hotkey: separate its steps with one space, as in 'G H'"
  };
  const source = [
    'import { useHotkey } from "patchy/hotkeys";',
    ...Object.keys(refused).map((hotkey) => `useHotkey(${JSON.stringify(hotkey)}, () => {});`)
  ].join("\n");
  // tsc names the file relative to its own working directory.
  const lines = typecheck({ "consumer.ts": source }).map((line) =>
    line.slice(line.indexOf("consumer.ts"))
  );
  expect(lines).toEqual(
    Object.entries(refused).map(
      ([hotkey, message], index) =>
        `consumer.ts(${index + 2},11): error TS2345: Argument of type '${JSON.stringify(hotkey)}' is not assignable to parameter of type '"${message}"'.`
    )
  );
});

it("refuses a sheet's opening hotkey that isn't one, as useHotkey does", () => {
  const source = `import { HotkeySheet } from "patchy/hotkeys";
HotkeySheet({ hotkey: "Ctrl+/" });
`;
  const lines = typecheck({ "consumer.ts": source }).map((line) =>
    line.slice(line.indexOf("consumer.ts"))
  );
  expect(lines).toEqual([
    `consumer.ts(2,15): error TS2322: Type '"Ctrl+/"' is not assignable to type '"'Ctrl+/' isn't a chord: write 'Mod+/', which is ⌘ on a Mac and Ctrl elsewhere"'.`
  ]);
});

// patchy/hotkeys leaves composing keys to the input method through TanStack's matching wherever
// `fieldKeeps` can't see the field, such as one inside a closed shadow root. Safari sends the
// keydown that commits a composition after compositionend, marked only by keyCode 229.
it.each<[HotkeyChord, Partial<KeyboardEvent>]>([
  ["Escape", { key: "Escape", code: "Escape", keyCode: 27 }],
  ["Enter", { key: "Enter", code: "Enter", keyCode: 13 }],
  ["ArrowDown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40 }],
  ["Mod+Enter", { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true }],
  ["K", { key: "k", code: "KeyK", keyCode: 75 }]
])(
  "matches no %s while an input method composes, nor Safari's keydown that commits",
  (hotkey, fields) => {
    const matches = (more: Partial<KeyboardEvent>) =>
      matchesKeyboardEvent(
        { isComposing: false, getModifierState: () => false, ...fields, ...more } as KeyboardEvent,
        hotkey,
        "linux"
      );
    expect(matches({})).toBe(true);
    expect(matches({ isComposing: true })).toBe(false);
    expect(matches({ keyCode: 229 })).toBe(false);
  }
);

// The hotkeys skill's Keyboard layouts rules, as TanStack's matching applies them: each press with
// the key and code its layout reports, the hotkeys it fires and those it doesn't.
it.each<[string, Partial<KeyboardEvent>, "mac" | "windows", string[], string[]]>([
  ["Russian о on J's key", { key: "о", code: "KeyJ", keyCode: 74 }, "windows", ["J"], []],
  [
    "Mac ⌥- typing –",
    { key: "–", code: "Minus", keyCode: 189, altKey: true },
    "mac",
    ["Alt+-"],
    []
  ],
  [
    "a dead key alone on = (Swiss German ^)",
    { key: "Dead", code: "Equal", keyCode: 221 },
    "windows",
    [],
    ["="]
  ],
  ["a dead key alone on '", { key: "Dead", code: "Quote", keyCode: 222 }, "windows", ["'"], []],
  [
    "AZERTY Ctrl+& on 1's key",
    { key: "&", code: "Digit1", keyCode: 49, ctrlKey: true },
    "windows",
    ["Mod+1"],
    []
  ],
  [
    "AZERTY Ctrl+- on 6's key",
    { key: "-", code: "Digit6", keyCode: 54, ctrlKey: true },
    "windows",
    ["Mod+-"],
    ["Mod+6"]
  ],
  [
    "US Ctrl+Shift+/",
    { key: "?", code: "Slash", keyCode: 191, ctrlKey: true, shiftKey: true },
    "windows",
    ["Mod+Shift+/"],
    []
  ],
  [
    "AZERTY Ctrl+Shift+, typing ?",
    { key: "?", code: "KeyM", keyCode: 188, ctrlKey: true, shiftKey: true },
    "windows",
    ["Mod+Shift+/"],
    ["Mod+Shift+M"]
  ],
  [
    "UK Ctrl+Shift+' typing @",
    { key: "@", code: "Quote", keyCode: 192, ctrlKey: true, shiftKey: true },
    "windows",
    ["Mod+Shift+'"],
    ["Mod+Shift+2"]
  ],
  ["Mac ⌥A typing å", { key: "å", code: "KeyA", keyCode: 65, altKey: true }, "mac", ["Alt+A"], []],
  [
    "German ⌘Ü",
    { key: "ü", code: "BracketLeft", keyCode: 186, metaKey: true },
    "mac",
    ["Mod+["],
    []
  ],
  [
    "AZERTY Ctrl+= on /'s key",
    { key: "=", code: "Slash", keyCode: 187, ctrlKey: true },
    "windows",
    ["Mod+="],
    ["Mod+/"]
  ],
  [
    "Mac ⌘⇧=",
    { key: "=", code: "Equal", keyCode: 187, metaKey: true, shiftKey: true },
    "mac",
    ["Mod++"],
    []
  ],
  [
    "Mac ⌘⇧1",
    { key: "1", code: "Digit1", keyCode: 49, metaKey: true, shiftKey: true },
    "mac",
    ["Mod+Shift+1"],
    ["Mod+!"]
  ],
  [
    "Ctrl+Shift+1",
    { key: "!", code: "Digit1", keyCode: 49, ctrlKey: true, shiftKey: true },
    "windows",
    ["Mod+Shift+1", "Mod+!"],
    []
  ]
])("%s fires %j and not %j", (_, fields, platform, fires, doesnt) => {
  const event = { isComposing: false, getModifierState: () => false, ...fields } as KeyboardEvent;
  const matches = (hotkey: string) => matchesKeyboardEvent(event, hotkey as HotkeyChord, platform);
  expect([fires.filter(matches), doesnt.filter(matches)]).toEqual([fires, []]);
});

it("shows Enter, Space, Backspace, Delete and Tab as words off a Mac, and as symbols on one", () => {
  for (const platform of ["Win32", "Linux x86_64"]) {
    on(platform);
    expect(formatHotkey("Mod+Enter")).toBe("Ctrl+Enter");
    expect(formatHotkey("Mod")).toBe("Ctrl");
    expect(formatHotkey("Shift+Tab")).toBe("Shift+Tab");
    expect(hotkeyKeys("Space Shift+Backspace Delete Tab")).toEqual([
      ["Space"],
      ["Shift", "Backspace"],
      ["Delete"],
      ["Tab"]
    ]);
  }
  on("MacIntel");
  expect(formatHotkey("Mod+Enter")).toBe("⌘ ↵");
  expect(formatHotkey("Mod")).toBe("⌘");
  expect(formatHotkey("Shift+Tab")).toBe("⇧ ⇥");
  expect(hotkeyKeys("Space Shift+Backspace Delete Tab")).toEqual([["␣"], ["⇧", "⌫"], ["⌦"], ["⇥"]]);
});

it("checks what formatHotkey and hotkeyKeys show, allowing modifiers alone and listed hotkeys", () => {
  const source = `import { formatHotkey, hotkeyKeys, useHotkeyList, type Chord } from "patchy/hotkeys";
formatHotkey("Mod+K");
formatHotkey("G H");
formatHotkey("Mod");
formatHotkey("Mod+Shift");
hotkeyKeys("Mod+Alt+Shift");
hotkeyKeys("Alt+ArrowUp ?");
const digits: Chord[] = ["1", "2"];
for (const hotkey of digits) formatHotkey(hotkey);
for (const { hotkey } of useHotkeyList()) hotkeyKeys(hotkey);
formatHotkey("Mod+Entr");
hotkeyKeys("Ctrl+K");
`;
  const lines = typecheck({ "consumer.ts": source }).map((line) =>
    line.slice(line.indexOf("consumer.ts"))
  );
  expect(lines).toEqual([
    `consumer.ts(11,14): error TS2345: Argument of type '"Mod+Entr"' is not assignable to parameter of type '"'Mod+Entr' isn't a chord: write keys like 'Mod+K', 'Escape', '?' or 'G H', modifiers in the order Mod, Alt, Shift"'.`,
    `consumer.ts(12,12): error TS2345: Argument of type '"Ctrl+K"' is not assignable to parameter of type '"'Ctrl+K' isn't a chord: write 'Mod+K', which is ⌘ on a Mac and Ctrl elsewhere"'.`
  ]);
});
