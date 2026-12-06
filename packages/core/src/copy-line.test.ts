import { describe, expect, it } from "vitest";
import { copyScript } from "./copy-line.js";

/**
 * The copy script run against one Copy button, with `clipboard` as the browser's: answers what the
 * button says once pressed, and what reached the clipboard.
 */
const press = async (clipboard: { writeText: (text: string) => Promise<void> } | undefined) => {
  const button = {
    hidden: true,
    textContent: "Copy",
    dataset: { copy: "http://patchy.example/invite?token=abc" },
    clicked: () => {},
    addEventListener(_: string, listener: () => void) {
      this.clicked = listener;
    }
  };
  const document = { querySelectorAll: () => [button] };
  new Function("document", "navigator", copyScript)(document, { clipboard });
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
});
