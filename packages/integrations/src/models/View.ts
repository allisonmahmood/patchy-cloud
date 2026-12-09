import { workspaceUrl } from "@patchy/core";
import {
  ago,
  badge,
  button,
  checkbox,
  choiceGroup,
  detailPage,
  dialog,
  dot,
  emptyState,
  escapeAttribute,
  escapeHtml,
  facts,
  field,
  idFor,
  input,
  linkButton,
  menu,
  notice as noticeBox,
  prefixInput,
  productMark,
  radio,
  refusal,
  row,
  rows,
  section,
  select,
  settingsPage,
  table,
  type Template
} from "@patchy/core";
import type { ModelRoleKind } from "@patchy/api";
import type { RuntimeLog } from "@patchy/runtime";
import * as ConnectionStore from "../ConnectionStore.js";
import * as View from "../ConnectionsView.js";
import * as Fields from "../Fields.js";
import * as Models from "./Models.js";
import type * as Operations from "./Operations.js";
import * as ProviderPage from "./ProviderPage.js";

/**
 * The Models page, providers first, rendered from plain values: each connected provider is a
 * section with its roles under it, and every change is a dialog over the page at its own address.
 * Members never reach it; providers appear nowhere else.
 */

/**
 * What an admin does to a provider or a role; `reconnect` is Resume and `check` is Check key,
 * posts with no dialog; `test` is a role's test call.
 */
export type Action =
  | "add-role"
  | "rotate"
  | "readdress"
  | "disconnect"
  | "reconnect"
  | "delete"
  | "edit"
  | "check"
  | "test";

export const path = View.modelsPath;
/** The providers Patchy can keep a key for, to connect another, at the page's own address. */
export const providersPath = `${path}?connect`;
/** Where a dialog opens, and where its form posts. */
const dialogPath = View.modelsDialogPath;
const recordPath = View.modelsRecordPath;

/** The company's Models records, read once for a page. */
export interface Records {
  readonly providers: ReadonlyArray<ConnectionStore.ModelProvider>;
  readonly roles: ReadonlyArray<ConnectionStore.ModelsConnection>;
  readonly usage: ReadonlyMap<string, ConnectionStore.Usage>;
  /** Each provider's last key check, by provider id. */
  readonly checks: ReadonlyMap<string, ConnectionStore.KeyCheck>;
  /** Each role's last seven days of calls, by role id, or that they couldn't be read. */
  readonly week: ReadonlyMap<string, ConnectionStore.RoleWeek> | "unavailable";
  /** When the page was read, for how long ago a key was checked. */
  readonly now: number;
}

/**
 * The models a role's dialog suggests, read from its provider as the dialog opened, each with the
 * kinds of role it was listed for: advice, which never refuses anything.
 */
export interface Suggestions {
  readonly models: ReadonlyArray<{
    readonly id: string;
    readonly kinds: ReadonlyArray<ModelRoleKind>;
  }>;
}

/** What a dialog's form holds after a refused or warned submit, drawn again as it was sent. */
export interface Form {
  readonly submitted?: Fields.Submitted;
  readonly audience?: {
    readonly kind: string | undefined;
    readonly teamIds: ReadonlyArray<string>;
  };
  readonly notice?: View.Notice;
  /** The live patches a narrower audience would cut off, to save again past. */
  readonly cutOff?: ReadonlyArray<string>;
}

const plural = (count: number, one: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : `${one}s`}`;
const code = (text: string) => `<code>${escapeHtml(text)}</code>`;

/** A provider by its type, and by its name once it isn't the first of it: "OpenAI · backup". */
export const providerName = (
  provider: Pick<ConnectionStore.ModelProvider, "integration" | "handle">
) =>
  `${ProviderPage.pages[provider.integration].integration.label}${provider.handle === "main" ? "" : ` · ${provider.handle}`}`;
const roleName = (role: { readonly handle: string }) => `models/${role.handle}`;

const usageOf = (records: Records, id: string) => records.usage.get(id) ?? ConnectionStore.unused;
const rolesOn = (records: Records, providerId: string) =>
  records.roles.filter((role) => role.role.providerId === providerId);
const providerOf = (records: Records, role: ConnectionStore.ModelsConnection) =>
  records.providers.find((provider) => provider.id === role.role.providerId);

/** A role's state: Paused by its own Pause, Stopped while its provider is paused or unknown. */
const roleStatus = (role: ConnectionStore.ModelsConnection) =>
  role.status === "disconnected"
    ? badge("Paused")
    : role.role.provider?.status !== "connected"
      ? badge("Stopped")
      : dot("Connected", "success");

/** Where a role's calls open, over the page at its own address. */
export const callsPath = (id: string) => `${path}?calls=${encodeURIComponent(id)}`;

/**
 * One side of a week's tokens: its total as providers reported it, a zero included; unknown when
 * none reported it; and, when only some did, for how many calls it is unknown, so a part never
 * reads as the whole.
 */
const sideWords = (week: ConnectionStore.RoleWeek, side: "in" | "out") => {
  const [total, unreported] =
    side === "in"
      ? [week.inputTokens, week.inputUnreported]
      : [week.outputTokens, week.outputUnreported];
  if (unreported === week.calls) return `unknown ${side}`;
  const known = `${View.tokenCount(total)} ${side}`;
  return unreported === 0 ? known : `${known} (unknown for ${plural(unreported, "call")})`;
};

/**
 * A role's last seven days in words: its calls, those that failed, and each side's tokens; when
 * each side went unreported for as many calls, that number is said once. Not that they were the
 * same calls: the counts can't tell.
 */
const weekWords = (week: ConnectionStore.RoleWeek) => ({
  calls: [
    plural(week.calls, "call"),
    ...(week.failures === 0 ? [] : [`${week.failures.toLocaleString("en-US")} failed`])
  ].join(" · "),
  tokens:
    week.inputUnreported === week.calls && week.outputUnreported === week.calls
      ? "Tokens unknown"
      : week.inputUnreported === week.outputUnreported && week.inputUnreported > 0
        ? `Tokens ${View.tokenCount(week.inputTokens)} in · ${View.tokenCount(week.outputTokens)} out, each unknown for ${plural(week.inputUnreported, "call")}`
        : `Tokens ${sideWords(week, "in")} · ${sideWords(week, "out")}`
});

/**
 * A role's last seven days, in the column that held Used by, opening its calls; a role no call
 * reached in them says so, and counts that couldn't be read say that instead, still opening the
 * calls, which are read apart from them.
 */
const weekCell = (
  records: Records,
  role: ConnectionStore.ModelsConnection,
  proposalId?: string
) => {
  const href = escapeAttribute(callsPath(role.id));
  if (records.week === "unavailable")
    return `<a href="${escapeAttribute(workspaceUrl(href, proposalId))}">Couldn't be read</a>`;
  const week = records.week.get(role.id);
  if (week === undefined)
    return `<a href="${escapeAttribute(workspaceUrl(href, proposalId))}">No calls in 7 days</a>`;
  const words = weekWords(week);
  return `<div class="row-main"><a href="${escapeAttribute(workspaceUrl(href, proposalId))}">${escapeHtml(words.calls)}</a><span class="row-desc">${escapeHtml(words.tokens)}</span></div>`;
};

