/**
 * What every worker agent is shown first: the door's fixed tools, four that disclose a company's
 * patches progressively and, where the deployment reaches Patchy's team, `tell_patchy`, which
 * sends that team a request or feedback, and the instructions naming who the agent acts for
 * (docs/product.md › The door › What a client learns first). The tool list is identical for
 * everyone on an instance, so it carries the loop in its descriptions for clients that skip
 * instructions.
 */
import {
  agentToolsBytes,
  type JsonSchema,
  SUBMISSION_TEXT_MAX,
  SUBMISSION_TITLE_MAX,
  SUBMISSION_TITLE_MIN,
  type ToolCallResult,
  toolRefusal
} from "@patchy/api";

/** The door's tool names, in the order `tools/list` shows them. */
export const NAMES = [
  "find_patches",
  "open_patch",
  "read_patch",
  "change_patch",
  "tell_patchy"
] as const;
export type Name = (typeof NAMES)[number];

/** The longest strings the catalogue's arguments take, as `tools/list` advertises them. */
export const SEARCH_CHARS = 200;
export const CURSOR_CHARS = 2_048;
export const PATCH_CHARS = 2_048;
/**
 * The longest tool name `read_patch` and `change_patch` take. No published tool's is longer:
 * a name is ASCII, and a patch's tools fit in `agentToolsBytes`.
 */
export const TOOL_CHARS = agentToolsBytes;

/** A tool as `tools/list` shows it. */
export interface Tool {
  readonly name: Name;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonSchema & { readonly type: "object" };
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
  };
}

const patch: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: PATCH_CHARS,
  description:
    "The patch's name as find_patches lists it, its id, or its address. Another company's address is never found."
};
const tool: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: TOOL_CHARS,
  description: "The tool's name, from open_patch."
};
const args: JsonSchema & { readonly type: "object" } = {
  type: "object",
  description: "The tool's arguments, as its schema in open_patch describes them. {} for none."
};

