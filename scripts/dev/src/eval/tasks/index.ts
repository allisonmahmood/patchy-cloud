import type { Task } from "../task.js";
import brokenHandler from "./brokenHandler.js";
import cheers from "./cheers.js";
import kudosAgents from "./kudosAgents.js";
import spendApprovals from "./spendApprovals.js";
import triageOne from "./triageOne.js";
import triageRows from "./triageRows.js";
import warRoom from "./warRoom.js";

/** The suite, in run order. */
export const TASKS: ReadonlyArray<Task> = [
  cheers,
  spendApprovals,
  brokenHandler,
  kudosAgents,
  warRoom,
  triageOne,
  triageRows
];