const roleMenu = (role: ConnectionStore.ModelsConnection, proposalId?: string) =>
  menu({
    id: idFor("role-menu", role.id),
    label: roleName(role),
    items: [
      { kind: "link", label: "Edit…", href: workspaceUrl(dialogPath(role.id, "edit"), proposalId) },
      {
        kind: "link",
        label: "Test call…",
        href: workspaceUrl(dialogPath(role.id, "test"), proposalId)
      },
      { kind: "link", label: "Calls", href: workspaceUrl(callsPath(role.id), proposalId) },
      role.status === "connected"
        ? {
            kind: "link",
            label: "Pause…",
            href: workspaceUrl(dialogPath(role.id, "disconnect"), proposalId)
          }
        : {
            kind: "post",
            label: "Resume",
            action: workspaceUrl(recordPath(role.id, "reconnect"), proposalId)
          },
      { kind: "rule" },
      {
        kind: "link",
        label: "Delete…",
        href: workspaceUrl(dialogPath(role.id, "delete"), proposalId),
        danger: true
      }
    ]
  });

const rolesTable = (
  records: Records,
  roles: ReadonlyArray<ConnectionStore.ModelsConnection>,
  label: string,
  proposalId?: string
) =>
  roles.length === 0
    ? `<div class="box">${emptyState({ title: "No roles yet" })}</div>`
    : table({
        label,
        columns: [
          { label: "Role" },
          { label: "Kind", nowrap: true },
          { label: "Model", nowrap: true },
          { label: "Last 7 days" },
          { label: "Status", nowrap: true },
          { label: "Actions", hidden: true, align: "end" }
        ],
        rows: roles.map((role) => [
          // Its id is the row's address, as the Teams page links to it.
          `<div class="cell-name" id="${idFor("role", role.id)}"><div class="row-main"><span class="strong">${escapeHtml(roleName(role))}</span>${role.description === "" ? "" : `<span class="row-desc">${escapeHtml(role.description)}</span>`}</div></div>`,
          escapeHtml(ProviderPage.kindLabel(role.role.kind)),
          code(role.role.model),
          weekCell(records, role, proposalId),
          roleStatus(role),
          roleMenu(role, proposalId)
        ])
      });

/** Why a key's last check failed, as its provider's row says it, after "Key refused". */
const failed: { readonly [O in Exclude<ConnectionStore.KeyCheckOutcome, "ok">]: string } = {
  key: "the provider doesn't accept it",
  permission: "it may not list the provider's models",
  access: "the provider kept Patchy out",
  management: "it's a management key, which can't call models",
  region: "its guardrails allow only regional addresses",
  address: "its resource or region has no address",
  quota: "the account's billing or spend limit",
  rate: "the provider was refusing requests for now",
  unavailable: "the provider didn't answer"
};
/**
 * When a provider's key was last checked, and how that ended; nothing before its first. A free
 * read accepting a key says nothing of calls, which only a call shows.
 */
const checked = (
  provider: ConnectionStore.ModelProvider,
  check: ConnectionStore.KeyCheck | undefined,
  now: number
) =>
  check === undefined
    ? ""
    : check.outcome === "ok"
      ? ` · Key accepted ${ago(check.at, now)}`
      : // An OpenAI-compatible provider's address that resolves to nothing or to no public
        // address, or that Patchy can't read: its key was never sent, so it wasn't refused.
        check.outcome === "address" && provider.integration === "openai-compatible"
        ? ` · Key not sent ${ago(check.at, now)}: Patchy can't dial its address`
        : ` · Key refused ${ago(check.at, now)}: ${failed[check.outcome]}`;

/**
 * One provider: a row with its mark, its type, its state and its key's last check, Add role or
 * Resume and its menu, then its roles.
 */
