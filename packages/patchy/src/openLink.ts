/// <reference lib="dom" />
/**
 * Asks Patchy to open an address on another site in a new tab. Patchy shows the viewer the
 * address and opens it only when they agree, so call this from their own click, as a button's
 * handler does; a link (`<a href>`) needs no code at all. Nothing comes back: the page never
 * learns whether the tab opened. An address that isn't http(s), or is one of Patchy's own, is
 * left alone.
 */
export type OpenLink = (url: string | URL) => void;

/** Throws a `TypeError` for an address that doesn't parse, and outside a browser. */
export const openLink: OpenLink = (url) => {
  // The shell's own message for a link, `linkMessage` in @patchy/core's switcher messages.
  window.parent.postMessage({ patchy: "link", v: 1, url: new URL(url, location.href).href }, "*");
};
