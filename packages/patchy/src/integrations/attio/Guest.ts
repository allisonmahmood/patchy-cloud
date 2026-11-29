import { createAttioClient } from "../../attio.js";
import type { Json } from "../../config.js";
export const createClient = (
  connection: string,
  call: (op: string, args: Readonly<Record<string, unknown>>) => Promise<Json>,
  _invalidRequest: (message: string) => never
) => {
  void _invalidRequest;
  return createAttioClient(connection, call);
};
