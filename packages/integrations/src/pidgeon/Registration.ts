import { PidgeonSnapshot as Snapshot } from "@patchy/api";
import { stored } from "../ConnectionFields.js";
import type { KeysError } from "./Keys.js";
import { Display, type CallError } from "./Source.js";

export type ConnectionError = CallError | KeysError;
/**
 * The inbox. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => display.inboxId;
export const registration = stored({
  name: "pidgeon",
  Display,
  Snapshot,
  target,
  discoveryDeadlineId: "pidgeon.connect.deadline"
});