const providerSection = (
  records: Records,
  provider: ConnectionStore.ModelProvider,
  proposalId?: string
) => {
  const name = providerName(provider);
  const connected = provider.status === "connected";
  const actions = `${
    connected
      ? linkButton("Add role", workspaceUrl(dialogPath(provider.id, "add-role"), proposalId), {
          size: "sm",
          ariaLabel: `Add a role on ${name}`
        })
      : View.postForm(
          recordPath(provider.id, "reconnect"),
          "Resume",
          {
            size: "sm",
            pendingLabel: "Checking key…"
          },
          proposalId
        )
  }${menu({
    id: idFor("provider-menu", provider.id),
    label: name,
    items: [
      {
        kind: "post",
        label: "Check key",
        action: workspaceUrl(recordPath(provider.id, "check"), proposalId),
        pendingLabel: "Checking key…"
      },
      {
        kind: "link",
        label: "Replace key…",
        href: workspaceUrl(dialogPath(provider.id, "rotate"), proposalId)
      },
      // A key is bound to its address, so moving it is its own change, for the one provider an
      // admin typed an address for.
      ...(provider.integration === "openai-compatible"
        ? [
            {
              kind: "link" as const,
              label: "Change address…",
              href: workspaceUrl(dialogPath(provider.id, "readdress"), proposalId)
            }
          ]
        : []),
      ...(connected
        ? [
            {
              kind: "link" as const,
              label: "Pause…",
              href: workspaceUrl(dialogPath(provider.id, "disconnect"), proposalId)
            }
          ]
        : []),
      { kind: "rule" },
      {
        kind: "link",
        label: "Delete…",
        href: workspaceUrl(dialogPath(provider.id, "delete"), proposalId),
        danger: true
      }
    ]
  })}`;
  return section({
    id: idFor("provider", provider.id),
    // Flush with the table under it, its end under its name on a phone.
    body: `<div class="rows-flush">${rows([
      row({
        lead: productMark(ProviderPage.pages[provider.integration].integration.mark),
        name,
        description: `${connected ? "Connected" : "Paused, so its roles are stopped"}${checked(
          provider,
          records.checks.get(provider.id),
          records.now
        )}`,
        end: actions
      })
    ])}</div>${rolesTable(records, rolesOn(records, provider.id), `Roles on ${name}`, proposalId)}`
  });
};

const providerOffers = () => Models.providers.map(ProviderPage.providerOffer);

/** The calls across every role the page shows, over the same seven days. */
const weekTotal = (records: Records, week: ReadonlyMap<string, ConnectionStore.RoleWeek>) =>
  records.roles.reduce((total, role) => total + (week.get(role.id)?.calls ?? 0), 0);

/**
 * A role's calls over the page: its last seven days, then its latest calls, from any day, as
 * every connection's Calls tab lists them, only those its reader may see, with each call's tokens
 * beside it. Test and dev calls are among them, marked so. A list left empty while the week
 * counted calls says none are visible to its reader, not that there were none.
 */
export const callsDialog = (
  role: ConnectionStore.ModelsConnection,
  records: Records,
  calls: {
    readonly list: ReadonlyArray<RuntimeLog.Call> | "unavailable";
    readonly names: View.CallNames;
    readonly logged: string;
  },
  proposalId?: string
) => {
  const week = records.week === "unavailable" ? undefined : records.week.get(role.id);
  const summary =
    records.week === "unavailable"
      ? "Its last 7 days couldn't be read."
      : week === undefined
        ? "No calls in the last 7 days."
        : (() => {
            const words = weekWords(week);
            return `Last 7 days: ${words.calls}. ${words.tokens}.`;
          })();
  return dialog({
    id: "models-dialog",
    title: `Calls to ${roleName(role)}`,
    closeHref: workspaceUrl(path, proposalId),
    size: "wide",
    body: `<p class="prose">${escapeHtml(summary)}</p><h3 class="section-title">Latest calls</h3>${View.callsTable(
      calls.list,
      calls.names,
      calls.logged,
      // An empty list says no more than is known: none visible when the week counted calls, no
      // claim of any when it couldn't be read, and none yet when it counted none.
      {
        tokens: true,
        ...(records.week === "unavailable"
          ? { empty: "No calls visible to you" }
          : week === undefined
            ? {}
            : { empty: "None of its calls are visible to you" })
      }
    )}`,
    // Nothing here to fill in: focus starts at the top, with the latest calls in sight.
    foot: linkButton("Close", workspaceUrl(path, proposalId))
  });
};

/**
 * `/settings/integrations/models`: a section per provider, its roles under it, with the page's
 * one notice or receipt under its header. With nothing connected, the providers to connect in
 * their place, as Integrations lists the integrations. A role whose provider this release doesn't
 * know is listed last, so it can still be moved or deleted.
 */
export const renderPage = (
  input: {
    readonly records: Records;
    readonly notice?: View.Notice;
  },
  proposalId?: string
): Template => {
  const { records } = input;
  const unplaced = records.roles.filter((role) => providerOf(records, role) === undefined);
  const empty = records.providers.length === 0 && unplaced.length === 0;
  return detailPage({
    parent: { label: "Integrations", href: workspaceUrl(View.indexPath, proposalId) },
    mark: productMark(ProviderPage.offer.integration.mark, { large: true }),
    title: "Models",
    meta: empty
      ? ["Nothing connected yet"]
      : [
          escapeHtml(plural(records.providers.length, "provider")),
          escapeHtml(plural(records.roles.length, "role")),
          ...(records.week === "unavailable" || records.roles.length === 0
            ? []
            : [escapeHtml(`${plural(weekTotal(records, records.week), "call")} in 7 days`)])
        ],
    ...(empty
      ? {}
      : {
          actions: linkButton("Connect a provider", workspaceUrl(providersPath, proposalId), {
            kind: "primary",
            icon: "plus"
          })
        }),
    // A refusal takes the focus, so it is read first; a receipt stays where it is.
    tabs:
      input.notice?.status !== undefined && input.notice.status >= 400
        ? refusal(View.feedback(input.notice, proposalId))
        : View.feedback(input.notice, proposalId),
    main: empty
      ? `<div class="page-flow">${View.catalogue(providerOffers(), [], true, proposalId)}</div>`
      : [
          ...records.providers.map((provider) => providerSection(records, provider, proposalId)),
          ...(unplaced.length === 0
            ? []
            : [
                section({
                  title: "On a provider this server doesn't know",
                  body: rolesTable(records, unplaced, "Roles on an unknown provider", proposalId)
                })
              ])
        ].join("")
  });
};

