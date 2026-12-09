import { workspaceUrl, workspaceFields } from "@patchy/core";
import {
  button,
  canList,
  escapeHtml,
  expandingTable,
  field,
  flowPage,
  input,
  linkButton,
  prefixInput,
  productMark,
  section,
  type Template
} from "@patchy/core";
import * as View from "./ConnectionsView.js";
import * as Fields from "./Fields.js";

/**
 * Every integration's connect page: one Flow frame drawn from what the integration says, so
 * integrations differ in words and fields, never layout.
 * The frame owns the order, the Name section, the access list, the actions and where refusals
 * read; an integration supplies only the slots of its `ConnectSpec`.
 *
 * In task order: 1 Get it, what to make in the other system first, never marked done; 2 Paste
 * it, the credential's fields at answer width, secrets masked, or GitHub's sign-in; then any
 * sections a sign-in unlocks (GitHub's repositories); Name it, the fused `kind/` prefix, where
 * patches name it; Once connected, what it can and can't do and at most one caveat; Test and
 * connect, or Connect where nothing is tested, and Cancel.
 */

/** What an integration says to be connected; the frame draws all of it. */
export interface ConnectSpec {
  /**
   * What to make in the other system first. Nothing marks it done: Patchy can't see it happen.
   * Absent where there's nothing to make first, as for GitHub, whose sign-in is the first step.
   */
  readonly getIt?: {
    readonly title: string;
    /** A sentence or two each, as plain text. */
    readonly steps: ReadonlyArray<string>;
    /** What to set, such as a key's scopes, as a two-column table. */
    readonly table?: {
      readonly head: readonly [string, string];
      readonly rows: ReadonlyArray<readonly [string, string]>;
    };
    /** What it needs, one requirement a line. */
    readonly list?: ReadonlyArray<string>;
    /** One line after the table or list. */
    readonly note?: string;
  };
  /** Where the credential goes: its section title and fields. */
  readonly paste: {
    readonly title: string;
    /** In order; a nested list shares a row, such as a server and its port. */
    readonly fields: Fields.Layout;
    /** Trusted HTML after the fields, such as GitHub's sign-in. */
    readonly after?: (submitted: Fields.Submitted, refusal?: View.Notice) => string;
  };
  /**
   * Sections between pasting and naming that wait on a sign-in, as GitHub's repositories do:
   * locked until the server draws them once the sign-in they need is done.
   */
  readonly choose?: (
    submitted: Fields.Submitted,
    refusal?: View.Notice
  ) => ReadonlyArray<{ readonly title: string; readonly body: string; readonly locked: boolean }>;
  /**
   * Whether there is now something to submit, where a sign-in decides it, as GitHub's does. While
   * it's false, Name it and Test and connect wait locked. Absent, they're open.
   */
  readonly ready?: boolean;
  /**
   * Trusted HTML after the connect form: forms of their own that buttons inside it join with a
   * `form` attribute, as GitHub's sign-in buttons do, so Enter in its fields never presses them.
   */
  readonly outside?: string;
  /**
   * Name it: an example handle and what a description might say. Absent where patches never name
   * it, as for a model provider, whose roles they name instead.
   */
  readonly name?: { readonly example: string; readonly describe: string };
  /**
   * Whether the one submit checks the credential before keeping it, as every integration's does
   * unless it says `false`: then it reads Connect, never claiming a test.
   */
  readonly checks?: false;
  /**
   * Once connected: what patches read through it, whether builders' agents read it live while
   * they build, anything more it can do, what it never does, and at most one caveat. The frame
   * writes the platform's own facts around these, the same for every integration.
   */
  readonly once: {
    /** "this database, as the role you gave". */
    readonly reads: string;
    /** Its dev binding reads the real connection, rather than fixtures. */
    readonly devReads: boolean;
    readonly also?: ReadonlyArray<string>;
    readonly cannot: ReadonlyArray<string>;
    readonly caveat?: string;
  };
}

/** The frame's one submit, which says "Testing…" while Patchy tests the credential. */
const testAndConnect = button("Test and connect", { kind: "primary", pendingLabel: "Testing…" });
const connectOnly = button("Connect", { kind: "primary", pendingLabel: "Connecting…" });

/** The form fields a refusal can sit at on a connect page, by its spec. */
export const shows = (spec: ConnectSpec): ReadonlyArray<View.Field> => [
  ...Fields.flat(spec.paste.fields).map((item) => item.field),
  ...(spec.name === undefined ? [] : (["handle", "description"] as const))
];

