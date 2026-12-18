/// <reference lib="dom" />
import {
  readWorkspaceDesign,
  standardWorkspace,
  workspaceOrder,
  type WorkspaceDesign
} from "./design.js";

const root = document.querySelector<HTMLElement>("[data-workspace-dev]");
if (root) start(root);

/** A local authoring adapter over the real shell, using the same composition rules as SSR. */
function start(app: HTMLElement) {
  const key = `patchy:workspace:1:${app.dataset.workspaceDev}`;
  const side = app.querySelector<HTMLElement>(".app-side-inner")!;
  const nav = app.querySelector<HTMLElement>(".app-nav")!;
  const search = app.querySelector<HTMLElement>(".app-search")!;
  const settings = app.querySelector<HTMLElement>('[data-workspace-module="settings"]')!;
  const pages = settings.querySelector<HTMLElement>(".app-subnav")!;
  const menu = app.querySelector<HTMLElement>("#app-menu")!;
  const menuButton = app.querySelector<HTMLElement>(".app-menu-button")!;
  const header = app.querySelector<HTMLElement>(".app-workspace-header")!;
  const mainSearch = app.querySelector<HTMLElement>(".app-workspace-search")!;
  const form = document.querySelector<HTMLFormElement>("#workspace-controls")!;
  const order = document.querySelector<HTMLElement>(".workspace-order")!;
  const status = document.querySelector<HTMLElement>("#workspace-status")!;
  const maintainedOrder = [...order.children].map(
    (node) => (node as HTMLElement).dataset.orderDestination!
  );
  let current = standardWorkspace;

  function move(node: HTMLElement, parent: HTMLElement, before: HTMLElement | null = null) {
    if (node.parentElement === parent && node.nextElementSibling === before) return;
    const target = parent as HTMLElement & {
      moveBefore?: (node: Node, before: Node | null) => void;
    };
    if (target.moveBefore && node.isConnected) target.moveBefore(node, before);
    else parent.insertBefore(node, before);
  }

  function apply(design: WorkspaceDesign, preserveInteraction = true) {
    let focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const input = search.querySelector<HTMLInputElement>("input")!;
    const selection = [input.selectionStart, input.selectionEnd, input.selectionDirection] as const;
    const open = [...app.querySelectorAll<HTMLElement>("[popover]:popover-open")];
    const wasHeader = current.settings === "header";
    const settingsOpen = pages.matches(":popover-open");
    const settingsExpanded = preserveInteraction && (settingsOpen || (!wasHeader && !pages.hidden));
    current = design;
    app.dataset.navigation = design.navigation;
    app.dataset.search = design.search;
    app.dataset.settings = design.settings;
    move(
      search,
      design.search === "main" ? mainSearch : side,
      design.search === "main" ? null : menuButton
    );
    if (wasHeader !== (design.settings === "header")) {
      const previous = settings.firstElementChild!;
      const trigger = document.createElement(design.settings === "header" ? "button" : "a");
      trigger.className = previous.className;
      // Native triggers differ; the maintained contents and destinations retain their nodes.
      trigger.append(...previous.childNodes);
      if (trigger instanceof HTMLButtonElement) {
        trigger.type = "button";
        trigger.setAttribute("popovertarget", pages.id);
      } else trigger.setAttribute("href", settings.dataset.entryHref!);
      previous.replaceWith(trigger);
      if (focused === previous) focused = trigger;
    }
    if (design.settings === "header") {
      pages.hidden = false;
      pages.setAttribute("popover", "auto");
      move(settings, header);
      if (settingsExpanded && !pages.matches(":popover-open")) pages.showPopover();
    } else {
      if (settingsOpen) pages.hidePopover();
      pages.removeAttribute("popover");
      pages.hidden = settings.dataset.active !== "true" && !settingsExpanded;
    }
    const destinations = new Map(
      [...nav.children, settings].map((node) => [
        (node as HTMLElement).dataset.destination!,
        node as HTMLElement
      ])
    );
    const available = [
      ...maintainedOrder,
      ...[...destinations.keys()].filter((id) => !maintainedOrder.includes(id))
    ];
    for (const id of workspaceOrder(available, design.navigationOrder)) {
      if (!destinations.has(id)) continue;
      const node = destinations.get(id)!;
      if (node !== settings || design.settings === "navigation") move(node, nav);
    }
    const items = new Map(
      [...order.children].map((node) => [
        (node as HTMLElement).dataset.orderDestination!,
        node as HTMLElement
      ])
    );
    for (const id of workspaceOrder(maintainedOrder, design.navigationOrder))
      move(items.get(id)!, order);
    // Reparenting in older engines closes native popovers. Restore their state outside-in.
    for (const popover of open)
      if (popover.hasAttribute("popover") && !popover.matches(":popover-open"))
        popover.showPopover();
    if (focused?.isConnected) {
      if (
        pages.contains(focused) &&
        design.settings === "header" &&
        !pages.matches(":popover-open")
      )
        pages.showPopover();
      if (
        focused.getClientRects().length === 0 &&
        menu.contains(focused) &&
        !menu.matches(":popover-open")
      )
        menu.showPopover();
      focused.focus({ preventScroll: true });
      if (focused.getClientRects().length === 0)
        (settings.contains(focused)
          ? settings.querySelector<HTMLElement>("a, button")!
          : menuButton
        ).focus({ preventScroll: true });
      if (focused === input)
        input.setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
    }
    for (const name of ["navigation", "search", "settings"] as const)
      (form.elements.namedItem(name) as HTMLSelectElement).value = design[name];
  }

  function stored(): WorkspaceDesign {
    try {
      const text = localStorage.getItem(key);
      if (text === null) return standardWorkspace;
      const design = readWorkspaceDesign(JSON.parse(text));
      if (design) return design;
      status.textContent =
        "This layout could not be read. Showing standard Patchy; restore to clear it.";
    } catch {
      status.textContent = "The local layout is unavailable. Showing standard Patchy.";
    }
    return standardWorkspace;
  }
  function revise(input: unknown) {
    const design = readWorkspaceDesign(input);
    if (!design) {
      apply(standardWorkspace);
      status.textContent = "Unsupported layout. Showing standard Patchy.";
      return;
    }
    apply(design);
    try {
      localStorage.setItem(key, JSON.stringify(design));
      status.textContent = "Layout kept for you in this browser.";
    } catch {
      status.textContent = "Layout changed for this page. Browser storage is unavailable.";
    }
  }
  form.addEventListener("submit", (event) => event.preventDefault());
  form.addEventListener("change", () => {
    const values = new FormData(form);
    revise({
      ...current,
      navigation: values.get("navigation"),
      search: values.get("search"),
      settings: values.get("settings")
    });
  });
  order.addEventListener("click", (event) => {
    const button =
      event.target instanceof Element ? event.target.closest<HTMLElement>("[data-reorder]") : null;
    if (!button) return;
    const ids = [...order.children].map((node) => (node as HTMLElement).dataset.orderDestination!);
    const at = ids.indexOf(button.dataset.reorder!);
    const next = at + Number(button.dataset.direction);
    if (next < 0 || next >= ids.length) return;
    [ids[at], ids[next]] = [ids[next]!, ids[at]!];
    revise({ ...current, navigationOrder: ids });
  });
  document.querySelector("[data-workspace-restore]")!.addEventListener("click", () => {
    apply(standardWorkspace);
    pages.hidden = settings.dataset.active !== "true";
    try {
      localStorage.removeItem(key);
      status.textContent = "Standard Patchy restored.";
    } catch {
      status.textContent =
        "Standard Patchy restored for this page. Browser storage is unavailable.";
    }
  });
  // Local test/authoring seam; production pages neither load this adapter nor accept designs.
  document.addEventListener("patchy:workspace-design", (event) => {
    if (event instanceof CustomEvent) revise(event.detail);
  });
  addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) apply(stored());
  });
  addEventListener("pageshow", () => apply(stored()));
  matchMedia("(max-width: 1023px)").addEventListener("change", () => {
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      menu.contains(focused) &&
      focused.getClientRects().length === 0
    ) {
      menu.showPopover();
      focused.focus({ preventScroll: true });
    }
  });
  apply(stored(), false);
}