/** `/settings/integrations/models?connect`: every provider Patchy keeps a key for, with Connect. */
export const renderProviders = (records: Records, proposalId?: string): Template =>
  settingsPage({
    parent: { label: "Models", href: workspaceUrl(path, proposalId) },
    title: "Connect a provider",
    cards: [
      `<div class="page-flow">${View.catalogue(
        providerOffers(),
        records.providers.map((provider) => ({
          integration: ProviderPage.pages[provider.integration].integration
        })),
        true,
        proposalId
      )}</div>`
    ]
  });

// ---------- dialogs over the page ----------

/** A refusal at its field when the dialog shows that field, else above its actions, in focus. */
const placed = (notice: View.Notice | undefined, shown: ReadonlyArray<View.Field>) =>
  notice?.field !== undefined && !shown.includes(notice.field)
    ? { ...notice, field: undefined }
    : notice;
const refusalBlock = (notice: View.Notice | undefined, proposalId?: string) =>
  notice === undefined || notice.field !== undefined
    ? ""
    : refusal(View.feedback(notice, proposalId));
const cancel = (autofocus: boolean, proposalId?: string) =>
  linkButton("Cancel", workspaceUrl(path, proposalId), { kind: "quiet", autofocus });
/** A protocol field the form sends back as drawn, such as the revision an Edit was drawn from. */
const hiddenField = (name: string, value: string) =>
  `<input type="hidden" name="${escapeAttribute(name)}" value="${escapeAttribute(value)}">`;
/** At most this many patches by name in a dialog; the rest are counted. */
const LISTED = 10;
const patchRows = (patches: ReadonlyArray<string>, proposalId?: string) =>
  `${rows(
    patches.slice(0, LISTED).map((patch) =>
      row({
        name: patch,
        href: workspaceUrl(`/patches/${encodeURIComponent(patch)}`, proposalId)
      })
    ),
    true
  )}${patches.length > LISTED ? `<p class="meta">${escapeHtml(`And ${patches.length - LISTED} more.`)}</p>` : ""}`;
/**
 * The live patches a Pause reaches, by the rule its event reports: those whose current version
 * declares the record while it serves them, whatever their owners may still build with.
 */
const reaches = (patches: ReadonlyArray<string>, proposalId?: string) =>
  patches.length === 0
    ? `<p class="meta">No live patch declares it now.</p>`
    : `<p>${escapeHtml(patches.length === 1 ? "This live patch declares it:" : `These ${patches.length} live patches declare it:`)}</p>${patchRows(patches, proposalId)}`;

const shell = (
  spec: {
    readonly action: Action;
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly foot: string;
    readonly form?: boolean;
  },
  proposalId?: string
) =>
  dialog({
    id: "models-dialog",
    title: spec.title,
    closeHref: workspaceUrl(path, proposalId),
    size: "lg",
    ...(spec.form === false
      ? {}
      : { form: { action: workspaceUrl(recordPath(spec.id, spec.action), proposalId) } }),
    body: spec.body,
    foot: spec.foot
  });

/** A record already paused: nothing for Pause to stop, and the way back. */
const alreadyPaused = (id: string, name: string, proposalId?: string) =>
  shell(
    {
      action: "disconnect",
      id,
      title: `${name} is paused`,
      form: false,
      body: `<p class="prose">It's paused already, so Pause would change nothing.</p>`,
      foot: linkButton("Close", workspaceUrl(path, proposalId), { autofocus: true })
    },
    proposalId
  );

/**
 * Pause a provider: its roles' next calls are refused and everything is kept, naming the live
 * patches that declare them, as the change's own event will.
 */
export const pauseProvider = (
  provider: ConnectionStore.ModelProvider,
  reached: ReadonlyArray<string>,
  form: Form,
  proposalId?: string
) => {
  const name = providerName(provider);
  if (provider.status === "disconnected") return alreadyPaused(provider.id, name, proposalId);
  const notice = form.notice;
  return shell(
    {
      action: "disconnect",
      id: provider.id,
      title: `Pause ${name}?`,
      body: `<p class="prose">Its roles stop from their next call. Its key and every setting are kept. Resume starts again those of its roles not paused on their own.</p>${reaches(reached, proposalId)}${refusalBlock(notice, proposalId)}`,
      foot: `${cancel(notice === undefined, proposalId)}${button(`Pause ${name}`, { kind: "danger", pendingLabel: "Pausing…" })}`
    },
    proposalId
  );
};

/**
 * Pause a role: the live patches that declare it, refused from their next call until it resumes;
 * or, on a provider that is paused or this server doesn't know, that it stops nothing now and
 * what its Resume would leave it.
 */
export const pauseRole = (
  role: ConnectionStore.ModelsConnection,
  reached: ReadonlyArray<string>,
  form: Form,
  proposalId?: string
) => {
  if (role.status === "disconnected") return alreadyPaused(role.id, roleName(role), proposalId);
  const notice = form.notice;
  return shell(
    {
      action: "disconnect",
      id: role.id,
      title: `Pause ${roleName(role)}?`,
      body: `${
        role.role.provider === null
          ? `<p class="prose">Its settings are kept. This server doesn't know its provider, so it calls nothing now. Resumed, it stays stopped until Edit moves it to a provider this server knows.</p>`
          : role.role.provider.status !== "connected"
            ? `<p class="prose">Its settings are kept. Its provider is paused already, so pausing it stops nothing now. Resumed, it stays stopped until its provider resumes.</p>`
            : `<p class="prose">Its settings are kept, and Resume starts it again.</p>${reaches(reached, proposalId)}`
      }${refusalBlock(notice, proposalId)}`,
      foot: `${cancel(notice === undefined, proposalId)}${button(`Pause ${roleName(role)}`, { kind: "danger", pendingLabel: "Pausing…" })}`
    },
    proposalId
  );
};

/**
 * Delete a provider, or why it can't be: the roles that use it, in the store's own words, with
 * Pause instead.
 */
export const deleteProvider = (
  records: Records,
  provider: ConnectionStore.ModelProvider,
  form: Form,
  proposalId?: string
) => {
  const name = providerName(provider);
  const roles = rolesOn(records, provider.id);
  if (roles.length > 0)
    return shell(
      {
        action: "delete",
        id: provider.id,
        title: `${name} is in use`,
        form: false,
        body: `<p class="prose">${escapeHtml(new ConnectionStore.ProviderInUse({ roles: roles.map((role) => role.handle) }).message)}</p>`,
        foot: `${linkButton("Close", workspaceUrl(path, proposalId), { autofocus: true })}${
          provider.status === "connected"
            ? linkButton(
                `Pause ${name}…`,
                workspaceUrl(dialogPath(provider.id, "disconnect"), proposalId)
              )
            : ""
        }`
      },
      proposalId
    );
  return shell(
    {
      action: "delete",
      id: provider.id,
      title: `Delete ${name}?`,
      body: `<p class="prose">No role uses it. Patchy forgets its key. This can't be undone.</p>${refusalBlock(form.notice, proposalId)}`,
      foot: `${cancel(form.notice === undefined, proposalId)}${button(`Delete ${name}`, { kind: "danger-solid", pendingLabel: "Deleting…" })}`
    },
    proposalId
  );
};

