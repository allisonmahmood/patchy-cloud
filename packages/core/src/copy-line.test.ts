import { describe, expect, it } from "vitest";
import { copyScript } from "./copy-line.js";

type Clipboard = { writeText: (text: string) => Promise<void> } | undefined;

/** A Copy button as the script finds it: hidden, and beside a line to select or not. */
const copyButton = (besideLine: boolean) => {
  const listeners: Array<() => void> = [];
  return {
    hidden: true,
    textContent: "Copy",
    dataset: { copy: "http://patchy.example/invite?token=abc" } as Record<string, string>,
    /** A press: every listener the script added runs, as a browser's would. */
    clicked: () => listeners.forEach((listener) => listener()),
    addEventListener: (_: string, listener: () => void) => void listeners.push(listener),
    closest: (selector: string) => (besideLine && selector === ".copy-line" ? {} : null)
  };
};

/** The copy script run against `button`, with `clipboard` as the browser's. */
const wired = (button: ReturnType<typeof copyButton>, clipboard: Clipboard) => {
  const document = { querySelectorAll: () => [button] };
  new Function("document", "navigator", copyScript)(document, { clipboard });
  return button;
};

/**
 * The copy script run against one Copy button beside its line, with `clipboard` as the browser's:
 * answers what the button says once pressed, and what reached the clipboard.
 */
const press = async (clipboard: Clipboard) => {
  const button = wired(copyButton(true), clipboard);
  expect(button.hidden).toBe(false);
  button.clicked();
  await new Promise((resolve) => setTimeout(resolve, 0));
  return button.textContent;
};

describe("copyScript", () => {
  it("copies the line where the browser has a clipboard", async () => {
    const copied: Array<string> = [];
    const clipboard = { writeText: async (text: string) => void copied.push(text) };
    expect(await press(clipboard)).toBe("Copied");
    expect(copied).toEqual(["http://patchy.example/invite?token=abc"]);
  });

  it("asks for the line to be selected where the clipboard is refused or missing", async () => {
    expect(await press({ writeText: () => Promise.reject(new Error("Denied")) })).toBe(
      "Select the line to copy"
    );
    // Plain HTTP away from localhost: the browser gives the page no clipboard at all.
    expect(await press(undefined)).toBe("Select the line to copy");
  });

  it("wires a button once, however many times a page loads it", async () => {
    const copied: Array<string> = [];
    const clipboard = { writeText: async (text: string) => void copied.push(text) };
    const button = wired(wired(copyButton(true), clipboard), clipboard);
    button.clicked();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(copied).toHaveLength(1);
  });

  it("leaves a button with no line beside it hidden where the browser has no clipboard", () => {
    expect(wired(copyButton(false), undefined).hidden).toBe(true);
    // With a clipboard it is revealed, line or not.
    expect(wired(copyButton(false), { writeText: async () => {} }).hidden).toBe(false);
  });
});
