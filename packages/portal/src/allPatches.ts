import { workspaceUrl } from "@patchy/core";
import { type GuestReason, guestReasonText } from "@patchy/api";
import type { RequireSession } from "@patchy/auth";
import {
  ago,
  avatar,
  badge,
  button,
  chip,
  type Column,
  copyLine,
  copyScriptPath,
  dateLabel,
  daysLeft,
  emptyState,
  escapeAttribute,
  escapeHtml,
  indexPage,
  isPage,
  linkButton,
  menuLink,
  menuPost,
  menuRule,
  patchMark,
  patchTitle,
  rowMenu,
  segmented,
  catalog,
  catalogLayout,
  disclosure,
  unopenedName
} from "@patchy/core";
import { sectionRows } from "./catalogSections.js";
import type { CatalogChoices, CatalogDesign } from "@patchy/core/workspace-design";
import type { Patches } from "@patchy/patches";
import type { InvocationLog } from "@patchy/runtime";
import {
  accessLabel,
  byTitle,
  canReassign,
  cardPath,
  failedBadge,
  failedLog,
  failuresCell,
  failuresColumn,
  firstClause,
  hidden,
  manages,
  matches,
  openItems,
  patchAddress,
  turnedAwayTitle,
  unopened
} from "./shared/presentation.js";

export const shows = ["all", "tools", "pages", "yours", "attention", "off"] as const;
export type Show = (typeof shows)[number];
const showLabels: Record<Show, string> = {
  all: "All",
  tools: "Tools",
  pages: "Pages",
  yours: "Yours",
  attention: "Needs attention",
  off: "Retired and deleted"
};

/**
 * The orders the table's headings sort it in, each one way: Patch A–Z, the default; Opened by the
 * viewer's last open, newest first, then the patches they never opened; Updated newest first;
 * Visits most first. Ties go A–Z.
 */
export const sorts = ["patch", "opened", "updated", "visits"] as const;
export type Sort = (typeof sorts)[number];

/** How many patches a page of the table holds. */
export const PAGE_SIZE = 50;

const DAY = 86_400_000;
/** How near its reclamation a deletion needs attention. */
const RECENT = 7 * DAY;

type Viewer = RequireSession.Viewer["Service"];
const epoch = (iso: string) => Date.parse(iso);

/** A deletion the owner or an admin can still undo: before its reclamation deadline. */
export const recoverable = (patch: Patches.Patch, now: number) =>
  patch.state !== "deleted" || (patch.purgeAt !== null && now < epoch(patch.purgeAt));

interface Attention {
  readonly title: string;
  readonly detail: string;
  /** The act that resolves it, as HTML. */
  readonly act: string;
}

const restoreForm = (patch: Patches.Patch) =>
  `${hidden("expectedPatchId", patch.id)}${hidden("expectedState", patch.state)}`;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Why a patch needs its owner's or an admin's attention, if it does and the viewer may act. */
const attentionOf = (
  row: Patches.ReadPatch,
  viewer: Viewer,
  names: ReadonlyMap<string, string>,
  now: number,
  calls: ReadonlyMap<string, InvocationLog.CallSummary> | undefined,
  turnedAway: ReadonlyMap<string, GuestReason> | undefined,
  proposalId?: string
): Attention | undefined => {
  const { patch } = row;
  const title = patchTitle(patch, viewer.company.name);
  // An owner who can't open their own patch manages nothing of it, but should know.
  if (!row.access.canOpen && row.owner.id === viewer.user.id && !manages(row))
    return {
      title: "You can’t open it",
      detail: "Ask an admin to add you to one of its teams or reassign it.",
      act: linkButton("View patch", workspaceUrl(cardPath(patch), proposalId), {
        size: "sm",
        ariaLabel: `View ${title}`
      })
    };
  if (!manages(row)) return undefined;
  // A deletion about to be reclaimed is the more urgent of the two.
  if (patch.state === "deleted" && patch.purgeAt !== null) {
    const deadline = epoch(patch.purgeAt);
    if (now < deadline && deadline <= now + RECENT)
      return {
        title: `Gone for good in ${daysLeft(deadline, now)} days`,
        detail: `Deleted${actor(patch.deletedBy, names)}${patch.deletedAt === null ? "" : ` on ${dateLabel(patch.deletedAt)}`}`,
        act: `<form method="post" action="${escapeAttribute(workspaceUrl(cardPath(patch, "restore"), proposalId))}">${restoreForm(patch)}${button("Restore", { size: "sm", ariaLabel: `Restore ${title}` })}</form>`
      };
  }
  if ((row.owner.deactivated || !row.access.ownerCanOpen) && canReassign(viewer))
    return {
      title: row.owner.deactivated ? "Its owner is deactivated" : "Its owner can’t open it",
      detail: "Nobody can publish to it until someone who can open it owns it.",
      act: linkButton("Reassign…", workspaceUrl(cardPath(patch, "reassign"), proposalId), {
        size: "sm",
        ariaLabel: `Reassign ${title}`
      })
    };
  const failed = calls?.get(patch.id)?.failures ?? 0;
  if (patch.state === "live" && failed > 0)
    return {
      title: `${plural(failed, "call", "calls")} failed in the last day`,
      detail: "Its log says which, and why.",
      act: linkButton("View log", workspaceUrl(failedLog(patch), proposalId), {
        size: "sm",
        ariaLabel: `View log, ${title}`
      })
    };
  const reason = turnedAway?.get(patch.id);
  if (patch.state === "live" && reason !== undefined)
    return {
      title: turnedAwayTitle,
      detail: guestReasonText(reason),
      act: linkButton("View patch", workspaceUrl(cardPath(patch), proposalId), {
        size: "sm",
        ariaLabel: `View ${title}`
      })
    };
  return undefined;
};