/** Why a role a stored version declares can't be deleted, naming every patch that keeps it. */
const declaredBy = (usage: ConnectionStore.Usage) => {
  const live = usage.usedBy;
  const stored = usage.declaredBy;
  if (live.length > 0)
    return `Used by ${View.listed(live)}, so it can't be deleted. Remove it from ${live.length === 1 ? "that patch" : "those patches"} first, or pause it instead.${stored.length === 0 ? "" : ` Stored versions of ${View.listed(stored)} declare it too.`}`;
  return `${stored.length === 0 ? "A stored patch version declares it" : `Stored versions of ${View.listed(stored)} still declare it`}, so it can be deleted only once none does. Pause it instead.`;
};

/** A request's input as the wire sends it: a string as it is, anything else as its JSON. */
const asSent = (input: unknown) => (typeof input === "string" ? input : JSON.stringify(input));

/**
 * Why a role can't take a test call as it stands, in Patchy's words, with the code the call
 * would refuse with and the way out that exists in that state; or nothing: paused, on a provider
 * that is paused or this server doesn't know, or on one that doesn't serve its kind.
 */
export const untestable = (
  records: Records,
  role: ConnectionStore.ModelsConnection,
  proposalId?: string
):
  | {
      readonly message: string;
      readonly code: string;
      /** Where to go instead, as a link, for a refusal drawn on the page. */
      readonly next: { readonly href: string; readonly label: string };
      /** The way out as the dialog offers it: Resume posts, Edit opens. */
      readonly action: string;
    }
  | undefined => {
  const edit = {
    next: { href: workspaceUrl(dialogPath(role.id, "edit"), proposalId), label: "Edit role" },
    action: linkButton("Edit role…", workspaceUrl(dialogPath(role.id, "edit"), proposalId), {
      kind: "primary"
    })
  };
  if (role.status !== "connected")
    return {
      message: "It's paused. Resume it to test it.",
      code: "access_denied",
      next: {
        href: workspaceUrl(`${path}#${idFor("role", role.id)}`, proposalId),
        label: "Go to the role"
      },
      action: workspaceUrl(
        View.postForm(recordPath(role.id, "reconnect"), "Resume", { kind: "primary" }, proposalId),
        proposalId
      )
    };
  const provider = providerOf(records, role);
  if (role.role.provider === null || provider === undefined)
    return {
      message: "Its provider isn't one this server knows. Edit moves it to one that is.",
      code: "source_unavailable",
      ...edit
    };
  if (provider.status !== "connected")
    return {
      message: `Its provider, ${providerName(provider)}, is paused. Resume the provider to test it.`,
      code: "access_denied",
      next: {
        href: workspaceUrl(`${path}#${idFor("provider", provider.id)}`, proposalId),
        label: "Go to the provider"
      },
      action: workspaceUrl(
        View.postForm(
          recordPath(provider.id, "reconnect"),
          `Resume ${providerName(provider)}`,
          {
            kind: "primary",
            pendingLabel: "Checking key…"
          },
          proposalId
        ),
        proposalId
      )
    };
  if (!Models.serves(provider.integration, role.role.kind))
    return {
      message: `${providerName(provider)} doesn't serve ${ProviderPage.kindLabel(role.role.kind).toLowerCase()} roles. Edit moves it to a provider that does.`,
      code: "invalid_request",
      ...edit
    };
  return undefined;
};

/**
 * A role's test call: exactly what it sends, to which model on which provider, and that it spends
 * a little on the company's key, unlike Check key, carrying what it showed so a change since
 * sends nothing; or why it can't run, with the way out. A refusal it was drawn again for, such as
 * a change since it was shown, reads above its actions.
 */
