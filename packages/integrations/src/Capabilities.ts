import { capability as postgres } from "./postgres/Capability.js";
import { capability as posthog } from "./posthog/Capability.js";
import { capability as pidgeon } from "./pidgeon/Capability.js";
import { capability as attio } from "./attio/Capability.js";
import { capability as imap } from "./imap/Capability.js";
import { capability as github } from "./github/Capability.js";

import { capability as notion } from "./notion/Capability.js";

export const integrationCapabilities = [
  postgres,
  posthog,
  pidgeon,
  attio,
  imap,
  github,
  notion
] as const;
