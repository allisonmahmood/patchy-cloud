import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { safePath } from "./ManagedProject.js";
export class StateUnavailable extends Schema.TaggedError<StateUnavailable>()(
  "DevStateUnavailable",
  {
    path: Schema.String,
    cause: Schema.Defect()
  }
) {
  override get message() {
    return `Could not prepare local dev state at ${this.path}.`;
  }
}
export const checkedPath = (root: string, relative: string) =>
  Effect.tryPromise({
    try: () => safePath(root, relative),
    catch: (cause) => new StateUnavailable({ path: relative, cause })
  });