const actor = (id: string | null, names: ReadonlyMap<string, string>) => {
  const name = id === null ? undefined : names.get(id);
  return name === undefined ? "" : ` by ${name}`;
};

/** Every act on a patch the viewer may perform, each going to the route that already does it. */
const actions = (
  row: Patches.ReadPatch,
  viewer: Viewer,
  input: {
    readonly publicBaseUrl: string;
    readonly now: number;
    readonly here: string;
    readonly instance?: string;
  },
  proposalId?: string
) => {
  const { patch } = row;
  const { now } = input;
  const title = patchTitle(patch, viewer.company.name);
  const items = openItems(row, viewer, input.publicBaseUrl, input.here, undefined, proposalId);
  if (!manages(row)) return rowMenu(input.instance ?? patch.id, title, items);
  const manage = [
    menuLink(workspaceUrl(cardPath(patch, "settings"), proposalId), "Settings", false, title),
    ...(canReassign(viewer)
      ? [menuLink(workspaceUrl(cardPath(patch, "reassign"), proposalId), "Reassign…", false, title)]
      : []),
    ...(patch.state === "live"
      ? [menuLink(workspaceUrl(cardPath(patch, "retire"), proposalId), "Retire…", true, title)]
      : []),
    ...(patch.state !== "live" && recoverable(patch, now)
      ? [
          menuPost(
            workspaceUrl(cardPath(patch, "restore"), proposalId),
            "Restore",
            restoreForm(patch),
            false,
            title
          )
        ]
      : []),
    ...(patch.state !== "deleted"
      ? [menuLink(workspaceUrl(cardPath(patch, "delete"), proposalId), "Delete…", true, title)]
      : [])
  ];
  return rowMenu(input.instance ?? patch.id, title, [...items, menuRule, ...manage]);
};

/** What All patches lists: a filter, the sidebar's search, one person's patches and the order. */
export interface Listing {
  readonly show: Show;
  readonly query: string;
  /** Only the patches this person owns, by user id; `""` for everyone's. */
  readonly owner: string;
  readonly sort: Sort;
  readonly personal?: boolean;
  readonly explicit?: boolean;
  readonly direction?: "ascending" | "descending";
}

/**
 * All patches at a listing and page; All, no search, everyone's, Patch and the first page leave
 * their parameter out.
 */
export const listPath = (
  { show, query, owner, sort, personal, explicit, direction }: Listing,
  page = 1
) => {
  const params = new URLSearchParams();
  if (show !== "all") params.set("show", show);
  if (owner) params.set("owner", owner);
  if (query) params.set("q", query);
  if (personal && query) params.set("sort", "personal");
  if (!personal && (sort !== "patch" || explicit)) params.set("sort", sort);
  if (!personal && direction !== undefined) params.set("direction", direction);
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return search ? `/patches?${search}` : "/patches";
};

