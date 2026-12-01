import { NotionSnapshot as Snapshot } from "@patchy/api";
import { stored } from "../ConnectionFields.js";
import { Display, type Refusal } from "./Source.js";

export type ConnectionError = Refusal;
/**
 * The workspace; a replacement key may come from another bot in it. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => display.workspace.id;
export const registration = stored({
  name: "notion",
  Display,
  Snapshot,
  target,
  discoveryDeadlineId: "notion.discovery.deadline"
});
