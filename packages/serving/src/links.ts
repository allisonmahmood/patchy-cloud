/// <reference lib="dom" />
// @effect-diagnostics globalTimers:off
// The served shell owns its dialog, timers and browser storage, without an Effect runtime.
/**
 * Links out of a patch, in the served shell. A patch's frame can't open a window or load another
 * site, so its relay sends the address of a link the person followed, and `openLink` the one a
 * page asks for. Patchy puts each to the person in its own dialog over the frame, so a patch
 * can't send anyone, or anything it wrote into an address, to another site without them:
 * - only an http(s) address on another site, with no login in it, and only while the person has
 *   just pressed or clicked something;
 * - one dialog at a time. An address that arrives while one is up, just after one closed, or
 *   under the starting cover or the switcher, is dropped;
 * - Open is a real link to the address shown. Neither it nor Always takes a press in the dialog's
 *   first moment, and the dialog opens with focus on Cancel, so a click or key already under way
 *   opens nothing;
 * - Always remembers the site for this person and patch, in this browser. Its later links open at
 *   once, each under a chip whose Ask each time forgets the site.
 * Every tab opens with no way back to this page: no opener and no referrer.
 */
import { switcherOpen } from "@patchy/core/switcher";
import { handBackFocus } from "./hand-back-focus.js";
import { shellBottom } from "./stream-status.js";

/** The longest address the shell will put to the person. */
const maxAddress = 8_192;
/** How long a new dialog's Open and Always ignore presses. */
const settleMs = 400;
/** After a dialog closes, how long before the same frame can raise another. */
const restMs = 500;
/** The least time between two tabs opened for a remembered site. */
const paceMs = 500;
/** How long the opened chip stays while the page is showing. */
const chipMs = 6_000;
/** The most sites remembered for one person and patch; the oldest go first. */
const maxSites = 64;

const glyph = () => {
  const element = document.createElement("span");
  element.className = "glyph glyph-sm";
  element.setAttribute("aria-hidden", "true");
  return element;
};
const button = (label: string, className: string) => {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = label;
  return element;
};

/** An address the shell may put to the person, or nothing for any other. */
const destination = (address: string): URL | undefined => {
  if (address.length > maxAddress) return undefined;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  // Patchy's own pages are not a patch's to send people to, and a login in an address hides
  // where it leads.
  if (url.origin === location.origin || url.username !== "" || url.password !== "")
    return undefined;
  return url;
};

/** The address as the person reads it: without `https://`, its middle cut when very long. */
const readable = (url: URL) => {
  const text = url.protocol === "https:" ? url.href.slice("https://".length) : url.href;
  return text.length <= 240 ? text : `${text.slice(0, 160)}…${text.slice(-60)}`;
};

/**
 * The dialog and chip for one patch's frame. `starting` is whether tier 2's starting cover is up,
 * or about to be.
 */
