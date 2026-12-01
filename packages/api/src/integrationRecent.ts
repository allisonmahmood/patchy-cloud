/** Versioned call text stored in RuntimeLog.resource; legacy resources have no marker. */
const marker = "@patchy/recent/1:";
const maxPart = 500;
/** Controls, bidi embeddings, overrides and isolates, and lone surrogates: they could forge a line. */
const unsafe = /[\p{Cc}\p{Cs}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;

/** Each row selects safe names and ids; an invalid part cannot hide the other parts. */
export const encodeRecent = (parts: ReadonlyArray<string | null>): string =>
  marker +
  parts
    .filter((part): part is string => part !== null && part !== "" && !unsafe.test(part))
    .map((part) => Array.from(part).slice(0, maxPart).join(""))
    .join(" ");

/** Raw text, escaped by the HTML reader once. Null selects the stored legacy format. */
export const decodeRecent = (resource: string): string | null =>
  resource.startsWith(marker) ? resource.slice(marker.length) : null;