export const testCall = (
  input: {
    readonly records: Records;
    readonly role: ConnectionStore.ModelsConnection;
    readonly request: Operations.TestRequest;
    readonly notice?: View.Notice | undefined;
  },
  proposalId?: string
) => {
  const { records, role, request } = input;
  const title = `Test call on ${roleName(role)}`;
  const blocked = untestable(records, role, proposalId);
  const provider = providerOf(records, role);
  if (blocked !== undefined || provider === undefined)
    return shell(
      {
        action: "test",
        id: role.id,
        title,
        form: false,
        body: `<p class="prose">${escapeHtml(blocked?.message ?? "")}</p>`,
        foot: `${linkButton("Close", workspaceUrl(path, proposalId), { kind: "quiet", autofocus: true })}${blocked?.action ?? ""}`
      },
      proposalId
    );
  const sends: ReadonlyArray<readonly [string, string]> =
    request.op === "models.decide"
      ? [
          ...Object.values(request.args.questions).map(
            (question) => ["Question", `${escapeHtml(question.instructions)} (yes or no)`] as const
          ),
          ["Input", escapeHtml(asSent(request.args.input))]
        ]
      : [
          ["Instructions", escapeHtml(request.args.instructions ?? "")],
          ["Input", escapeHtml(asSent(request.args.input))],
          ["Answer", `At most ${request.args.maxOutputTokens} tokens`]
        ];
  return shell(
    {
      action: "test",
      id: role.id,
      title,
      body: `${hiddenField("providerId", provider.id)}${hiddenField("model", role.role.model)}${hiddenField("credentialRevision", String(provider.credentialRevision))}<p class="prose">A real call to its model, which spends a little on the company's ${escapeHtml(providerName(provider))} key. Check key is the free one.</p>${facts(
        [
          ["Model", code(role.role.model)],
          ["Provider", escapeHtml(providerName(provider))],
          ...sends
        ]
      )}${refusalBlock(input.notice, proposalId)}`,
      // A refusal over the form takes the focus, so Enter can't send what changed unread.
      foot: `${cancel(false, proposalId)}${button("Run test call", { kind: "primary", pendingLabel: "Calling…", autofocus: input.notice === undefined })}`
    },
    proposalId
  );
};

/** Delete a role, or why it can't be: the patches that declare it, with Pause instead. */
export const deleteRole = (
  role: ConnectionStore.ModelsConnection,
  records: Records,
  form: Form,
  proposalId?: string
) => {
  const usage = usageOf(records, role.id);
  if (usage.declared)
    return shell(
      {
        action: "delete",
        id: role.id,
        title: `${roleName(role)} is in use`,
        form: false,
        body: `<p class="prose">${escapeHtml(declaredBy(usage))}</p>`,
        foot: `${linkButton("Close", workspaceUrl(path, proposalId), { autofocus: true })}${
          role.status === "connected"
            ? linkButton(
                `Pause ${roleName(role)}…`,
                workspaceUrl(dialogPath(role.id, "disconnect"), proposalId)
              )
            : ""
        }`
      },
      proposalId
    );
  return shell(
    {
      action: "delete",
      id: role.id,
      title: `Delete ${roleName(role)}?`,
      body: `<p class="prose">No stored patch version declares it. Patchy forgets the role and frees its name. This can't be undone.</p>${refusalBlock(form.notice, proposalId)}`,
      foot: `${cancel(form.notice === undefined, proposalId)}${button(`Delete ${roleName(role)}`, { kind: "danger-solid", pendingLabel: "Deleting…" })}`
    },
    proposalId
  );
};

/**
 * What a key's dialog showed, sent back with its form: the revision of the key it was drawn at
 * and where its calls went, read together, so the change is refused, nothing sent, once either has
 * changed since.
 */
const shown = (at: ConnectionStore.ProviderDestination) =>
  `${hiddenField("credentialRevision", String(at.credentialRevision))}${hiddenField("destination", at.destination?.name ?? "")}`;

/**
 * Replace key: the provider's own connect fields, but for where its calls go, its resource,
 * region or address, which it shows and keeps; a paused one stays paused. Any notice its page
 * gives sits under that, unless a refusal holds the dialog's one notice. One whose stored
 * credentials don't say where its calls go can't keep it, so it says so instead and asks for
 * nothing, pointing an OpenAI-compatible one to Change address.
 */
export const replaceKey = (
  provider: ConnectionStore.ModelProvider,
  at: ConnectionStore.ProviderDestination,
  form: Form,
  proposalId?: string
) => {
  const destination = at.destination;
  const unkept = ConnectionStore.keptDestination(destination);
  if (unkept !== undefined) {
    return shell(
      {
        action: "rotate",
        id: provider.id,
        title: `Replace the key for ${providerName(provider)}`,
        form: false,
        body: refusal(
          View.feedback({ message: unkept.message, code: unkept.code, status: 409 }, proposalId)
        ),
        // The refusal takes the focus, as a refused dialog's does.
        foot: `${linkButton("Close", workspaceUrl(path, proposalId), { kind: "quiet" })}${
          provider.integration === "openai-compatible"
            ? linkButton(
                "Change address",
                workspaceUrl(dialogPath(provider.id, "readdress"), proposalId)
              )
            : ""
        }`
      },
      proposalId
    );
  }
  const page = ProviderPage.pages[provider.integration];
  const all = Fields.flat(page.connect.paste.fields);
  const kept = all.find((spec) => spec.field === destination?.value);
  const fields = all.filter((spec) => spec !== kept);
  const notice = placed(
    form.notice,
    fields.map((spec) => spec.field)
  );
  const refused = refusalBlock(notice, proposalId);
  const said =
    page.replaceKey === undefined || refused !== ""
      ? ""
      : noticeBox({ tone: "info", title: page.replaceKey.notice });
  return shell(
    {
      action: "rotate",
      id: provider.id,
      title: `Replace the key for ${providerName(provider)}`,
      body: `${shown(at)}<p class="prose">${provider.status === "connected" ? "Its roles call with the new key from their next call." : "It stays paused until you resume it."}</p>${said}${kept === undefined || destination?.name === undefined ? "" : facts([[kept.label, `<code>${escapeHtml(destination.name)}</code>`]])}${Fields.renderAll(fields, form.submitted ?? {}, notice, true)}${refused}`,
      foot: `${cancel(false, proposalId)}${button("Replace key", { kind: "primary", pendingLabel: "Replacing…" })}`
    },
    proposalId
  );
};

/**
 * Change address, for an OpenAI-compatible provider: the address it has now, and a new one with a
 * key for it, since a key is bound to the address it was checked at and never sent to another.
 * Nothing is saved until the new address answers its key's check through the same dial as every
 * call; a paused provider stays paused.
 */
