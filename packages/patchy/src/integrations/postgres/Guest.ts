import { connectionClient } from "../../connectionClient.js";
import type { Json } from "../../config.js";
export const createClient = (
  connection: string,
  call: (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>,
  invalidRequest: (message: string) => never
) => connectionClient(call, connection, invalidRequest);
