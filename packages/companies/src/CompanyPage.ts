import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as UrlParams from "effect/http/UrlParams";
import type { SqlError } from "effect/sql/SqlError";
import { Analytics } from "@patchy/analytics";
import { capBody, type PatchState, type PatchIcon } from "@patchy/api";
import {
  ago,
  avatar,
  badge,
  button,
  card,
  choiceGroup,
  type Column,
  copyLine,
  copyScriptPath,
  dateLabel,
  dialog,
  emptyState,
  escapeAttribute,
  escapeHtml,
  facts,
  field,
  idFor,
  indexPage,
  input,
  linkButton,
  menu,
  type MenuItem,
  notice,
  patchMark,
  patchTitle,
  radio,
  refusal,
  row,
  rows,
  searchField,
  segmented,
  sentenceList,
  settingRow,
  settingsPage,
  switchForm,
  table,
  textarea
} from "@patchy/core";
import { registry } from "@patchy/limits/registry";
import { withReportedCommit } from "@patchy/sql";
import * as Companies from "./Companies.js";
import * as Invitations from "./Invitations.js";
import * as InviteLinks from "./InviteLinks.js";
import * as ResetLinks from "./ResetLinks.js";
import * as Users from "./Users.js";

interface Viewer {
  readonly user: { readonly id: string; readonly email: string; readonly name: string };
  readonly company: { readonly id: string; readonly handle: string; readonly name: string };
  readonly role: Users.Role;
}
/**
 * `view` reads People and `view-agent-access` reads Agent access; the rest are admins' own: their
 * forms, `view-guest-removal`, the confirmation before `remove-guest`, where invitations are links
 * (`InviteLinks`), `view-new-link`, the confirmation before `new-link`, and where people get reset
 * links (`ResetLinks`), `reset-link` and `revoke-reset-link`.
 */
export type Action =
  | { readonly kind: "view" }
  | { readonly kind: "view-agent-access" }
  | { readonly kind: "invite" }
  | { readonly kind: "agent-access" }
  | {
      readonly kind:
        | "revoke"
        | "resend"
        | "role"
        | "view-guest-removal"
        | "remove-guest"
        | "view-new-link"
        | "new-link"
        | "reset-link"
        | "revoke-reset-link";
      readonly id: string;
    };

/** A page drawn on core's templates, which carry their own header, or where a form went. */
export interface Page {
  readonly title: string;
  /** The template's heading slot: empty, as app templates draw their header in the body. */
  readonly heading?: string;
  readonly body: string;
  /** A dialog over the page, such as Invite people; the page behind it goes inert. */
  readonly overlay?: string;
  readonly status?: number;
  readonly redirect?: string;
  /** With a redirect, one line naming what the form did, read from server state; Auth shows it once. */
  readonly receipt?: string;
}

/**
 * How many live patches each user owns, among those the viewer can open. Patches depends on
 * Companies, so the server supplies this from Patches; left unset, the page has no Patches column.
 */
export const OwnedPatches = Context.Reference<
  | ((viewer: {
      readonly companyId: string;
      readonly userId: string;
    }) => Effect.Effect<ReadonlyMap<string, number>, SqlError>)
  | undefined
>("@patchy/companies/CompanyPage/OwnedPatches", { defaultValue: () => undefined });

/** A patch shared with a guest, who shared it and when. */
export interface GuestPatch {
  readonly publishedIcon?: PatchIcon;
  readonly name: string;
  readonly title: string;
  readonly tier: number;
  /** Its lifecycle state, or `disabled` once the operator took it down, which no one opens. */
  readonly state: typeof PatchState.Type | "disabled";
  /** The sharer's name. */
  readonly sharedBy: string;
  readonly sharedAt: Date;
}

/** Someone at another company with a patch of this company shared with them now. */
export interface Guest {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  /** Their own company's name. */
  readonly companyName: string;
  readonly patches: ReadonlyArray<GuestPatch>;
}

/**
 * The company's guests, from Patches' grants, which Companies cannot depend on: `list` by name,
 * and `removeAll`, which ends every grant one person holds here. Left unset, People has no guests.
 */
export const Guests = Context.Reference<
  | {
      /** As `viewerId` may see them: an admin every patch, anyone else the ones they can open. */
      readonly list: (
        companyId: string,
        viewerId: string
      ) => Effect.Effect<ReadonlyArray<Guest>, SqlError>;
      readonly removeAll: (input: {
        readonly companyId: string;
        readonly userId: string;
        readonly actorId: string;
      }) => Effect.Effect<void, SqlError>;
    }
  | undefined
>("@patchy/companies/CompanyPage/Guests", { defaultValue: () => undefined });

const shows = ["all", "admins", "invited", "guests", "deactivated"] as const;
type Show = (typeof shows)[number];
const showLabels: Record<Show, string> = {
  all: "All",
  admins: "Admins",
  invited: "Invited",
  guests: "Guests",
  deactivated: "Deactivated"
};

/** What a GET of the page narrows its list to. */
interface Filter {
  readonly show: Show;
  readonly query: string;
}

/** A refusal or a partial result, in plain words; the notice escapes it. */
interface Notice {
  readonly message: string;
  readonly status: number;
  /** A refusal or failure is danger, the default; a list sent in part is a warning. */
  readonly tone?: "warning" | "danger";
}

/** The invite form as submitted, kept after a refusal so a pasted list is not lost. */
interface Draft {
  readonly text: string;
  readonly role: Users.Role;
  /** Why the addresses were refused, under the field. */
  readonly problem?: string;
  /** What became of a list sent in part, or a refusal of the whole form, above its buttons. */
  readonly outcome?: Notice;
}

interface View {
  readonly filter?: Filter;
  /** A refusal about the page, above its list. */
  readonly notice?: Notice;
  /** Opens Invite people over the page; a draft opens it too. */
  readonly inviting?: boolean;
  readonly draft?: Draft;
  /** The guest an admin is about to remove, confirmed in a dialog over Guests. */
  readonly removing?: Guest;
  /** The pending invite an admin is about to make a new link for, confirmed in a dialog. */
  readonly renewing?: Companies.Invite;
  /** The link an invite form just made, shown this once in a dialog over the list. */
  readonly made?: InviteLinks.Made;
  /** The reset link Make reset link just made, shown this once in a dialog over the list. */
  readonly reset?: ResetLinks.Made;
}

const inviteBatch = registry["invites.batch"].default;
/** The longest address, in UTF-16 units. */
const MAX_ADDRESS_LENGTH = 254;
/**
 * Invite people's form, sized from what `isEmail` accepts. A UTF-16 unit takes at most 9 bytes
 * once percent-encoded: a three-byte UTF-8 character, each byte `%XX` (a four-byte one is two
 * units, 6 bytes each). A separator takes at most 9: a comma or semicolon and a CRLF. The cap
 * reads twice a full batch of the longest addresses, so a longer paste is refused by its count,
 * and 4 KiB more for the role and the list's filter (200 units of `q`): 233,596 bytes.
 */