export function createLinks(frame: HTMLIFrameElement, starting: () => boolean) {
  // A public page has no viewer; its readers share the browser's one list for it.
  const key = `patchy:links:${frame.dataset.viewerId ?? "public"}:${frame.dataset.patchId}`;
  const sites = (): string[] => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(stored)
        ? stored.filter((site): site is string => typeof site === "string")
        : [];
    } catch {
      // Storage the browser refuses remembers nothing: every link asks.
      return [];
    }
  };
  const remember = (remembered: ReadonlyArray<string>) => {
    try {
      if (remembered.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(remembered.slice(-maxSites)));
    } catch {
      // As above.
    }
  };
  const openTab = (url: URL) => {
    window.open(url.href, "_blank", "noopener,noreferrer");
  };

  let closed = false;
  // The dialog that is up, and how to end it at once when the document stops.
  let open: (() => void) | undefined;
  let closedAt = -Infinity;
  let openedAt = -Infinity;
  let chip: (() => void) | undefined;

  /** Says a remembered site's link opened, and offers the way back to being asked. */
  const showOpened = (url: URL) => {
    chip?.();
    const element = document.createElement("div");
    element.className = "status-chip";
    element.setAttribute("role", "status");
    const forget = button("Ask each time", "btn btn-quiet");
    element.append(glyph(), `Opened ${url.host}`, forget);
    let timer: number | undefined;
    const remove = (pressed: boolean) => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
      const handBack = handBackFocus(frame, element, { pressed });
      element.remove();
      handBack();
      chip = undefined;
    };
    // The new tab takes the person away, so the chip counts down only while this page shows.
    const arm = () => {
      clearTimeout(timer);
      timer =
        document.visibilityState === "visible"
          ? window.setTimeout(() => remove(false), chipMs)
          : undefined;
    };
    forget.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      remember(sites().filter((site) => site !== url.origin));
      remove(true);
    });
    document.addEventListener("visibilitychange", arm);
    chip = () => remove(false);
    shellBottom().prepend(element);
    arm();
  };

  const ask = (url: URL) => {
    const question = `Open this link from ${frame.title}?`;
    const dialog = document.createElement("dialog");
    dialog.className = "shell-scrim";
    dialog.setAttribute("aria-label", question);
    const panel = document.createElement("section");
    panel.className = "note note-float note-info";
    const title = document.createElement("p");
    title.className = "note-title";
    title.append(glyph(), question);
    const address = document.createElement("p");
    const code = document.createElement("code");
    code.textContent = readable(url);
    address.append(code);
    const go = document.createElement("a");
    go.className = "btn btn-primary";
    go.href = url.href;
    go.target = "_blank";
    go.rel = "noopener noreferrer";
    go.textContent = "Open";
    const always = button(`Always for ${url.host}`, "btn");
    const cancel = button("Cancel", "btn btn-quiet");
    const actions = document.createElement("div");
    actions.className = "actions";
    actions.append(go, always, cancel);
    panel.append(title, address, actions);
    dialog.append(panel);
    const shownAt = performance.now();
    let up = true;
    const hide = () => {
      if (!up) return;
      up = false;
      open = undefined;
      closedAt = performance.now();
      // The dialog holds focus while it is up, so focus found nowhere was still its to give back.
      const handBack = handBackFocus(frame, dialog, { pressed: true });
      dialog.close();
      dialog.remove();
      // The switcher, opened over the dialog, keeps focus and hands it back when it closes.
      if (!switcherOpen(document)) handBack();
    };
    // Patch code can't reach this document, but only a person's own press, once the dialog has
    // been up long enough to read, opens anything.
    const answers = (event: Event) =>
      event.isTrusted && up && performance.now() - shownAt >= settleMs;
    go.addEventListener("click", (event) => {
      if (!answers(event)) return event.preventDefault();
      // The browser follows the link once this press is over; the dialog goes after it.
      setTimeout(hide);
    });
    always.addEventListener("click", (event) => {
      if (!answers(event)) return;
      remember([...sites().filter((site) => site !== url.origin), url.origin]);
      hide();
      openTab(url);
      showOpened(url);
    });
    cancel.addEventListener("click", hide);
    // Escape, or the browser closing it.
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      hide();
    });
    dialog.addEventListener("close", hide);
    open = hide;
    document.body.append(dialog);
    dialog.showModal();
    // A key already on its way down as the dialog appears cancels; it never opens.
    cancel.focus();
  };

  return {
    /** Puts an address from the frame to the person, or opens it when they said always. */
    ask(address: string) {
      const url = destination(address);
      if (
        closed ||
        url === undefined ||
        open !== undefined ||
        starting() ||
        switcherOpen(document) ||
        !navigator.userActivation.isActive
      )
        return;
      const now = performance.now();
      if (sites().includes(url.origin)) {
        // One tab a press, whatever the browser takes a press to be good for.
        if (now - openedAt < paceMs) return;
        openedAt = now;
        openTab(url);
        showOpened(url);
        return;
      }
      if (now - closedAt >= restMs) ask(url);
    },
    /** Ends an open dialog and the chip: the document is stopping. */
    close() {
      closed = true;
      open?.();
      chip?.();
    }
  };
}