/** 1 Get it: the steps in the other system, then what to set or have. */
const getIt = (spec: NonNullable<ConnectSpec["getIt"]>) =>
  `${spec.steps.map((text) => `<p class="prose">${escapeHtml(text)}</p>`).join("")}${
    spec.table === undefined
      ? ""
      : expandingTable({
          label: spec.title,
          compact: true,
          columns: [{ label: spec.table.head[0] }, { label: spec.table.head[1] }],
          rows: spec.table.rows.map(([key, value]) => ({
            cells: [escapeHtml(key), escapeHtml(value)]
          }))
        })
  }${
    spec.list === undefined
      ? ""
      : `<ul class="prose">${spec.list.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
  }${spec.note === undefined ? "" : `<p class="meta">${escapeHtml(spec.note)}</p>`}`;

/** Name it: the handle behind its fixed prefix, then the optional description. */
const nameIt = (
  integration: View.Integration,
  spec: NonNullable<ConnectSpec["name"]>,
  submitted: Fields.Submitted,
  refusal: View.Notice | undefined,
  /** Whether a refused field here can take focus: not while the section waits locked. */
  focus: boolean
) => {
  const handleError = Fields.errorAt("handle", refusal);
  const descriptionError = Fields.errorAt("description", refusal);
  return `${field({
    id: "connection-handle",
    label: "Name",
    hint: [
      `Patches use it as ${integration.key}/`,
      { value: submitted.handle ?? "", fallback: spec.example },
      ". Lowercase letters, digits and hyphens; it can't change later."
    ],
    ...(handleError === undefined ? {} : { error: handleError }),
    control: (aria) =>
      prefixInput(aria, {
        name: "handle",
        prefix: `${integration.key}/`,
        value: submitted.handle ?? "",
        required: true,
        maxlength: 32,
        pattern: "[a-z0-9][a-z0-9\\-]{1,30}[a-z0-9]",
        autocomplete: "off",
        width: "md",
        autofocus: focus && handleError !== undefined
      })
  })}${field({
    id: "connection-description",
    label: "Description",
    optional: true,
    hint: "Builders choose by it.",
    ...(descriptionError === undefined ? {} : { error: descriptionError }),
    control: (aria) =>
      input(aria, {
        name: "description",
        value: submitted.description ?? "",
        maxlength: 500,
        placeholder: spec.describe,
        autofocus: focus && descriptionError !== undefined
      })
  })}`;
};

/**
 * `/settings/integrations/connect/:integration`: the integration's connect page in the shared
 * frame. A refused submit keeps everything typed except secrets; a refusal about a field reads
 * under it, any other right above Test and connect, in focus. Cancel goes `back` to where the
 * integration was chosen, the page the parent link names.
 */
export const render = (
  input: {
    readonly integration: View.Integration;
    readonly spec: ConnectSpec;
    readonly submitted: Fields.Submitted;
    readonly notice?: View.Notice;
    readonly back: { readonly label: string; readonly href: string };
  },
  proposalId?: string
): Template => {
  const { integration, spec, submitted, notice } = input;
  const refusal =
    notice === undefined || notice.field !== undefined ? "" : Fields.focused(View.feedback(notice));
  const once = section({
    title: "Once connected",
    body: `${canList([
      { can: true, text: `Every member reads ${spec.once.reads} through patches that use it` },
      ...(spec.once.devReads
        ? [{ can: true, text: "Builders' agents read it while they build, as themselves" }]
        : []),
      { can: true, text: "Guests of those patches too, unless you block guests" },
      ...(spec.once.also ?? []).map((text) => ({ can: true, text })),
      ...spec.once.cannot.map((text) => ({ can: false, text }))
    ])}${spec.once.caveat === undefined ? "" : `<p class="meta">${escapeHtml(spec.once.caveat)}</p>`}`
  });
  const choose = spec.choose?.(submitted, notice) ?? [];
  // Name it waits until the server says there's something to submit.
  const waiting = spec.ready === false;
  const submit = spec.checks === false ? connectOnly : testAndConnect;
  return flowPage({
    parent: { ...input.back, href: workspaceUrl(input.back.href, proposalId) },
    mark: productMark(integration.mark, { large: true }),
    title: `Connect ${integration.label}`,
    form: {
      action: workspaceUrl(View.connectPath(integration.key), proposalId),
      fields: workspaceFields(proposalId),
      ...(spec.outside === undefined ? {} : { outside: spec.outside })
    },
    sections: [
      ...(spec.getIt === undefined ? [] : [{ title: spec.getIt.title, body: getIt(spec.getIt) }]),
      {
        title: spec.paste.title,
        body: `${Fields.renderAll(spec.paste.fields, submitted, notice)}${spec.paste.after?.(submitted, notice) ?? ""}`
      },
      ...choose,
      ...(spec.name === undefined
        ? []
        : [
            {
              title: "Name it",
              body: nameIt(integration, spec.name, submitted, notice, !waiting),
              locked: waiting
            }
          ])
    ],
    outcome: `${once}${refusal}`,
    // Test and connect opens once there's something to submit.
    submit: `${
      waiting ? `<fieldset class="fieldset" disabled>${submit}</fieldset>` : submit
    }${linkButton("Cancel", workspaceUrl(input.back.href, proposalId), { kind: "quiet" })}`
  });
};