export const tools: readonly Tool[] = [
  {
    name: "find_patches",
    title: "Find patches",
    description:
      "List the company's patches (its internal tools) that the person you act for can open: each one's name, description, owner, address and agent tools, patches with tools first. Then open_patch one to see what its tools do and take. search matches words in names, titles, descriptions and owners; cursor continues from next; detail: \"tools\" adds each tool's kind and description.",
    inputSchema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          maxLength: SEARCH_CHARS,
          description: "Words to look for. Leave it out to list all."
        },
        cursor: {
          type: "string",
          maxLength: CURSOR_CHARS,
          description: "The next of a previous answer, to continue."
        },
        detail: {
          type: "string",
          enum: ["tools", "icons"],
          description:
            "tools adds each tool's kind and description. icons includes artwork for visual clients."
        }
      },
      required: [],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "open_patch",
    title: "Open a patch",
    description:
      "Open one patch to see its agent tools: what each does, whether it reads or changes, the JSON arguments it takes and what it returns. Call it before read_patch or change_patch, and again when a call says the patch changed. You reach only the tools its builder added for agents; when what the person wants isn't one, say so and name the patch's owner.",
    inputSchema: {
      type: "object",
      properties: { patch },
      required: ["patch"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "read_patch",
    title: "Read from a patch",
    description:
      'Run one of a patch\'s read tools (kind "read" in open_patch) as the person you act for. A read never changes anything.',
    inputSchema: {
      type: "object",
      properties: { patch, tool, args },
      required: ["patch", "tool", "args"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: "change_patch",
    title: "Change a patch",
    description:
      'Run one of a patch\'s change tools (kind "change" in open_patch) as the person you act for. Colleagues see the change live, and it is logged as them via you. Give each change you mean to make a fresh key and reuse it only to retry that change, so a retry never applies it twice. When a change may have partly happened, read before trying again with a new key.',
    inputSchema: {
      type: "object",
      properties: {
        patch,
        tool,
        args,
        key: {
          type: "string",
          description:
            "Your name for this one change, such as import-monday: fresh for each change, the same on a retry. It lasts 24 hours."
        }
      },
      required: ["patch", "tool", "args", "key"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  },
  {
    name: "tell_patchy",
    title: "Tell Patchy",
    // Clients that load tools on demand find them by text, so it says "feature request" and
    // "feedback" in so many words.
    description:
      "Send Patchy's team a feature request or feedback about Patchy itself, as the person you act for: a request when Patchy can't do something, such as an integration or capability they need; feedback when it does, but wrongly or confusingly, such as a refusal that made no sense. A patch's own missing tool goes to the patch's owner, not here. Send each once. Leave out keys and tokens, connection strings, rows, file contents, other people's personal details and pasted logs; a credential is refused. A request answers similar ones with their status, and a shipped one's note says how to use it.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["request", "feedback"],
          description: "request: Patchy can't do it. feedback: it does, but wrongly or confusingly."
        },
        text: {
          type: "string",
          minLength: 1,
          maxLength: SUBMISSION_TEXT_MAX,
          description: `For a request, its title: one line saying what Patchy should do, ${SUBMISSION_TITLE_MIN}–${SUBMISSION_TITLE_MAX} characters. For feedback, what happened and what you expected, up to ${SUBMISSION_TEXT_MAX.toLocaleString("en-US")}.`
        },
        why: {
          type: "string",
          maxLength: SUBMISSION_TEXT_MAX,
          description:
            "A request's reason: what the person is trying to do and why it matters. Requests only: feedback with a why is refused, so put everything in its text."
        }
      },
      required: ["kind", "text"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  }
];

/**
 * The tools a door offers: all five where what is sent to Patchy reaches Patchy's team, otherwise
 * the four that disclose patches.
 */
export const offered = (tellPatchy: boolean): readonly Tool[] =>
  tellPatchy ? tools : tools.filter((tool) => tool.name !== "tell_patchy");

/** The most characters of a name the instructions carry, so they stay under 512. */
const NAME_LIMIT = 64;

const cut = (name: string) =>
  [...name].length > NAME_LIMIT ? `${[...name].slice(0, NAME_LIMIT - 1).join("")}…` : name;

/**
 * What a connection is told first, under 512 characters: who it acts for and at which company,
 * the loop, that it reaches only what builders added, that every change is logged, and, where the
 * door offers it, that what Patchy itself lacks or gets wrong goes to `tell_patchy`.
 */
export const instructions = (
  identity: {
    readonly user: { readonly name: string; readonly email: string };
    readonly company: { readonly name: string };
  },
  tellPatchy: boolean
): string => {
  const person = cut(identity.user.name.trim() === "" ? identity.user.email : identity.user.name);
  const company = cut(identity.company.name);
  return `You act for ${person} at ${company} through Patchy, where company tools are patches. find_patches lists those they can open, open_patch shows one's tools, read_patch runs a read and change_patch a change. You reach only tools builders added for agents; if one is missing, name the patch's owner. Every change is logged as them, via you.${tellPatchy ? " Send what Patchy itself lacks or gets wrong to tell_patchy." : ""}`;
};

/** "Ada", "Ada and Ben", "Ada, Ben and Cleo". */
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * Every tool call's refusal while the company's agent access is off: where an admin turns it
 * on, and the active admins by name, never anything else about them.
 */
export const agentAccessOff = (off: {
  readonly company: string;
  readonly admins: readonly string[];
  readonly turnOnAt: string;
}): ToolCallResult =>
  toolRefusal({
    code: "agent_access_off",
    from: "patchy",
    message: `Agent access is off at ${off.company}, so Patchy refuses every agent until an admin turns it on at ${off.turnOnAt}.${
      off.admins.length === 0
        ? " Tell the person."
        : off.admins.length === 1
          ? ` ${off.company}'s admin is ${off.admins[0]}; tell the person to ask them.`
          : ` ${off.company}'s admins are ${listed(off.admins)}; tell the person to ask one of them.`
    }`
  });
