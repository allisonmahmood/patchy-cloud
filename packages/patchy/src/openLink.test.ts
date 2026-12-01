import { linkMessageUrl } from "@patchy/core/switcher";
import { afterEach, expect, it, vi } from "vitest";
import { openLink } from "./openLink.js";

afterEach(() => vi.unstubAllGlobals());

it("posts the shell's link message with the address resolved against the page", () => {
  const posted: unknown[] = [];
  vi.stubGlobal("window", { parent: { postMessage: (data: unknown) => posted.push(data) } });
  vi.stubGlobal("location", { href: "https://cloud.example/~content/patch/version?n=1" });
  openLink("https://example.com/post?id=1");
  openLink(new URL("http://intranet.example/wiki"));
  expect(posted.map(linkMessageUrl)).toEqual([
    "https://example.com/post?id=1",
    "http://intranet.example/wiki"
  ]);
  expect(() => openLink("https://")).toThrow(TypeError);
});
