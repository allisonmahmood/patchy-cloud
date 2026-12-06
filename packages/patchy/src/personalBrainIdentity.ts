/** Shared by the maintained workerd template and stopped-database recovery. */
export const EVENT_IDENTITY_DOMAIN = "personal-brain:event:1";
export const eventIdentity = (eventKey: string): string =>
  JSON.stringify([EVENT_IDENTITY_DOMAIN, eventKey]);