export const changeAddress = (
  provider: ConnectionStore.ModelProvider,
  at: ConnectionStore.ProviderDestination,
  form: Form,
  proposalId?: string
) => {
  const destination = at.destination;
  const fields = Fields.flat(ProviderPage.pages[provider.integration].connect.paste.fields).map(
    (spec) => (spec.field === "address" ? { ...spec, label: "New address" } : spec)
  );
  const notice = placed(
    form.notice,
    fields.map((spec) => spec.field)
  );
  return shell(
    {
      action: "readdress",
      id: provider.id,
      title: `Change the address of ${providerName(provider)}`,
      body: `${shown(at)}<p class="prose">Its key goes only to the address it was checked at, so give the new address's key too. Patchy checks it there before anything changes${provider.status === "connected" ? ", and its roles call the new address from their next call" : "; it stays paused until you resume it"}.</p>${facts(
        [
          [
            "Address now",
            destination?.name === undefined
              ? "Unreadable"
              : `<code>${escapeHtml(destination.name)}</code>`
          ]
        ]
      )}${Fields.renderAll(fields, form.submitted ?? {}, notice, true)}${refusalBlock(notice, proposalId)}`,
      foot: `${cancel(false, proposalId)}${button("Change address", { kind: "primary", pendingLabel: "Checking…" })}`
    },
    proposalId
  );
};

/**
 * A role's model, by its provider's word for it, with what it takes there: the decision sentence
 * only where the role is, or may be, a decision role. On no provider yet, a plain model field.
 */
const modelField = (spec: {
  readonly provider: Models.Provider | undefined;
  readonly decision: boolean;
  readonly submitted: Fields.Submitted;
  readonly notice: View.Notice | undefined;
  readonly models?: Suggestions | undefined;
  /**
   * The dialog offers more than one kind, as Add role does before its kind is chosen: each model
   * then says which it was listed for in its native label, "openai/gpt-5-mini · Text", whatever
   * came back, since the page has no script to follow the choice. The label starts with the id,
   * since Firefox shows and filters on the label in place of the value.
   */
  readonly kinds?: number;
}) => {
  const words =
    spec.provider === undefined ? { label: "Model" } : ProviderPage.pages[spec.provider].model;
  const hint = [words.hint, spec.decision ? words.decision : undefined]
    .filter((part) => part !== undefined)
    .join(" ");
  const error = Fields.errorAt("model", spec.notice);
  const suggested = spec.models?.models ?? [];
  const labelled = (spec.kinds ?? 1) > 1;
  return `${field({
    id: "role-model",
    label: words.label,
    ...(hint === "" ? {} : { hint }),
    ...(error === undefined ? {} : { error }),
    control: (aria) =>
      input(aria, {
        name: "model",
        value: spec.submitted.model ?? "",
        required: true,
        maxlength: 200,
        mono: true,
        exact: true,
        autocomplete: "off",
        autofocus: error !== undefined,
        ...(suggested.length === 0 ? {} : { list: "role-model-suggestions" })
      })
  })}${
    suggested.length === 0
      ? ""
      : `<datalist id="role-model-suggestions">${suggested
          .map(
            (model) =>
              `<option value="${escapeAttribute(model.id)}"${
                labelled
                  ? ` label="${escapeAttribute(`${model.id} · ${model.kinds.map(ProviderPage.kindLabel).join(", ")}`)}"`
                  : ""
              }></option>`
          )
          .join("")}</datalist>`
  }`;
};

const descriptionField = (submitted: Fields.Submitted, notice: View.Notice | undefined) => {
  const error = Fields.errorAt("description", notice);
  return field({
    id: "role-description",
    label: "Description",
    optional: true,
    ...(error === undefined ? {} : { error }),
    control: (aria) =>
      input(aria, {
        name: "description",
        value: submitted.description ?? "",
        maxlength: 500,
        autofocus: error !== undefined
      })
  });
};

const guestsField = (checked: boolean) =>
  choiceGroup({
    id: "role-guests",
    legend: "Guests",
    choices: checkbox({
      name: "blockGuests",
      value: "1",
      label: "Block guests of patches that use it",
      checked
    })
  });

/**
 * Who can build with a role, and its guest block, as any connection's forms ask them; refused,
 * the audience takes the focus.
 */
const access = (input: {
  readonly company: string;
  readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly audience: NonNullable<Form["audience"]>;
  readonly blockGuests: boolean;
  readonly notice: View.Notice | undefined;
}) => {
  const error = Fields.errorAt("audience", input.notice);
  const audience = View.audienceFields({
    company: input.company,
    teams: input.teams,
    chosen: input.audience,
    ...(error === undefined ? {} : { error })
  });
  return `${error === undefined ? audience : Fields.focused(audience)}${guestsField(input.blockGuests)}`;
};

/**
 * Add role, from a provider's section: its name and kind, which never change, a description, its
 * model there, who can build with it and its guest block. Only the kinds the provider serves, with
 * what its page says of a decision role under Kind where one is among them.
 */
