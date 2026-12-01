import { AttioSnapshot as Snapshot } from "@patchy/api";
import { stored } from "../ConnectionFields.js";
import { Display, type InspectError, type OtherWorkspace } from "./Source.js";

export type ConnectionError = InspectError | OtherWorkspace;
/**
 * The workspace. Non-secret fields only, so what a key reaches compares by it too.
 */
export const target = (display: Pick<typeof Display.Type, "workspace">) => display.workspace.id;
export const registration = stored({
  name: "attio",
  Display,
  Snapshot,
  target,
  discoveryDeadlineId: "attio.discovery.deadline"
});