/** Rows in `sort`'s order, from `opens`, the viewer's own, for Opened; ties go A–Z. */
const ordered = (
  sort: Sort,
  company: string,
  opens: ReadonlyMap<string, Patches.Open>,
  direction?: "ascending" | "descending",
  priority: ReadonlyArray<string> = []
) => {
  const key: Record<Sort, (row: Patches.ReadPatch) => number> = {
    patch: () => 0,
    opened: (row) => {
      const open = opens.get(row.patch.id);
      return open === undefined ? 0 : epoch(open.lastOpenedAt);
    },
    updated: (row) => epoch(row.publishedAt),
    visits: (row) => row.visits
  };
  const atoz = byTitle(company);
  const sign =
    (direction ?? (sort === "patch" ? "ascending" : "descending")) === "ascending" ? 1 : -1;
  const positions = new Map(priority.map((id, index) => [id, index]));
  return (a: Patches.ReadPatch, b: Patches.ReadPatch) => {
    const ranked =
      (positions.get(a.patch.id) ?? priority.length) -
      (positions.get(b.patch.id) ?? priority.length);
    if (ranked !== 0) return ranked;
    if (sort === "opened") {
      const missing = Number(!opens.has(a.patch.id)) - Number(!opens.has(b.patch.id));
      if (missing !== 0) return missing;
    }
    const tie = atoz(a, b) || a.patch.id.localeCompare(b.patch.id);
    return sort === "patch" ? sign * tie : sign * (key[sort](a) - key[sort](b)) || tie;
  };
};

/**
 * All patches at `/patches`: every patch the viewer can open, filtered by `?show=`, searched by
 * the sidebar's `?q=` and narrowed to one person's by `?owner=` (People's See their patches), each
 * of those two shown as a chip that clears it, sorted from its headings by `?sort=`, A–Z without
 * it, and paged by `?page=`. Needs attention and Retired and deleted stay A–Z, their links keeping
 * the sort for the way back. Its title opens a live patch; each row keeps its available actions
 * in its menu.
 */
