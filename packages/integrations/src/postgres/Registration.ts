import { Snapshot } from "@patchy/api/postgres-snapshot";
import { stored } from "../ConnectionFields.js";
import { Display, type SourceError } from "./Source.js";

export type ConnectionError = SourceError;
/**
 * The host, port and database. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) =>
  JSON.stringify([display.host, display.port, display.database]);
export const registration = stored({
  name: "postgres",
  Display,
  Snapshot,
  target
});