const MAX_INVITE_BYTES = 2 * inviteBatch * (MAX_ADDRESS_LENGTH * 9 + 9) + 4_096;
/** Every other form here: a hidden field or two. */
const MAX_FORM_BYTES = 1_024;
const lifetimeDays = Companies.INVITATION_LIFETIME_MS / 86_400_000;
const isEmail = Schema.is(
  Schema.String.check(
    Schema.isMaxLength(MAX_ADDRESS_LENGTH),
    Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  )
);
const decodeRole = Schema.decodeUnknownEffect(Schema.Struct({ role: Users.Role }));
const decodeAgentAccess = Schema.decodeUnknownEffect(
  Schema.Struct({ state: Schema.Literals(["on", "off"]) })
);

/** A pasted list: commas, semicolons and whitespace separate addresses; repeats count once. */
const addresses = (text: string) => {
  const seen = new Set<string>();
  return text.split(/[\s,;]+/).filter((entry) => {
    const key = entry.toLowerCase();
    if (entry === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** What became of one address in an invite: emailed, saved without its email, skipped, or not saved. */
interface Delivery {
  readonly email: string;
  readonly outcome: "sent" | "unsent" | "member" | "invited" | "failed";
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/** "a, b and c" in plain words, for a notice, which escapes its own text. */
const listed = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const displayName = (user: Users.User) => user.name.trim() || user.email;
const roleLabel = (role: Users.Role) => (role === "admin" ? "Admin" : "Member");

const time = (date: Date, label = dateLabel(date.toISOString())) =>
  `<time datetime="${date.toISOString()}">${escapeHtml(label)}</time>`;
/** "7 Dec 2026, 14:02 UTC": a date with its time, for what ends within a day. */
const moment = (date: Date) =>
  time(date, `${dateLabel(date.toISOString())}, ${date.toISOString().slice(11, 16)} UTC`);
/** How People names someone a reset link is for. */
const personName = (person: ResetLinks.Person) => person.name.trim() || person.email;

/** A refusal no field owns, where the page's focus starts, or inside a dialog, the dialog's. */
const noticeHtml = (value: Notice | undefined) =>
  value === undefined
    ? ""
    : refusal(notice({ tone: value.tone ?? "danger", title: value.message }));

/** The active admins' names, A–Z, for whoever needs to ask one. */
const adminNames = (users: readonly Users.User[]) =>
  users
    .filter((user) => user.role === "admin" && user.deactivatedAt === null)
    .map(displayName)
    .sort((a, b) => a.localeCompare(b));

const offLabels = { retired: "Retired", deleted: "Deleted", disabled: "Unavailable" } as const;
/** The word for a guest's patch once it's off. */
const offBadge = ({ state }: GuestPatch) => (state === "live" ? "" : badge(offLabels[state]));

/**
 * A patch's title, opening the patch, or its card once it's off, as everywhere patches are listed.
 * A disabled patch opens for no one, so its title is no link.
 */
const patchLink = (viewer: Viewer, patch: GuestPatch) => {
  const title = escapeHtml(patchTitle(patch, viewer.company.name));
  const name = encodeURIComponent(patch.name);
  if (patch.state === "disabled") return title;
  const href =
    patch.state === "live"
      ? `/${encodeURIComponent(viewer.company.handle)}/${name}`
      : `/patches/${name}`;
  return `<a href="${escapeAttribute(href)}">${title}</a>`;
};

/** The query keeping a list narrowed to `show` and `query`, with `extra` after it. */
const filterQuery = (show: Show, query: string, extra: Record<string, string> = {}) => {
  const params = new URLSearchParams();
  if (show !== "all") params.set("show", show);
  if (query) params.set("q", query);
  for (const [name, value] of Object.entries(extra)) params.set(name, value);
  const search = params.toString();
  return search ? `?${search}` : "";
};

/** People narrowed to `show` and `query`; `invite` opens Invite people over it. */
const peopleHref = (show: Show, query: string, invite = false) =>
  `/settings/people${filterQuery(show, query, invite ? { invite: "1" } : {})}`;

/** A pending invite's New link confirmation, over People narrowed to `filter`. */
const newLinkHref = (inviteId: string, filter: Filter) =>
  `/settings/people/invites/${encodeURIComponent(inviteId)}/link${filterQuery(filter.show, filter.query)}`;

/** The hidden fields carrying `filter` through a form, so its answer draws the same list. */
const filterFields = (filter: Filter) =>
  `<input type="hidden" name="show" value="${filter.show}"><input type="hidden" name="q" value="${escapeAttribute(filter.query)}">`;

/** A filter as a GET or the invite form gives it: an unknown `show` is All, `q` trimmed and cut. */
const filterOf = (show: string | null | undefined, query: string | null | undefined): Filter => ({
  show: shows.find((candidate) => candidate === show) ?? "all",
  query: (query ?? "").trim().slice(0, 200)
});

/**
 * `/settings/agent-access`: whether the company's agents can use patches, as one setting row, and
 * who changed it last. An admin's row holds the switch; a member's holds the value, and the
 * header names who can change it.
 */
const renderAgentAccess = Effect.fn("CompanyPage.renderAgentAccess")(function* (
  viewer: Viewer,
  refused?: Notice
): Effect.fn.Return<Page, SqlError, Users.Users | Companies.Companies> {
  // The viewer's own company: it exists for as long as they can open this page.
  const access = yield* (yield* Companies.Companies)
    .agentAccess(viewer.company.id)
    .pipe(Effect.catchTags({ CompanyNotFound: Effect.die }));
  const admin = viewer.role === "admin";
  const admins = admin ? [] : adminNames(yield* (yield* Users.Users).list(viewer.company.id));
  const title = "Agents use patches";
  const latest = access.latest
    ? `<span class="meta">Turned ${access.on ? "on" : "off"} by ${escapeHtml(access.latest.by.name)} on ${time(access.latest.at)}</span>`
    : "";
  // What a member can do while it's on: connect their own app.
  const connect =
    !admin && access.on ? linkButton("Connect your app", "/agents/connect", { size: "sm" }) : "";
  const page = settingsPage({
    title: "Agent access",
    ...(admin ? {} : { meta: [`Only admins can change this. Admins: ${sentenceList(admins)}.`] }),
    cards: [
      noticeHtml(refused),
      card({
        rows: [
          settingRow({
            title,
            description:
              "People’s own agents (Claude, ChatGPT, Codex…) can use the agent tools in patches they can open, as themselves. Turning it off refuses every agent until it’s back on; nobody’s connection ends.",
            control: admin
              ? switchForm({
                  action: "/settings/agent-access",
                  label: title,
                  checked: access.on,
                  fields: `<input type="hidden" name="state" value="${access.on ? "off" : "on"}">`
                })
              : `<strong>${access.on ? "On" : "Off"}</strong>`
          })
        ],
        ...(latest || connect ? { foot: `${latest}${connect}` } : {})
      })
    ]
  });
  return { title: "Agent access", ...page, ...(refused ? { status: refused.status } : {}) };
});

/** The role choice an invite form carries, Member unless the draft chose otherwise. */
const roleChoice = (draft: Draft | undefined, hint?: string) =>
  choiceGroup({
    id: "invite-role",
    legend: "Role",
    ...(hint === undefined ? {} : { hint }),
    choices: (aria) =>
      Users.Role.literals
        .map((role) =>
          radio({
            name: "role",
            value: role,
            label: roleLabel(role),
            checked: (draft?.role ?? "member") === role,
            aria
          })
        )
        .join("")
  });

/**
 * Invite people, over People narrowed by `filter`, which the form carries so a refusal draws the
 * same list behind it: the emails, the role, and Send invites. A refusal draws it again with what
 * was typed, its problem under the field, which takes the focus, or its outcome above the
 * buttons, which does.
 */
const inviteDialog = (draft: Draft | undefined, filter: Filter) =>
  dialog({
    id: "invite",
    title: "Invite people",
    size: "lg",
    closeHref: peopleHref(filter.show, filter.query),
    form: { action: "/settings/people/invites", fields: filterFields(filter) },
    body: `${field({
      id: "invite-email",
      label: "Emails",
      hint: `Separate them with commas or new lines. Up to ${inviteBatch} at once.`,
      ...(draft?.problem === undefined ? {} : { error: draft.problem }),
      control: (aria) =>
        textarea(aria, {
          name: "email",
          rows: 3,
          autocomplete: "off",
          autofocus: draft?.outcome === undefined,
          ...(draft === undefined ? {} : { value: draft.text })
        })
    })}${roleChoice(draft, "Admins also invite people and change settings.")}${noticeHtml(draft?.outcome)}`,
    foot: `<span class="meta dialog-foot-start">Invites expire after ${lifetimeDays} days</span>${linkButton("Cancel", peopleHref(filter.show, filter.query), { kind: "quiet" })}${button("Send invites", { kind: "primary" })}`
  });

/**
 * Create invite link, where invitations are links (`InviteLinks`): one email and the role, over
 * People narrowed by `filter`. A refusal draws it again with what was typed, its problem under the
 * field, which takes the focus, or its outcome above the buttons, which does. A refusal stands at
 * the dialog's own address, so a reload opens it afresh.
 */
const linkDialog = (draft: Draft | undefined, filter: Filter) =>
  dialog({
    id: "invite",
    title: "Create invite link",
    closeHref: peopleHref(filter.show, filter.query),
    address: peopleHref(filter.show, filter.query, true),
    form: { action: "/settings/people/invites", fields: filterFields(filter) },
    body: `${field({
      id: "invite-email",
      label: "Email",
      ...(draft?.problem === undefined ? {} : { error: draft.problem }),
      control: (aria) =>
        input(aria, {
          name: "email",
          type: "email",
          required: true,
          autocomplete: "off",
          exact: true,
          autofocus: draft?.outcome === undefined,
          ...(draft === undefined ? {} : { value: draft.text })
        })
    })}${roleChoice(draft)}${noticeHtml(draft?.outcome)}`,
    foot: `${linkButton("Cancel", peopleHref(filter.show, filter.query), { kind: "quiet" })}${button("Create invite link", { kind: "primary", pendingLabel: "Creating…" })}`
  });

/**
 * The link an invite form just made, shown this once: selectable whole, with a Copy button where
 * the browser lets the page copy, and who it lets in, for how long. It stands at the list under
 * it, so a reload shows People with the invite and never the link again.
 */
const madeDialog = ({ invite, link }: InviteLinks.Made, filter: Filter) => {
  const close = peopleHref(filter.show, filter.query);
  return dialog({
    id: "invite-link",
    title: `Invite link for ${invite.email}`,
    closeHref: close,
    address: close,
    body: `${copyLine(Redacted.value(link), "Invite link", "the invite link")}${facts([
      ["Joins as", escapeHtml(roleLabel(invite.role))],
      ["Works", `Once, until ${time(invite.expiresAt)}`]
    ])}<script defer src="${copyScriptPath}"></script>`,
    foot: linkButton("Done", close, { kind: "primary", autofocus: true })
  });
};

/**
 * New link for a pending invite, confirmed over People narrowed by `filter`: it says the earlier
 * link stops working. The form carries the expiry it showed, so a repeat of it makes no other.
 */
const newLinkDialog = (invite: Companies.Invite, filter: Filter) => {
  const close = peopleHref(filter.show, filter.query);
  return dialog({
    id: "new-link",
    title: `New link for ${invite.email}?`,
    closeHref: close,
    form: {
      action: `/settings/people/invites/${encodeURIComponent(invite.id)}/link`,
      fields: `${filterFields(filter)}<input type="hidden" name="expires" value="${invite.expiresAt.getTime()}">`
    },
    body: '<p class="prose">The earlier link stops working.</p>',
    foot: `${linkButton("Cancel", close, { kind: "quiet", autofocus: true })}${button("Make new link", { kind: "primary", pendingLabel: "Making…" })}`
  });
};

/**
 * The reset link Make reset link just made, shown this once: selectable whole, with a Copy button
 * where the browser lets the page copy, and how long it works. It says when it ended an earlier one.
 * It stands at the list under it, so a reload shows People and never the link again.
 */
const resetDialog = ({ person, expiresAt, link, replaced }: ResetLinks.Made, filter: Filter) => {
  const close = peopleHref(filter.show, filter.query);
  return dialog({
    id: "reset-link",
    title: `Reset link for ${personName(person)}`,
    closeHref: close,
    address: close,
    body: `${copyLine(Redacted.value(link), "Reset link", "the reset link")}${facts([
      ["Works", `Once, until ${moment(expiresAt)}`]
    ])}${replaced ? '<p class="prose">The earlier reset link no longer works.</p>' : ""}<script defer src="${copyScriptPath}"></script>`,
    foot: linkButton("Done", close, { kind: "primary", autofocus: true })
  });
};

/** Removing a guest from every patch here, confirmed over Guests, naming each patch they lose. */
const guestRemoval = (viewer: Viewer, guest: Guest) => {
  const close = peopleHref("guests", "");
  return dialog({
    id: "remove-guest",
    title: `Remove ${guest.name} from all ${viewer.company.name} patches?`,
    closeHref: close,
    form: { action: `/settings/people/guests/${encodeURIComponent(guest.userId)}/remove` },
    body: `<p class="prose">${escapeHtml(guest.name)}’s guest access to these ends. Public ones stay open to anyone with the link. Their ${escapeHtml(guest.companyName)} account stays as it is.</p>${rows(
      guest.patches.map((patch) =>
        row({
          lead: patchMark(patch, patch.tier),
          name: patchTitle(patch, viewer.company.name),
          end: offBadge(patch)
        })
      ),
      true
    )}`,
    foot: `${linkButton("Cancel", close, { kind: "quiet", autofocus: true })}${button(`Remove from ${plural(guest.patches.length, "patch", "patches")}`, { kind: "danger-solid" })}`
  });
};

/**
 * `/settings/people`, People: everyone in the company, its open invitations and its guests,
 * narrowed by a segmented filter and a search. Admins invite from the header and manage each row
 * from its menu; members read the same list. Where the instance holds one company
 * (`Companies.holdsManyCompanies`), the header names it and there are no guests, nor their filter.
 * Where invitations are links (`InviteLinks`), nothing says an email was or will be sent: the
 * header makes a link, a pending invite's menu makes a new one, and no invite is ever unsent.
 * Where people get reset links (`ResetLinks`), an admin's menu for each active person but
 * themselves makes one, and each person's row says while one is out, with a menu item revoking it.
 */
const render = Effect.fn("CompanyPage.render")(function* (
  viewer: Viewer,
  view: View = {}
): Effect.fn.Return<Page, SqlError, Users.Users | Companies.Companies> {
  const companies = yield* Companies.Companies;
  const users = yield* (yield* Users.Users).list(viewer.company.id);
  const invites = yield* companies.listInvites(viewer.company.id);
  const many = companies.holdsManyCompanies;
  const companyGuests = many ? yield* Guests : undefined;
  const guests =
    companyGuests === undefined ? [] : yield* companyGuests.list(viewer.company.id, viewer.user.id);
  const ownedPatches = yield* OwnedPatches;
  const owned =
    ownedPatches === undefined
      ? undefined
      : yield* ownedPatches({ companyId: viewer.company.id, userId: viewer.user.id });
  const now = yield* Clock.currentTimeMillis;
  const links = Option.isSome(yield* Effect.serviceOption(InviteLinks.InviteLinks));
  const admin = viewer.role === "admin";
  const resetLinks = yield* Effect.serviceOption(ResetLinks.ResetLinks);
  // When each person's stored reset link stops working, read only for an admin's list.
  const resets =
    Option.isSome(resetLinks) && admin
      ? yield* resetLinks.value.list(viewer.company.id)
      : undefined;
  const filtered = view.filter ?? { show: "all", query: "" };
  const { query } = filtered;
  const show: Show = !many && filtered.show === "guests" ? "all" : filtered.show;

  const byName = (a: Users.User, b: Users.User) =>
    a.name.localeCompare(b.name) || a.email.localeCompare(b.email);
  const active = users.filter((user) => user.deactivatedAt === null).sort(byName);
  const deactivated = users.filter((user) => user.deactivatedAt !== null).sort(byName);
  const admins = active.filter((user) => user.role === "admin");
  const names = new Map(users.map((user) => [user.id, displayName(user)]));
  // A link is made with its invite, so a link's invite is never unsent.
  const inviteState = (invite: Companies.Invite) =>
    invite.expiresAt.getTime() <= now
      ? "expired"
      : links || invite.clerkInvitationId !== null
        ? "waiting"
        : "unsent";
  // Invitations that need an admin come first: their email never went out, or they ran out.
  const openInvites = [...invites].sort(
    (a, b) => Number(inviteState(a) === "waiting") - Number(inviteState(b) === "waiting")
  );
  type Entry =
    | { readonly kind: "invite"; readonly invite: Companies.Invite }
    | { readonly kind: "user"; readonly user: Users.User }
    | { readonly kind: "guest"; readonly guest: Guest };
  const people = (list: readonly Users.User[]) =>
    list.map((user): Entry => ({ kind: "user", user }));
  const invited = openInvites.map((invite): Entry => ({ kind: "invite", invite }));
  const lists: Record<Show, readonly Entry[]> = {
    all: [
      ...people(active),
      ...invited,
      ...people(deactivated),
      ...guests.map((guest): Entry => ({ kind: "guest", guest }))
    ],
    admins: people(admins),
    invited,
    guests: guests.map((guest): Entry => ({ kind: "guest", guest })),
    deactivated: people(deactivated)
  };
  const needle = query.toLowerCase();
  const inviteLabel = links ? "Create invite link…" : "Invite people…";
  const searched = (entry: Entry) => {
    switch (entry.kind) {
      case "invite":
        return entry.invite.email;
      case "user":
        return `${entry.user.name}\n${entry.user.email}`;
      case "guest":
        return `${entry.guest.name}\n${entry.guest.email}\n${entry.guest.companyName}`;
    }
  };
  const found = (tab: Show) =>
    lists[tab].filter((entry) => searched(entry).toLowerCase().includes(needle));
  const entries = found(show);

  /**
   * A person's circle, their name and one line under it, which hold all a phone shows of the row:
   * there `role`, whose column is gone, follows on its own line. `after` follows the name, such
   * as an invite's state; it and `line` are trusted HTML.
   */
  const personCell = (spec: {
    readonly mark: string;
    readonly name: string;
    readonly line: string;
    readonly after?: string;
    readonly role?: string;
  }) =>
    `<div class="cell-name">${spec.mark}<div class="row-main"><span class="row-name">${escapeHtml(spec.name)}${spec.after === undefined ? "" : ` ${spec.after}`}</span>${spec.line === "" ? "" : `<span class="row-desc">${spec.line}</span>`}${spec.role === undefined ? "" : `<span class="row-desc show-sm">${escapeHtml(spec.role)}</span>`}</div></div>`;
  const none = '<span class="muted">—</span>';

  const userRow = (user: Users.User) => {
    const path = `/settings/people/users/${encodeURIComponent(user.id)}`;
    const label = displayName(user);
    const self = user.id === viewer.user.id;
    const off = user.deactivatedAt !== null;
    const theirs: MenuItem = self
      ? { kind: "link", label: "See your patches", href: "/patches?show=yours" }
      : {
          kind: "link",
          label: "See their patches",
          href: `/patches?owner=${encodeURIComponent(user.id)}`
        };
    const next = user.role === "admin" ? "member" : "admin";
    // The last active admin stays one: their menu offers no way to demote them.
    const role: MenuItem[] =
      user.role === "admin" && admins.length === 1
        ? []
        : [
            {
              kind: "post",
              label: next === "admin" ? "Make admin" : "Make member",
              action: `${path}/role`,
              fields: `<input type="hidden" name="role" value="${next}">`
            }
          ];
    // Make's form carries the stored link's expiry, ended or not, so a link made since is never
    // replaced by it, and Revoke's the working link's, so it ends only that one. An admin
    // changes their own password instead, so their row only revokes.
    const stored = resets?.get(user.id);
    const resetOut = stored !== undefined && stored.getTime() > now && !off ? stored : undefined;
    const reset: MenuItem[] =
      resets === undefined
        ? []
        : [
            ...(self
              ? []
              : ([
                  {
                    kind: "post",
                    label: "Make reset link…",
                    action: `${path}/reset-links`,
                    pendingLabel: "Making…",
                    fields: `${filterFields({ show, query })}<input type="hidden" name="shown" value="${stored?.getTime() ?? ""}">`
                  }
                ] satisfies MenuItem[])),
            ...(resetOut === undefined
              ? []
              : ([
                  {
                    kind: "post",
                    label: "Revoke reset link",
                    action: `${path}/reset-links/revoke`,
                    fields: `${filterFields({ show, query })}<input type="hidden" name="shown" value="${resetOut.getTime()}">`,
                    danger: true
                  }
                ] satisfies MenuItem[]))
          ];
    const items: MenuItem[] = off
      ? [
          theirs,
          { kind: "rule" },
          { kind: "link", label: "Reactivate…", href: `${path}/reactivate` }
        ]
      : [
          ...role,
          theirs,
          ...(reset.length === 0 ? [] : ([{ kind: "rule" }, ...reset] satisfies MenuItem[])),
          ...(self
            ? []
            : ([
                { kind: "rule" },
                { kind: "link", label: "Deactivate…", href: `${path}/deactivate`, danger: true }
              ] satisfies MenuItem[]))
        ];
    return [
      personCell({
        mark: avatar(user.id, label, off ? "off" : undefined),
        name: label,
        line: [
          ...(user.name.trim() ? [escapeHtml(user.email)] : []),
          ...(resetOut === undefined ? [] : [`Reset link out until ${moment(resetOut)}`]),
          ...(user.deactivatedAt === null ? [] : [`Deactivated ${time(user.deactivatedAt)}`])
        ].join(" · "),
        role: roleLabel(user.role),
        ...(self ? { after: '<span class="you">(you)</span>' } : {})
      }),
      roleLabel(user.role),
      ...(owned ? [String(owned.get(user.id) ?? 0)] : []),
      `<span class="muted">${time(user.createdAt)}</span>`,
      ...(admin ? [menu({ id: idFor("person", user.id), label, items })] : [])
    ];
  };

  const inviteRow = (invite: Companies.Invite) => {
    const path = `/settings/people/invites/${encodeURIComponent(invite.id)}`;
    const state = inviteState(invite);
    const by = names.get(invite.invitedBy);
    const line = `Invited${by === undefined ? "" : ` by ${escapeHtml(by)}`} ${time(invite.createdAt, ago(invite.createdAt.toISOString(), now))}${state === "waiting" ? ` · expires ${time(invite.expiresAt)}` : ""}`;
    const status =
      state === "expired"
        ? badge("Expired", "warning")
        : state === "unsent"
          ? badge("Email didn’t send", "danger")
          : badge("Invited");
    // Resend hands back the expiry it showed, so a second press of the same form sends nothing.
    const shown = `<input type="hidden" name="expires" value="${invite.expiresAt.getTime()}">`;
    const deliver: MenuItem = links
      ? { kind: "link", label: "New link…", href: newLinkHref(invite.id, { show, query }) }
      : { kind: "post", label: "Resend", action: `${path}/resend`, fields: shown };
    return [
      personCell({
        mark: avatar(invite.id, invite.email, "waiting"),
        name: invite.email,
        line,
        after: status,
        role: roleLabel(invite.role)
      }),
      roleLabel(invite.role),
      ...(owned ? [none] : []),
      none,
      ...(admin
        ? [
            menu({
              id: idFor("invite", invite.id),
              label: invite.email,
              items: [
                deliver,
                { kind: "rule" },
                { kind: "post", label: "Revoke", action: `${path}/revoke`, danger: true }
              ]
            })
          ]
        : [])
    ];
  };

  const guestRow = (guest: Guest) => [
    personCell({
      mark: avatar(guest.userId, guest.name),
      name: guest.name,
      line: `${escapeHtml(guest.email)} · ${escapeHtml(guest.companyName)}`,
      ...(show === "guests" ? {} : { role: "Guest" })
    }),
    ...(show === "guests"
      ? [
          guest.patches
            .map(
              (patch) =>
                `<div class="cell-name">${patchMark(patch, patch.tier)}<div class="row-main"><span>${patchLink(viewer, patch)} ${offBadge(patch)}</span><span class="row-desc">Shared by ${escapeHtml(patch.sharedBy)} · ${time(patch.sharedAt)}</span></div></div>`
            )
            .join("")
        ]
      : ["Guest", ...(owned ? [`${guest.patches.length} patches`] : []), none]),
    ...(admin
      ? [
          menu({
            id: idFor("guest", guest.userId),
            label: guest.name,
            items: [
              {
                kind: "link",
                label: "Remove from all patches…",
                href: `/settings/people/guests/${encodeURIComponent(guest.userId)}/remove`,
                danger: true
              }
            ]
          })
        ]
      : [])
  ];

  const actions: Column[] = admin ? [{ label: "Actions", hidden: true, align: "end" }] : [];
  const content =
    show === "guests"
      ? table({
          label: "Guests",
          columns: [{ label: "Guest" }, { label: "Can open" }, ...actions],
          rows: entries.flatMap((entry) => (entry.kind === "guest" ? [guestRow(entry.guest)] : []))
        })
      : table({
          label: "People",
          columns: [
            { label: "Person" },
            { label: "Role", hideOnPhone: true },
            ...(owned ? [{ label: "Patches", align: "end", hideOnPhone: true } as const] : []),
            { label: "Joined", hideOnPhone: true },
            ...actions
          ],
          rows: entries.flatMap((entry) =>
            entry.kind === "user"
              ? [userRow(entry.user)]
              : entry.kind === "invite"
                ? [inviteRow(entry.invite)]
                : [guestRow(entry.guest)]
          )
        });
  const empty = emptyState(
    query
      ? {
          title: `No one matches “${query}”`,
          action: linkButton("Clear filter", peopleHref(show, ""), { size: "sm" })
        }
      : show === "invited"
        ? {
            title: "No open invitations",
            ...(admin
              ? {
                  action: linkButton(inviteLabel, peopleHref(show, "", true), { size: "sm" })
                }
              : {})
          }
        : show === "guests"
          ? { title: "No guests" }
          : { title: "No one is deactivated" }
  );

  // Deactivated appears once someone is; Guests only where there are other companies.
  const filter = segmented({
    label: "Show",
    current: showLabels[show],
    items: shows
      .filter((tab) => tab !== "guests" || many)
      .filter((tab) => tab !== "deactivated" || deactivated.length > 0 || tab === show)
      .map((tab) => ({
        label: showLabels[tab],
        href: peopleHref(tab, query),
        count: found(tab).length
      }))
  });
  const search = searchField({
    action: "/settings/people",
    id: "people-filter",
    query,
    placeholder: "Filter people",
    label: "Filter people",
    keep: show === "all" ? {} : { show },
    className: "grow"
  });

  const draft = view.draft;
  const overlay =
    view.removing !== undefined
      ? guestRemoval(viewer, view.removing)
      : view.made !== undefined
        ? madeDialog(view.made, { show, query })
        : view.reset !== undefined
          ? resetDialog(view.reset, { show, query })
          : view.renewing !== undefined
            ? newLinkDialog(view.renewing, { show, query })
            : admin && (view.inviting === true || draft !== undefined)
              ? (links ? linkDialog : inviteDialog)(draft, { show, query })
              : undefined;
  const status =
    view.notice?.status ?? draft?.outcome?.status ?? (draft?.problem ? 422 : undefined);
  return {
    title: "People",
    ...indexPage({
      title: "People",
      meta: [
        ...(many ? [] : [escapeHtml(viewer.company.name)]),
        plural(active.length, "person", "people"),
        plural(admins.length, "admin", "admins"),
        ...(admin
          ? []
          : [`Only admins can invite or change roles. Admins: ${sentenceList(adminNames(users))}.`])
      ],
      ...(admin
        ? {
            actions: linkButton(inviteLabel, peopleHref(show, query, true), {
              kind: "primary",
              icon: "plus"
            })
          }
        : {}),
      toolbar: `${filter}${search}`,
      content: `${noticeHtml(view.notice)}${entries.length ? content : `<div class="box">${empty}</div>`}`
    }),
    ...(overlay === undefined ? {} : { overlay }),
    ...(status === undefined ? {} : { status })
  };
});

/** Re-renders People with a refusal above its list. */
const refuse = (viewer: Viewer, message: string, status: number) =>
  render(viewer, { notice: { message, status } });

/** People again after a change, with the receipt naming it. */
const done = (receipt: string, redirect = "/settings/people"): Page => ({
  title: "People",
  body: "",
  redirect,
  receipt
});

/**
 * Create invite link's answer, where invitations are links: the link, shown once in a dialog over
 * the list the form came from, or the form again with why not under its field. A reload of
 * either loads its dialog's address; a repeat of the form, such as a reload without script,
 * finds the address invited and makes nothing, so the link it showed keeps working.
 */
const createLink = Effect.fn("CompanyPage.createLink")(function* (
  viewer: Viewer,
  links: InviteLinks.InviteLinks["Service"],
  form: { readonly text: string; readonly role: Users.Role; readonly filter: Filter }
) {
  const { text, role, filter } = form;
  const email = text.trim().toLowerCase();
  const analytics = yield* Analytics.Analytics;
  const outcome = yield* links
    .create({ email, role, companyId: viewer.company.id, invitedBy: viewer.user.id })
    .pipe(
      Effect.tap(({ invite }) =>
        analytics.track({
          name: "invite.sent",
          principalId: viewer.user.id,
          companyId: viewer.company.id,
          properties: { inviteId: invite.id, role: invite.role, emailed: false }
        })
      ),
      Effect.map((made) => ({ made })),
      Effect.catchTags({
        InvalidEmail: (refused) => Effect.succeed({ problem: refused.message }),
        AlreadyInCompany: () =>
          Effect.succeed({ problem: `${email} is already in ${viewer.company.name}.` }),
        AlreadyInvited: () =>
          Effect.succeed({
            problem: `${email} already has an invite. Make a new link from the list instead.`
          })
      })
    );
  return yield* "made" in outcome
    ? render(viewer, { filter, made: outcome.made })
    : render(viewer, { filter, draft: { text, role, problem: outcome.problem } });
});

/**
 * New link's answer: the new link, shown once in a dialog over the list the confirmation came
 * from, where a reload loads that list. A repeat of the confirmation, such as a reload without
 * script, finds the expiry it showed moved, makes nothing and says a new link was made, so that
 * one keeps working.
 * A form without the expiry it showed makes nothing either: there is nothing to compare.
 */
const renewLink = Effect.fn("CompanyPage.renewLink")(function* (
  viewer: Viewer,
  links: InviteLinks.InviteLinks["Service"],
  inviteId: string
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
  const sent = (name: string) => Option.getOrUndefined(UrlParams.getFirst(form, name));
  const filter = filterOf(sent("show"), sent("q"));
  const expires = sent("expires") ?? "";
  const shownExpiry = /^\d{1,15}$/.test(expires) ? Number(expires) : undefined;
  if (shownExpiry === undefined)
    return yield* render(viewer, {
      filter,
      notice: { message: "Choose New link from the list again.", status: 400 }
    });
  const analytics = yield* Analytics.Analytics;
  const renewed = yield* links.renew({ companyId: viewer.company.id, inviteId, shownExpiry }).pipe(
    Effect.tap((renewed) =>
      renewed.repeated
        ? Effect.void
        : analytics.track({
            name: "invite.resent",
            principalId: viewer.user.id,
            companyId: viewer.company.id,
            properties: { inviteId: renewed.invite.id, emailed: false }
          })
    )
  );
  if (renewed.repeated)
    return done(
      `A new link was already made for ${renewed.invite.email}`,
      peopleHref(filter.show, filter.query)
    );
  return yield* render(viewer, { filter, made: renewed });
});

/**
 * Make reset link's and Revoke reset link's answers. Make shows the new link once, in a dialog over
 * the list its menu came from, where a reload loads that list; a repeat of its form, such as a
 * reload without script, finds a link made since, makes nothing and says one was made, so that
 * one keeps working. Revoke
 * goes back to the list with a receipt, and a link made since its row was drawn keeps working
 * too. A form without the link its row showed changes nothing: there is nothing to compare.
 */
const resetLink = Effect.fn("CompanyPage.resetLink")(function* (
  viewer: Viewer,
  resets: ResetLinks.ResetLinks["Service"],
  action: { readonly kind: "reset-link" | "revoke-reset-link"; readonly id: string }
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
  const sent = (name: string) => Option.getOrUndefined(UrlParams.getFirst(form, name));
  const filter = filterOf(sent("show"), sent("q"));
  const back = peopleHref(filter.show, filter.query);
  const person = { companyId: viewer.company.id, actorId: viewer.user.id, userId: action.id };
  const shown = sent("shown");
  const madeSince = (named: ResetLinks.Person) =>
    `A new reset link was already made for ${personName(named)}`;
  if (action.kind === "revoke-reset-link") {
    if (shown === undefined || !/^\d{1,15}$/.test(shown))
      return yield* render(viewer, {
        filter,
        notice: { message: "Choose Revoke reset link from the list again.", status: 400 }
      });
    const revoked = yield* resets.revoke({ ...person, shown: Number(shown) });
    const named = personName(revoked.person);
    return done(
      revoked.outcome === "revoked"
        ? `Revoked the reset link for ${named}`
        : revoked.outcome === "newer"
          ? madeSince(revoked.person)
          : `${named} has no reset link out`,
      back
    );
  }
  if (shown === undefined || !/^(\d{1,15})?$/.test(shown))
    return yield* render(viewer, {
      filter,
      notice: { message: "Choose Make reset link from the list again.", status: 400 }
    });
  const created = yield* resets.create({ ...person, shown: shown === "" ? null : Number(shown) });
  if (created.repeated) return done(madeSince(created.person), back);
  return yield* render(viewer, { filter, reset: created });
});

/** Turns agent access on or off; a refusal re-renders Agent access, which the form sat on. */
const setAgentAccess = Effect.fn("CompanyPage.setAgentAccess")(function* (viewer: Viewer) {
  const refused = (message: string, status: number) =>
    renderAgentAccess(viewer, { message, status });
  if (viewer.role !== "admin")
    return yield* refused("Only an admin can turn agent access on or off.", 403);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const form = yield* decodeAgentAccess(
    Object.fromEntries(yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES)))
  ).pipe(Effect.catchTags({ SchemaError: () => Effect.succeed(null) }));
  if (form === null) return yield* refused("Choose on or off.", 422);
  const analytics = yield* Analytics.Analytics;
  const change = (yield* Companies.Companies).setAgentAccess({
    companyId: viewer.company.id,
    on: form.state === "on",
    by: viewer.user.id
  });
  // A stale form asking for the state it already has changes and reports nothing. The
  // viewer's own company exists for as long as they can submit this form.
  const { access } = yield* withReportedCommit(change, ({ changed, access }) =>
    changed
      ? analytics.track({
          name: "agent_access.changed",
          principalId: viewer.user.id,
          companyId: viewer.company.id,
          properties: { on: access.on }
        })
      : Effect.void
  ).pipe(Effect.catchTags({ CompanyNotFound: Effect.die }));
  return {
    title: "Agent access",
    body: "",
    redirect: "/settings/agent-access",
    receipt: `Agent access is ${access.on ? "on" : "off"}`
  } satisfies Page;
});

/** Auth supplies the viewer; Companies owns the forms and their company-scoped actions. */
export const handle = Effect.fn("CompanyPage.handle")(function* (viewer: Viewer, action: Action) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (action.kind === "view") {
    // Only the query matters here; the base never reaches a link.
    const params = new URL(request.url, "http://company.invalid").searchParams;
    return yield* render(viewer, {
      filter: filterOf(params.get("show"), params.get("q")),
      inviting: params.get("invite") === "1"
    });
  }
  if (action.kind === "view-agent-access") return yield* renderAgentAccess(viewer);
  if (action.kind === "agent-access") return yield* setAgentAccess(viewer);
  if (viewer.role !== "admin")
    return yield* refuse(viewer, "Only an admin can manage this company.", 403);
  // Narrowed here, so the effect below keeps the forms that remain.
  const act = action;
  return yield* Effect.gen(function* () {
    const users = yield* Users.Users;
    const analytics = yield* Analytics.Analytics;
    // A refused action fails before its event. Invitations deliver uninterruptibly,
    // so each reports in the same region; role changes report with their commit.
    const admin = { principalId: viewer.user.id, companyId: viewer.company.id };
    if (act.kind === "invite") {
      const fields = Object.fromEntries(
        new URLSearchParams(yield* request.text.pipe(capBody(MAX_INVITE_BYTES)))
      );
      const text = fields.email ?? "";
      // The list the dialog was opened over, drawn behind it again and landed on after.
      const filter = filterOf(fields.show, fields.q);
      const role = yield* decodeRole(fields).pipe(
        Effect.map(({ role }) => role),
        Effect.catchTags({ SchemaError: () => Effect.succeed(null) })
      );
      if (role === null)
        return yield* render(viewer, {
          filter,
          draft: {
            text,
            role: "member",
            outcome: { message: "Choose Member or Admin.", status: 422 }
          }
        });
      // Where invitations are links, the form makes one link for one address.
      const links = yield* Effect.serviceOption(InviteLinks.InviteLinks);
      if (Option.isSome(links))
        return yield* createLink(viewer, links.value, { text, role, filter });
      const list = addresses(text);
      const invalid = list.filter((entry) => !isEmail(entry));
      const problem =
        list.length === 0
          ? "Enter at least one email address."
          : invalid.length > 0
            ? `${invalid.join(", ")} ${invalid.length === 1 ? "is not an email address" : "are not email addresses"}. Fix ${invalid.length === 1 ? "it" : "them"} and send again.`
            : list.length > inviteBatch
              ? `That is ${list.length} addresses. Send up to ${inviteBatch} at a time.`
              : undefined;
      if (problem) return yield* render(viewer, { filter, draft: { text, role, problem } });
      // Each address is its own invitation: a refusal or a failed save stops that address only.
      // A repeat of the same list sends nothing twice: a live invitation refuses its address.
      const outcomes = yield* Effect.forEach(list, (email) =>
        Invitations.create({
          email,
          role,
          companyId: viewer.company.id,
          invitedBy: viewer.user.id
        }).pipe(
          Effect.tap(({ invite, mailFailed }) =>
            analytics.track({
              name: "invite.sent",
              ...admin,
              properties: { inviteId: invite.id, role: invite.role, emailed: !mailFailed }
            })
          ),
          Effect.uninterruptible,
          Effect.map(({ invite, mailFailed }): Delivery => ({
            email: invite.email,
            outcome: mailFailed ? "unsent" : "sent"
          })),
          Effect.catchTags({
            AlreadyInCompany: () => Effect.succeed<Delivery>({ email, outcome: "member" }),
            AlreadyInvited: () => Effect.succeed<Delivery>({ email, outcome: "invited" }),
            SqlError: () => Effect.succeed<Delivery>({ email, outcome: "failed" })
          })
        )
      );
      const emails = (kind: Delivery["outcome"]) =>
        outcomes.filter((entry) => entry.outcome === kind).map((entry) => entry.email);
      const sent = emails("sent");
      const unsent = emails("unsent");
      const members = emails("member");
      const invited = emails("invited");
      const failed = emails("failed");
      if (sent.length === outcomes.length)
        return done(
          sent.length === 1 ? `Invited ${sent[0]}` : `Invited ${sent.length} people`,
          peopleHref(filter.show, filter.query)
        );
      // Anything short of every address sent is explained per address, not receipted.
      const lines = [
        sent.length ? `Invited ${listed(sent)}.` : "",
        unsent.length
          ? `Saved the invite for ${listed(unsent)}, but the email did not go out. Resend it from the list.`
          : "",
        members.length
          ? `${listed(members)} ${members.length === 1 ? "is" : "are"} already in a company.`
          : "",
        invited.length
          ? `${listed(invited)} already ${invited.length === 1 ? "has an invite" : "have invites"}. Resend from the list instead.`
          : "",
        failed.length
          ? `Could not save the invite for ${listed(failed)}. ${failed.length === 1 ? "It is" : "They are"} still in the box; send again.`
          : ""
      ];
      // The dialog stays open with the chosen role; only addresses that can be sent again stay in it.
      return yield* render(viewer, {
        filter,
        draft: {
          text: failed.join("\n"),
          role,
          outcome: {
            message: lines.filter(Boolean).join(" "),
            status: failed.length ? 503 : unsent.length ? 502 : 409,
            // Some sent and the rest only skipped is a warning; anything lost or none sent, danger.
            tone: sent.length > 0 && !failed.length && !unsent.length ? "warning" : "danger"
          }
        }
      });
    }
    if (act.kind === "revoke") {
      const result = yield* Invitations.revoke({
        companyId: viewer.company.id,
        inviteId: act.id
      }).pipe(
        Effect.tap(({ invite }) =>
          analytics.track({ name: "invite.revoked", ...admin, properties: { inviteId: invite.id } })
        ),
        Effect.uninterruptible
      );
      // Here mail failure means Clerk kept the emailed link; Patchy revoked the invitation.
      if (result.mailFailed)
        return yield* refuse(
          viewer,
          "Invitation revoked in Patchy, but Clerk could not revoke the emailed link. It can no longer be used to join this company.",
          502
        );
      return done(`Revoked the invite to ${result.invite.email}`);
    }
    if (act.kind === "resend") {
      const form = yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES));
      const shown = Number.parseInt(
        Option.getOrElse(UrlParams.getFirst(form, "expires"), () => ""),
        10
      );
      const result = yield* Invitations.resend({
        companyId: viewer.company.id,
        inviteId: act.id,
        ...(Number.isSafeInteger(shown) ? { shownExpiry: shown } : {})
      }).pipe(
        Effect.tap(({ invite, mailFailed, repeated }) =>
          repeated
            ? Effect.void
            : analytics.track({
                name: "invite.resent",
                ...admin,
                properties: { inviteId: invite.id, emailed: !mailFailed }
              })
        ),
        Effect.uninterruptible
      );
      if (result.repeated) return done(`A new invite already went to ${result.invite.email}`);
      if (result.mailFailed)
        return yield* refuse(
          viewer,
          "Invitation saved, but the email did not go out. Resend it to try again.",
          502
        );
      return done(`Sent a new invite to ${result.invite.email}`);
    }
    if (act.kind === "view-new-link" || act.kind === "new-link") {
      // Only where invitations are links, which are the only invitations with one.
      const links = yield* Effect.serviceOption(InviteLinks.InviteLinks);
      if (Option.isNone(links)) return yield* new Companies.InviteUnavailable({ inviteId: act.id });
      if (act.kind === "new-link") return yield* renewLink(viewer, links.value, act.id);
      const params = new URL(request.url, "http://company.invalid").searchParams;
      const filter = filterOf(params.get("show"), params.get("q"));
      const invite = (yield* (yield* Companies.Companies).listInvites(viewer.company.id)).find(
        ({ id }) => id === act.id
      );
      if (invite === undefined) return yield* new Companies.InviteUnavailable({ inviteId: act.id });
      return yield* render(viewer, { filter, renewing: invite });
    }
    if (act.kind === "reset-link" || act.kind === "revoke-reset-link") {
      // Only where people get reset links, whose routes exist only there.
      const resets = yield* Effect.serviceOption(ResetLinks.ResetLinks);
      if (Option.isNone(resets))
        return yield* new Users.UserNotFound({ companyId: viewer.company.id, userId: act.id });
      return yield* resetLink(viewer, resets.value, { kind: act.kind, id: act.id });
    }
    if (act.kind === "view-guest-removal" || act.kind === "remove-guest") {
      const guests = yield* Guests;
      const guest =
        guests === undefined
          ? undefined
          : (yield* guests.list(viewer.company.id, viewer.user.id)).find(
              ({ userId }) => userId === act.id
            );
      if (guests === undefined || guest === undefined)
        return yield* render(viewer, {
          filter: { show: "guests", query: "" },
          notice: { message: "No patch here is shared with them now.", status: 404 }
        });
      if (act.kind === "view-guest-removal")
        return yield* render(viewer, { filter: { show: "guests", query: "" }, removing: guest });
      // Ends whatever they hold now, so a patch shared since the confirmation goes too.
      yield* guests.removeAll({
        companyId: viewer.company.id,
        userId: guest.userId,
        actorId: viewer.user.id
      });
      return done(`Removed ${guest.name} from all patches`, peopleHref("guests", ""));
    }
    const { role } = yield* decodeRole(
      Object.fromEntries(yield* request.urlParamsBody.pipe(capBody(MAX_FORM_BYTES)))
    );
    const change = users.setRole({ companyId: viewer.company.id, userId: act.id, role });
    const { user } = yield* withReportedCommit(change, ({ changed }) =>
      changed
        ? analytics.track({
            name: "user.role_changed",
            ...admin,
            properties: { userId: act.id, role }
          })
        : Effect.void
    );
    return done(`${displayName(user)} is now ${user.role === "admin" ? "an admin" : "a member"}`);
  }).pipe(
    Effect.catchTags({
      SchemaError: () => refuse(viewer, "Choose Member or Admin.", 422),
      InviteUnavailable: (error) => refuse(viewer, error.message, 404),
      CompanyNotFound: (error) => refuse(viewer, error.message, 404),
      UserNotFound: (error) => refuse(viewer, error.message, 404),
      LastAdmin: (error) => refuse(viewer, error.message, 409),
      OwnResetLink: (error) => refuse(viewer, error.message, 409),
      ResetDeactivated: (error) => refuse(viewer, error.message, 409)
    })
  );
});
