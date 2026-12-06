/** Shared by the maintained workerd template and stopped-database recovery. */
export const EVENT_IDENTITY_DOMAIN = "personal-brain:event:1";
export const eventIdentity = (eventKey: string): string =>
  JSON.stringify([EVENT_IDENTITY_DOMAIN, eventKey]);

/** Native source keys are recognized only after their full identity shape validates. */
export const CANONICAL_UUID_PATTERN =
  "[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
export const CODEX_EVENT_KEY_PATTERN = `^codex:user:1:${CANONICAL_UUID_PATTERN}:${CANONICAL_UUID_PATTERN}$`;
