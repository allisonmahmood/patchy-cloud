// Text rules the schemas and the schema-free guest wire share. Keep this module free of Effect.

/** PostgreSQL text has no NUL; jsonb also rejects unpaired UTF-16 surrogates. */
export const invalidPostgresText =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();

/** 1–512 bytes of Postgres text with no empty, `.` or `..` segment. */
export const isFileName = (value: string): boolean =>
  !invalidPostgresText.test(value) &&
  encoder.encode(value).byteLength <= 512 &&
  value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

/** A media type without control characters. */
export const isContentType = (value: string): boolean =>
  /^[a-zA-Z0-9!#$%&'*+.^_`|~-]+\/[a-zA-Z0-9!#$%&'*+.^_`|~-]+(?:;[\x20-\x7e]+)?$/.test(value);
export const contentTypeProblem = "Content-Type must be a media type without control characters.";