export const addRole = (
  input: {
    readonly provider: ConnectionStore.ModelProvider;
    readonly company: string;
    readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly form: Form;
    /** What its provider lists for the kinds it serves. */
    readonly models?: Suggestions;
  },
  proposalId?: string
) => {
  const { provider, form } = input;
  const submitted = form.submitted ?? {};
  const notice = placed(form.notice, ["handle", "kind", "description", "model", "audience"]);
  const kinds = ProviderPage.kindsOf(provider.integration);
  // A provider of one kind has it chosen; of two, the admin chooses, since it can't change.
  const chosen = submitted.kind ?? (kinds.length === 1 ? kinds[0] : undefined);
  const handleError = Fields.errorAt("handle", notice);
  const kindError = Fields.errorAt("kind", notice);
  const decision = kinds.includes("decision")
    ? ProviderPage.pages[provider.integration].kind?.decision
    : undefined;
  const kind = choiceGroup({
    id: "role-kind",
    legend: "Kind",
    ...(decision === undefined ? {} : { hint: decision }),
    ...(kindError === undefined ? {} : { error: kindError }),
    choices: (aria) =>
      kinds
        .map((each) =>
          radio({
            name: "kind",
            value: each,
            label: ProviderPage.kindLabel(each),
            checked: chosen === each,
            aria
          })
        )
        .join("")
  });
  return shell(
    {
      action: "add-role",
      id: provider.id,
      title: `Add a role on ${providerName(provider)}`,
      body: `${field({
        id: "role-handle",
        label: "Name",
        hint: "Its name and kind can't change later.",
        ...(handleError === undefined ? {} : { error: handleError }),
        control: (aria) =>
          prefixInput(aria, {
            name: "handle",
            prefix: "models/",
            value: submitted.handle ?? "",
            required: true,
            maxlength: 32,
            pattern: "[a-z0-9][a-z0-9\\-]{1,30}[a-z0-9]",
            autocomplete: "off",
            exact: true,
            width: "md",
            autofocus: handleError !== undefined || notice === undefined
          })
      })}${kindError === undefined ? kind : Fields.focused(kind)}${descriptionField(submitted, notice)}${modelField(
        {
          provider: provider.integration,
          decision: kinds.includes("decision"),
          submitted,
          notice,
          models: input.models,
          kinds: kinds.length
        }
      )}${access({
        company: input.company,
        teams: input.teams,
        audience: form.audience ?? { kind: "company", teamIds: [] },
        blockGuests: submitted.blockGuests === "1",
        notice
      })}${refusalBlock(notice, proposalId)}`,
      foot: `${cancel(false, proposalId)}${button("Add role", { kind: "primary", pendingLabel: "Adding…" })}`
    },
    proposalId
  );
};

/**
 * Edit a role: its name and kind shown fixed; its provider, model, description, audience and
 * guests editable; and the live patches that follow from their next call. A decision role's
 * Provider says what the pages of those it may be on say of a decision role. A role whose provider
 * isn't among the company's that serve its kind, such as one this server doesn't know, offers no
 * provider until one is chosen. A narrower audience that cuts patches off says which, to save
 * again past; the form carries the revision it was drawn from and what its warning showed.
 */
export const editRole = (
  input: {
    readonly role: ConnectionStore.ModelsConnection;
    readonly records: Records;
    readonly company: string;
    readonly teams: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    /** What the chosen provider lists for the role's kind. */
    readonly models?: Suggestions;
    /** What the form holds: the role as it stands, or what a refused save sent. */
    readonly form: Form & {
      readonly submitted: Fields.Submitted;
      readonly revision: string;
      /**
       * The audience and patches a cut-off warning showed, as Save anyway sends them back; kept
       * through a later question, such as the model's, so it isn't asked for again.
       */
      readonly acknowledged?: string;
      /** The provider a redraw asked the model on, so the same answer sent back stands. */
      readonly modelFor?: string;
    };
  },
  proposalId?: string
) => {
  const { role, records, form } = input;
  const submitted = form.submitted;
  const notice = placed(form.notice, ["provider", "model", "description", "audience"]);
  const eligible = records.providers.filter((provider) =>
    Models.serves(provider.integration, role.role.kind)
  );
  const mapped = eligible.some((provider) => provider.id === role.role.providerId);
  const chosen = eligible.find((provider) => provider.id === submitted.providerId);
  const providerError = Fields.errorAt("provider", notice);
  // What the pages of the providers a decision role may be on say of one, as Add role's Kind
  // does, each line once.
  const decision =
    role.role.kind === "decision"
      ? [
          ...new Set(
            eligible.flatMap((each) => ProviderPage.pages[each.integration].kind?.decision ?? [])
          )
        ].join(" ")
      : "";
  const provider = field({
    id: "role-provider",
    label: "Provider",
    ...(decision === "" ? {} : { hint: decision }),
    ...(providerError === undefined ? {} : { error: providerError }),
    control: (aria) =>
      select(aria, {
        name: "providerId",
        choices: [
          ...(mapped ? [] : [{ value: "", label: "Choose a provider" }]),
          ...eligible.map((each) => ({
            value: each.id,
            label: `${providerName(each)}${each.status === "connected" ? "" : " (paused)"}`
          }))
        ],
        value: chosen?.id ?? "",
        // Its first field, and the one a refusal of the provider is about; else what was
        // refused or warned has the focus.
        autofocus:
          providerError !== undefined || (notice === undefined && form.cutOff === undefined)
      })
  });
  const following = usageOf(records, role.id).usedBy;
  return shell(
    {
      action: "edit",
      id: role.id,
      title: `Edit ${roleName(role)}`,
      body: `${hiddenField("revision", form.revision)}${form.modelFor === undefined ? "" : hiddenField("modelFor", form.modelFor)}${facts(
        [
          ["Name", code(roleName(role))],
          ["Kind", escapeHtml(ProviderPage.kindLabel(role.role.kind))]
        ]
      )}${provider}${modelField({
        provider: chosen?.integration,
        decision: role.role.kind === "decision",
        submitted,
        notice,
        models: input.models
      })}${descriptionField(submitted, notice)}${access({
        company: input.company,
        teams: input.teams,
        audience: form.audience ?? { kind: "company", teamIds: [] },
        blockGuests: submitted.blockGuests === "1",
        notice
      })}${
        following.length === 0
          ? `<p class="meta">No live patch uses it now.</p>`
          : `<p>These patches follow the change from their next call:</p>${patchRows(following, proposalId)}`
      }${
        form.cutOff === undefined || form.acknowledged === undefined
          ? refusalBlock(notice, proposalId)
          : refusal(View.cutOffWarning(form.cutOff, proposalId))
      }${form.acknowledged === undefined ? "" : hiddenField("acknowledged", form.acknowledged)}`,
      foot: `${cancel(false, proposalId)}${button(form.cutOff === undefined ? "Save" : "Save anyway", { kind: "primary", pendingLabel: "Saving…" })}`
    },
    proposalId
  );
};
