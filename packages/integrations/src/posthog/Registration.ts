import { PostHogSnapshot as Snapshot } from "@patchy/api";
import { stored } from "../ConnectionFields.js";
import { Display, type SourceError } from "./Source.js";

export type ConnectionError = SourceError;
/**
 * The region and project; US and EU project ids overlap. Non-secret fields only.
 */
export const target = (display: typeof Display.Type) => `${display.region}:${display.projectId}`;
export const registration = stored({
  name: "posthog",
  Display,
  Snapshot,
  target
});
