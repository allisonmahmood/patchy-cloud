/** Versioned call text stored in RuntimeLog.resource; legacy resources have no marker. */
const marker = "@patchy/recent/1:";
const maxPart = 500;
const controls = /[\p{Cc}\p{Cf}\p{Cs}]/u;

/** Each row selects safe names and ids; an invalid part cannot hide the other parts. */
export const encodeRecent = (parts: ReadonlyArray<string | null>): string =>
  marker +
  parts
    .filter((part): part is string => part !== null && part !== "" && !controls.test(part))
    .map((part) => part.slice(0, maxPart))
    .join(" ");

/** Raw text, escaped by the HTML reader once. Null selects the stored legacy format. */
export const decodeRecent = (resource: string): string | null =>
  resource.startsWith(marker) ? resource.slice(marker.length) : null;
