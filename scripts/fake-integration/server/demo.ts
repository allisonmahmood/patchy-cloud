import { bindServer } from "../../../packages/patchy/src/server.js";
import { t, type Config } from "../../../packages/patchy/src/config.js";

// What the handler sees of the fake's client, as a generated server module would declare it.
type Connections = {
  readonly probe: { write(value: string): Promise<{ readonly value: string }> };
};

/** The fake patch's one handler: a write through its `probe` connection. */
export const write = bindServer<
  Config,
  Record<never, never>,
  Record<never, never>,
  Connections
>().action({
  description: "Write a test value through Fake.",
  args: {},
  result: t.json(),
  handler: (ctx) => ctx.connections.probe.write("guest")
});
