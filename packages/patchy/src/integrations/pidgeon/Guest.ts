import { createPidgeonClient } from "../../pidgeon.js";
import type { Json } from "../../config.js";
export const createClient = (
  connection: string,
  call: (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>,
  _invalidRequest: (message: string) => never
) => {
  void _invalidRequest;
  return createPidgeonClient(connection, call, "send");
};
