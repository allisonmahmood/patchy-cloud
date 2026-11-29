import * as Schema from "effect/Schema";
export class FixtureMissing extends Schema.TaggedError<FixtureMissing>()("DevFixtureMissing", {
  path: Schema.String
}) {
  override get message() {
    return `Write the required fixture at ${this.path}.`;
  }
}