export const renderAllPatches = (
  input: {
    /** With the patches the viewer manages or owns but can't open, their content left out. */
    readonly rows: readonly Patches.ReadPatch[];
    readonly viewer: Viewer;
    readonly show: Show;
    readonly query: string;
    readonly sort: Sort;
    readonly sortExplicit?: boolean;
    readonly personalOrder?: boolean;
    readonly direction?: "ascending" | "descending" | undefined;
    readonly catalog?: CatalogDesign | undefined;
    readonly fullCatalog?: boolean;
    readonly catalogQuery?: string;
    /** Only this member's patches, from `?owner=`; absent for everyone's. */
    readonly owner?: { readonly id: string; readonly name: string };
    /** The page asked for, from 1; past the last it is the last. */
    readonly page: number;
    readonly now: number;
    readonly publicBaseUrl: string;
    /**
     * What the viewer has opened, for Opened and the dot after a colleague's patch they never have.
     */
    readonly opens: ReadonlyMap<string, Patches.Open>;
    /** Company members' names by id, for who retired or deleted a patch. */
    readonly names: ReadonlyMap<string, string>;
    /** How many guests each patch with any has, by name. */
    readonly guests: ReadonlyMap<string, number>;
    /** Whether the viewer has connected an agent, for what a search that finds nothing offers. */
    readonly connected: boolean;
    /** The call summary of each live tier 2 patch the viewer manages; absent when they manage none. */
    readonly calls?: ReadonlyMap<string, InvocationLog.CallSummary>;
    /** Why guests can't open each patch with guests that turns them away; absent for a member. */
    readonly turnedAway?: ReadonlyMap<string, GuestReason>;
  },
  proposalId?: string
) => {
  const { viewer, now, show, query, names, owner } = input;
  const personalCatalog =
    input.personalOrder || (!input.sortExplicit && query === "") ? input.catalog : undefined;
  const personal = personalCatalog !== undefined;
  const sort = personalCatalog?.sort ?? input.sort;
  const direction = personalCatalog?.direction ?? input.direction;
  const presentation = input.catalog?.presentation ?? "rows";
  const listing: Listing = {
    show,
    query,
    owner: owner?.id ?? "",
    sort,
    personal,
    explicit: input.catalog !== undefined && !personal,
    ...(direction === undefined ? {} : { direction })
  };

  const sortHref = (key: Sort) =>
    workspaceUrl(
      catalogPath({
        ...listing,
        sort: key,
        personal: false,
        explicit: input.catalog !== undefined,
        direction: undefined
      }),
      proposalId
    );

  const live = input.rows.filter((row) => row.patch.state === "live");
  const attention = new Map(
    input.rows.flatMap((row) => {
      const found = attentionOf(row, viewer, names, now, input.calls, input.turnedAway, proposalId);
      return found === undefined ? [] : [[row.patch.id, found] as const];
    })
  );
  const lists: Record<Show, readonly Patches.ReadPatch[]> = {
    all: live,
    tools: live.filter((row) => !isPage(row)),
    pages: live.filter(isPage),
    yours: live.filter((row) => row.owner.id === viewer.user.id),
    attention: input.rows.filter((row) => attention.has(row.patch.id)),
    off: input.rows.filter((row) => row.patch.state !== "live")
  };
  const found = (tab: Show) =>
    lists[tab].filter(
      (row) =>
        (query === "" || matches(row, query)) && (owner === undefined || row.owner.id === owner.id)
    );
  const entries = found(show).sort(
    show === "attention" || show === "off"
      ? byTitle(viewer.company.name)
      : ordered(sort, viewer.company.name, input.opens, direction, personalCatalog?.priority ?? [])
  );

  const pages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, input.page), pages);
  const shown = entries.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const layout = input.catalog?.layout;
  const composed =
    layout !== undefined && !input.fullCatalog && show === "all" && owner === undefined;
  const sectionIds = new Set(layout?.flatMap((row) => row.sections.map((section) => section.id)));
  const sectionParams = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(input.catalogQuery)) {
    const match = /^section\.([a-z][a-z0-9-]{0,63})\.(page|sort|direction)$/.exec(key);
    if (!match || !sectionIds.has(match[1]!)) continue;
    const field = match[2];
    const page = Number(value);
    if (
      (field === "page" && Number.isSafeInteger(page) && page > 1) ||
      (field === "sort" && (value === "personal" || sorts.some((sort) => sort === value))) ||
      (field === "direction" && (value === "ascending" || value === "descending"))
    )
      sectionParams.set(key, field === "page" ? String(page) : value);
  }
  const compositionPath = (change?: { key: string; value?: string }, full = false) => {
    const url = new URL(listPath({ ...listing, show: "all", owner: "" }), "http://catalog.invalid");
    for (const [key, value] of sectionParams) url.searchParams.set(key, value);
    if (change?.value === undefined && change) url.searchParams.delete(change.key);
    else if (change) url.searchParams.set(change.key, change.value!);
    if (full) url.searchParams.set("catalog", "all");
    return url.pathname + url.search;
  };
  const catalogPath = (state: Listing, page = 1) => {
    const url = new URL(listPath(state, page), "http://catalog.invalid");
    if (layout) url.searchParams.set("catalog", "all");
    for (const [key, value] of sectionParams) url.searchParams.set(key, value);
    return url.pathname + url.search;
  };
  const here = composed ? compositionPath() : catalogPath(listing, current);

  // Needs attention and Retired and deleted show only when they hold something, or are open.
  const filter = segmented({
    label: "Show",
    current: showLabels[show],
    items: shows
      .filter(
        (tab) => (tab !== "attention" && tab !== "off") || lists[tab].length > 0 || tab === show
      )
      .map((tab) => ({
        label: showLabels[tab],
        href: workspaceUrl(catalogPath({ ...listing, show: tab }), proposalId),
        count: found(tab).length
      }))
  });
  const chips = [
    ...(owner === undefined
      ? []
      : [
          chip({
            key: "Owner",
            value: owner.name,
            href: workspaceUrl(catalogPath({ ...listing, owner: "" }), proposalId),
            on: true
          })
        ]),
    ...(query
      ? [
          chip({
            key: "Matching",
            value: query,
            href: workspaceUrl(
              composed ? compositionPath({ key: "q" }) : catalogPath({ ...listing, query: "" }),
              proposalId
            ),
            on: true
          })
        ]
      : [])
  ];
  const searched = chips.length > 0 ? `<span class="grow cluster">${chips.join("")}</span>` : "";

  // On a phone, where Failures is gone, a failing tool says so under its name.
  const failed = (patch: Patches.Patch) =>
    failedBadge(patch, input.calls?.get(patch.id), proposalId);
  const patchCell = (row: Patches.ReadPatch, phone = "") => {
    const { patch } = row;
    // A live patch's title opens it, as on Home; an off one's, or one the viewer can't open, leads
    // to its card. The dot marks a colleague's the viewer has never opened, under every filter
    // and search, as on Home.
    const href =
      patch.state === "live" && row.access.canOpen ? patchAddress(patch) : cardPath(patch);
    const title = patchTitle(patch, viewer.company.name);
    const line = firstClause(patch.description);
    return `<div class="cell-name">${patchMark(patch.name, row.tier)}<div class="row-main"><span class="row-name"><a class="row-link" href="${escapeAttribute(workspaceUrl(href, proposalId))}">${unopened(row, viewer, input.opens) ? unopenedName(title) : escapeHtml(title)}</a></span>${line ? `<span class="row-desc">${escapeHtml(line)}</span>` : ""}${phone ? `<span class="show-sm">${phone}</span>` : ""}</div></div>`;
  };
  // The owner by first name, as the avatar beside it narrows them down, or You; a deactivated one
  // says so under it.
  const ownerCell = ({ owner }: Patches.ReadPatch) => {
    const name = owner.id === viewer.user.id ? "You" : (owner.name.trim().split(/\s+/u)[0] ?? "");
    return `<div class="cell-name">${avatar(owner.id, owner.name, owner.deactivated ? "off" : undefined)}<span title="${escapeAttribute(owner.name)}">${escapeHtml(name)}${owner.deactivated ? '<br><span class="meta">Deactivated</span>' : ""}</span></div>`;
  };
  const menuCell = (row: Patches.ReadPatch) =>
    actions(row, viewer, { publicBaseUrl: input.publicBaseUrl, now, here }, proposalId);
  const actionsColumn: Column = { label: "Actions", hidden: true, align: "end", nowrap: true };
  const ownerColumn: Column = { label: "Owner", hideOnPhone: true, nowrap: true };
  const patchColumn: Column = { label: "Patch", grow: true };

  const renderRecords = ({
    records,
    choices,
    recordPath,
    recordSortHref,
    label,
    instance,
    personal,
    sort,
    direction
  }: {
    records: readonly Patches.ReadPatch[];
    choices: CatalogChoices;
    recordPath: string;
    recordSortHref: (key: Sort) => string;
    label: string;
    instance?: string;
    personal: boolean;
    sort: Sort;
    direction?: "ascending" | "descending" | undefined;
  }) => {
    const presentation = choices.presentation;
    // Failures show beside the tier 2 patches the viewer manages, never on Pages.
    const failures = input.calls !== undefined && show !== "pages";
    const access = (row: Patches.ReadPatch) => {
      const audience = accessLabel(row.audience);
      const count = row.audience.kind === "public" ? 0 : (input.guests.get(row.patch.name) ?? 0);
      return escapeHtml(
        count === 0 ? audience : `${audience} + ${plural(count, "guest", "guests")}`
      );
    };
    // Patch runs A–Z and the others newest or most first; each heading links to the first page.
    const sorting = (key: Sort): NonNullable<Column["sort"]> => ({
      href: recordSortHref(key),
      ...(!personal && key === sort
        ? { current: direction ?? (key === "patch" ? "ascending" : "descending") }
        : {})
    });
    const when = (iso: string) =>
      `<time class="muted" datetime="${escapeAttribute(iso)}">${escapeHtml(ago(iso, now))}</time>`;
    // A phone leaves out every column but Patch, so it shows no headings to sort by.
    return catalog({
      presentation,
      label,
      hideHeaderOnPhone: true,
      columns: [
        { ...patchColumn, sort: sorting("patch") },
        ownerColumn,
        { label: "Opened", hideOnPhone: true, nowrap: true, sort: sorting("opened") },
        { label: "Updated", hideOnPhone: true, nowrap: true, sort: sorting("updated") },
        { label: "Visits", align: "end", hideOnPhone: true, nowrap: true, sort: sorting("visits") },
        { label: "Access", hideOnPhone: true, nowrap: true },
        ...(failures ? [failuresColumn] : []),
        actionsColumn
      ],
      rows: records.map((row) => {
        const opened = input.opens.get(row.patch.id);
        return [
          patchCell(row, failures ? failed(row.patch) : ""),
          ownerCell(row),
          opened === undefined ? '<span class="muted">—</span>' : when(opened.lastOpenedAt),
          when(row.publishedAt),
          escapeHtml(row.visits),
          access(row),
          ...(failures
            ? [failuresCell(row.patch, input.calls?.get(row.patch.id), proposalId)]
            : []),
          actions(
            row,
            viewer,
            {
              publicBaseUrl: input.publicBaseUrl,
              now,
              here: recordPath,
              instance: instance === undefined ? undefined : `section-${instance}-${row.patch.id}`
            },
            proposalId
          )
        ];
      })
    });
  };

  const content = (() => {
    if (show === "attention")
      return catalog({
        presentation,
        label: "Patches that need attention",
        columns: [
          patchColumn,
          ownerColumn,
          { label: "Why it’s here", readable: true },
          { label: "Fix", hidden: true, align: "end", nowrap: true },
          actionsColumn
        ],
        rows: shown.map((row) => {
          const why = attention.get(row.patch.id)!;
          return [
            patchCell(row),
            ownerCell(row),
            `<div class="row-main"><span class="row-name">${escapeHtml(why.title)}</span><span class="row-desc">${escapeHtml(why.detail)}</span></div>`,
            why.act,
            menuCell(row)
          ];
        })
      });
    if (show === "off")
      return catalog({
        presentation,
        label: "Retired and deleted patches",
        columns: [patchColumn, ownerColumn, { label: "State", readable: true }, actionsColumn],
        rows: shown.map((row) => {
          const { patch } = row;
          const retired = patch.state === "retired";
          const at = retired ? patch.retiredAt : patch.deletedAt;
          const detail = retired
            ? `${actor(patch.retiredBy, names).trimStart()}${at === null ? "" : ` · ${dateLabel(at)}`}`
            : recoverable(patch, now)
              ? `Gone for good in ${daysLeft(epoch(patch.purgeAt!), now)} days`
              : "Recovery ended";
          return [
            patchCell(row),
            ownerCell(row),
            `<div class="row-main"><span>${retired ? badge("Retired") : badge("Deleted", "danger")}</span>${detail ? `<span class="row-desc">${escapeHtml(detail)}</span>` : ""}</div>`,
            menuCell(row)
          ];
        })
      });
    return renderRecords({
      records: shown,
      choices: input.catalog ?? {
        presentation,
        priority: [],
        sort,
        direction: direction ?? "ascending"
      },
      recordPath: here,
      recordSortHref: sortHref,
      label: "Patches",
      personal,
      sort,
      direction
    });
  })();

  const diagnostic = show === "attention" || show === "off";
  const orderChoices = diagnostic
    ? ""
    : disclosure(
        "Order patches",
        `<nav class="cluster" aria-label="Catalog order">${input.catalog === undefined ? "" : linkButton("My order", workspaceUrl(catalogPath({ ...listing, personal: true, explicit: false, query }), proposalId), { size: "sm" })}${sorts.map((key) => linkButton({ patch: "Patch A–Z", opened: "Last opened", updated: "Updated", visits: "Visits" }[key], sortHref(key), { size: "sm" })).join("")}</nav>`
      );

  const newPatch = linkButton("New patch", workspaceUrl("/?new", proposalId), {
    kind: "primary",
    icon: "plus"
  });
  const empty: Record<Show, Parameters<typeof emptyState>[0]> = {
    all: lists.off.length
      ? { title: "No live patches" }
      : { title: "No patches yet", action: newPatch },
    tools: { title: "No tools yet" },
    pages: { title: "No pages yet" },
    yours: { title: "You have no live patches", action: newPatch },
    attention: { title: "Nothing needs your attention" },
    off: { title: "Nothing is retired or deleted" }
  };
  // A search that finds no live patch at all offers the line that has an agent build one.
  const missing = emptyState(
    query && owner === undefined && found("all").length === 0
      ? {
          title: `No patches match “${query}”`,
          body: "Hand this to your agent and it can build one.",
          action: `<div class="stack">${copyLine(`Build us a Patchy tool for ${query}`, "Request for your agent, select to copy", "the request for your agent")}${input.connected ? "" : `<p class="meta">No agent connected yet? <a href="${escapeAttribute(workspaceUrl("/guide", proposalId))}">Connect your agent</a></p>`}</div>`
        }
      : query
        ? { title: `No patches match “${query}”` }
        : owner !== undefined
          ? { title: `${owner.name} has no patches here` }
          : empty[show]
  );

  const sectionContent = composed
    ? catalogLayout(
        layout.map((row) => {
          const sections = row.sections.map((section) => {
            const key = (field: string) => `section.${section.id}.${field}`;
            const selectedSort = sectionParams.get(key("sort"));
            const explicit = sorts.find((value) => value === selectedSort);
            const usePersonal =
              selectedSort === "personal" || (explicit === undefined && query === "");
            const sort = usePersonal ? section.view.sort : (explicit ?? "patch");
            const askedDirection = sectionParams.get(key("direction"));
            const direction = usePersonal
              ? section.view.direction
              : askedDirection === "ascending" || askedDirection === "descending"
                ? askedDirection
                : undefined;
            const rows = sectionRows(found("all"), section, viewer.user.id).sort(
              ordered(
                sort,
                viewer.company.name,
                input.opens,
                direction,
                usePersonal ? section.view.priority : []
              )
            );
            const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
            const askedPage = Number(sectionParams.get(key("page")));
            const page = Number.isSafeInteger(askedPage)
              ? Math.min(pages, Math.max(1, askedPage))
              : 1;
            const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
            const sectionSortHref = (sort: Sort | "personal") => {
              const url = new URL(
                compositionPath({ key: key("sort"), value: sort }),
                "http://catalog.invalid"
              );
              url.searchParams.delete(key("page"));
              url.searchParams.delete(key("direction"));
              return workspaceUrl(url.pathname + url.search, proposalId);
            };
            const content = rows.length
              ? renderRecords({
                  records: shown,
                  choices: section.view,
                  recordPath: here,
                  recordSortHref: sectionSortHref,
                  label: section.title,
                  instance: section.id,
                  personal: usePersonal,
                  sort,
                  direction
                })
              : emptyState({
                  title: query
                    ? "No matching patches in this section"
                    : "No patches in this section"
                });
            const order = disclosure(
              "Order patches",
              `<nav class="cluster" aria-label="${escapeAttribute(section.title)} order">${linkButton("My order", sectionSortHref("personal"), { size: "sm" })}${sorts.map((sort) => linkButton({ patch: "Patch A–Z", opened: "Last opened", updated: "Updated", visits: "Visits" }[sort], sectionSortHref(sort), { size: "sm" })).join("")}</nav>`
            );
            const pagination =
              pages > 1
                ? `<nav class="pagination" aria-label="${escapeAttribute(section.title)} pages"><span>${(page - 1) * PAGE_SIZE + 1}–${(page - 1) * PAGE_SIZE + shown.length} of ${rows.length}</span><span class="cluster">${page > 1 ? linkButton("Previous", workspaceUrl(compositionPath({ key: key("page"), value: String(page - 1) }), proposalId), { size: "sm" }) : ""}${page < pages ? linkButton("Next", workspaceUrl(compositionPath({ key: key("page"), value: String(page + 1) }), proposalId), { size: "sm" }) : ""}</span></nav>`
                : "";
            return {
              id: section.id,
              title: section.title,
              action: `<div class="cluster"><span class="meta">${rows.length}</span>${order}</div>`,
              body: content + pagination
            };
          });
          return { ...("widths" in row ? { widths: row.widths } : {}), sections };
        })
      )
    : "";

  const from = (current - 1) * PAGE_SIZE + 1;
  return indexPage({
    title: "All patches",
    toolbar: `${filter}${searched}${composed ? linkButton(query ? `View all ${found("all").length} matching patches` : "View full catalog", workspaceUrl(compositionPath(undefined, true), proposalId)) : layout ? linkButton("Your arrangement", workspaceUrl(compositionPath(), proposalId)) : ""}${composed ? "" : orderChoices}`,
    content: `${composed ? sectionContent : entries.length ? content : `<div class="box">${missing}</div>`}<script defer src="${copyScriptPath}"></script>`,
    ...(!composed && pages > 1
      ? {
          pagination: `<span>${from}–${from + shown.length - 1} of ${entries.length}</span><span class="cluster">${current > 1 ? linkButton("Previous", workspaceUrl(catalogPath(listing, current - 1), proposalId), { size: "sm" }) : ""}${current < pages ? linkButton("Next", workspaceUrl(catalogPath(listing, current + 1), proposalId), { size: "sm" }) : ""}</span>`
        }
      : {})
  });
};
