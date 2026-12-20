/** Where the portal serves `uiScript`, outside the viewer gate; "assets" is a reserved company handle. */
export const uiScriptPath = "/assets/ui.js";

/** Every first-party page with a form or a dialog loads the enhancer; `pageResponse` puts it in. */
export const uiScriptTag = `<script defer src="${uiScriptPath}"></script>`;

/**
 * What script adds to pages that work without it.
 *
 * - **Dialogs** (`[data-dialog]`, a URL drawn over its page): focus starts on its `autofocus`
 *   control, else its first field. Escape and its close link close one that has a `data-close`
 *   page: reached by a link on this site, closing goes back in history to that page, whichever it
 *   was, past any submission the dialog was drawn again for, refused or taken, so neither closing
 *   nor Back revisits it, and Back from one goes there too, whether the browser gave the redrawn
 *   dialog a history entry of its own or not; loaded any other way, it goes to its own page. A dialog without `data-close`, such as the Final step, closes only by its
 *   own actions. Without script it is a page and its close link does the same.
 * - **A dialog's address**: a form's answer whose dialog names a `data-address` moves to it, so a
 *   reload, Forward or a copied address loads that page. Without one, recording the dialog's
 *   place in history makes the browser drop the posted form from the entry, and a reload asks
 *   the form's action for a page.
 * - **Focus return**: closing a dialog puts focus back on the link that opened it, or on the
 *   button of the menu that link sits in.
 * - **Show** for a secret field reveals its button and toggles the mask.
 * - **A hint's live part** (`HintEcho`) follows what its field holds as it is typed, or its
 *   fallback while the field is empty.
 * - **Pending**: a pressed submit with a pending label (`button`'s `pendingLabel`, or a menu
 *   item's) says it in its face, static and at the same width, with `aria-disabled`, and its form
 *   turns away another submit until the page answers. A submit named by `aria-label`, as a menu
 *   item is ("Check key, OpenAI"), is named by the pending label in its place while it waits. A submit a page's own script handles, by preventing it, is left
 *   alone, and a page restored from the back-forward cache is as it was before the press. The
 *   server's own guards are still what stop a repeat.
 * - **Disclosures**: a fragment naming something inside a `<details>` opens it.
 * - **Change bars** (`changeBar`) count their form's boxes that differ from their saved state as
 *   they change, in `changeSummary`'s words, and hide while nothing changed.
 */
export const uiScript = `(() => {
  const RETURN = "patchy:return-focus";
  const LAST = "patchy:last-link";
  const here = () => location.pathname + location.search;
  const read = (key) => {
    try { return JSON.parse(sessionStorage.getItem(key) ?? "null"); } catch { return null; }
  };
  const write = (key, value) => {
    try { value === null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, JSON.stringify(value)); } catch {}
  };
  const linksTo = (href) => [...document.querySelectorAll("a[href]")].filter((link) => link.getAttribute("href") === href);

  // Browsers only restore focus for the outermost popover. In the folded sidebar,
  // keep Escape inside Menu unless the person has already moved focus elsewhere.
  const sidebar = document.getElementById("app-menu");
  for (const button of sidebar?.querySelectorAll("button[popovertarget]") ?? []) {
    const panel = button.popoverTargetElement;
    panel?.addEventListener("beforetoggle", (event) => {
      if (event.newState === "closed" && sidebar.matches(":popover-open") && panel.contains(document.activeElement))
        button.focus({ preventScroll: true });
    });
  }

  for (const button of document.querySelectorAll("button[data-show]")) {
    const field = document.getElementById(button.dataset.show ?? "");
    if (!(field instanceof HTMLInputElement)) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      const shown = field.type === "text";
      field.type = shown ? "password" : "text";
      button.setAttribute("aria-pressed", String(!shown));
      button.textContent = shown ? "Show" : "Hide";
    });
  }

  for (const echo of document.querySelectorAll("[data-echo]")) {
    const control = document.getElementById(echo.dataset.echo ?? "");
    if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement)) continue;
    const show = () => { echo.textContent = control.value.trim() || (echo.dataset.fallback ?? ""); };
    control.addEventListener("input", show);
    show();
  }

  // The chosen drawing at card and sidebar size. Clone only the SVG children we drew.
  const picker = document.querySelector(".icon-picker");
  if (picker) {
    const preview = () => {
      const color = picker.querySelector(".icon-colors :checked + svg circle").getAttribute("fill");
      const glyph = picker.querySelector(".icon-glyphs :checked + svg");
      for (const mark of picker.querySelectorAll(".icon-preview svg")) {
        if (glyph) mark.replaceChildren(...glyph.cloneNode(true).childNodes);
        mark.querySelector("rect").setAttribute("fill", color);
        mark.querySelector("path[stroke]")?.setAttribute("stroke", color);
      }
      for (const mark of picker.querySelectorAll(".icon-glyphs svg")) {
        mark.querySelector("rect").setAttribute("fill", color);
        mark.querySelector("path[stroke]")?.setAttribute("stroke", color);
      }
    };
    picker.addEventListener("change", preview);
    addEventListener("pageshow", preview);
  }

  // Pending forms and how their pressed button looked, so a page restored from the back-forward
  // cache gets it back. Captured first, a form already pending turns away the submit; after every
  // other listener, a submit nobody prevented marks its pressed button pending.
  const pending = new Map();
  document.addEventListener("submit", (event) => {
    if (pending.has(event.target)) event.preventDefault();
  }, true);
  document.addEventListener("submit", (event) => {
    const form = event.target;
    const pressed = event.submitter;
    if (event.defaultPrevented || !(form instanceof HTMLFormElement) || !(pressed instanceof HTMLButtonElement)) return;
    const label = pressed.dataset.pending;
    if (label === undefined) return;
    // The face holds the label; the button already holds room for the pending one, and keeps its
    // width when the pending label is the shorter.
    const face = pressed.querySelector(":scope > span") ?? pressed;
    const named = pressed.getAttribute("aria-label");
    pending.set(form, { pressed, face, html: face.innerHTML, width: pressed.style.minWidth, named });
    pressed.style.minWidth = pressed.getBoundingClientRect().width + "px";
    // A name that starts with what the face said starts with the pending label instead; one
    // that doesn't, or a face with no words, is named by the pending label alone.
    if (named !== null) {
      const visible = (face.textContent ?? "").trim();
      pressed.setAttribute("aria-label", visible !== "" && named.startsWith(visible) ? label + named.slice(visible.length) : label);
    }
    face.textContent = label;
    pressed.setAttribute("aria-disabled", "true");
  });
  addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    for (const { pressed, face, html, width, named } of pending.values()) {
      face.innerHTML = html;
      pressed.style.minWidth = width;
      if (named !== null) pressed.setAttribute("aria-label", named);
      pressed.removeAttribute("aria-disabled");
    }
    pending.clear();
  });

  for (const bar of document.querySelectorAll("[data-change-bar]")) {
    const form = bar.closest("form");
    const summary = bar.querySelector(".change-bar-summary");
    if (form === null || summary === null) continue;
    const count = () => {
      let added = Number(bar.dataset.added ?? 0);
      let removed = Number(bar.dataset.removed ?? 0);
      for (const box of form.querySelectorAll("input[type=checkbox][data-saved]")) {
        if (box.dataset.saved === "0" && box.checked) added++;
        if (box.dataset.saved === "1" && !box.checked) removed++;
      }
      summary.textContent = [added > 0 ? "Add " + added : "", removed > 0 ? (added > 0 ? "r" : "R") + "emove " + removed : ""].filter(Boolean).join(", ");
      bar.hidden = added + removed === 0;
    };
    form.addEventListener("change", count);
    // A page come back to may have its boxes restored after this first count.
    addEventListener("pageshow", count);
    count();
  }

  const openFragment = () => {
    let id = "";
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
    if (id === "") return;
    for (let node = document.getElementById(id); node; node = node.parentElement)
      if (node instanceof HTMLDetailsElement) node.open = true;
  };
  openFragment();
  addEventListener("hashchange", openFragment);

  // The link a click followed: its page, where it led, and which link it was, by id or by its
  // place among the links to the same address.
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (link === null) return;
    const href = link.getAttribute("href");
    write(LAST, { page: here(), href, to: new URL(href, location.href).href, id: link.id || null, index: linksTo(href).indexOf(link) });
  }, true);

  // A link in a closed menu can't take focus; the button that opens its menu takes it instead.
  // A link in view takes it itself, as the sidebar's do while it shows its popover in place.
  const focusable = (link) => {
    if (link.getClientRects().length > 0) return link;
    const menu = link.closest("[popover]");
    const owner = menu === null || menu.id === "" ? link : document.querySelector('[popovertarget="' + CSS.escape(menu.id) + '"]') ?? link;
    return owner.getClientRects().length > 0 ? owner : null;
  };
  const returnFocus = () => {
    const entry = read(RETURN);
    if (entry === null || entry.page !== here()) return;
    write(RETURN, null);
    const same = linksTo(entry.href);
    const named = entry.id === null ? null : document.getElementById(entry.id);
    for (const link of [named, same[entry.index], ...same]) {
      const target = link instanceof HTMLElement ? focusable(link) : null;
      if (target !== null) return target.focus();
    }
  };
  addEventListener("pageshow", returnFocus);

  // The dialog chain: that link, how many history entries this dialog has taken since a link on
  // this site opened it (depth), and how many times it has been drawn (step). Kept in the entry's
  // own state, so a reload or a step back and forward finds it again.
  const CHAIN = "patchy:dialog";
  const dialog = document.querySelector("[data-dialog]");
  if (!(dialog instanceof HTMLElement)) return write(CHAIN, null);
  // A form's answer that names where it stands moves there, off the form's action, before
  // anything below reads the address.
  if (dialog.dataset.address !== undefined) history.replaceState(history.state, "", dialog.dataset.address);
  if (!dialog.contains(document.activeElement))
    (dialog.querySelector("[autofocus]") ??
      dialog.querySelector(".dialog-body :is(input:not([type=hidden]), select, textarea, button, a[href]):not(:disabled)") ??
      dialog.querySelector("a[href], button"))?.focus();
  const close = dialog.dataset.close;
  if (close === undefined) return write(CHAIN, null);
  const from = document.referrer === "" ? null : new URL(document.referrer);
  const came = from !== null && from.origin === location.origin ? from.pathname + from.search : null;
  // A record the release before wrote has no step or length. Its depth orders it, and with no
  // length to compare its next page counts no new entry: a close that falls short keeps going.
  const known = (record) => record && { ...record, step: record.step ?? record.depth, length: record.length ?? history.length };
  let chain = known(history.state?.patchyDialog ?? null);
  // Found in the entry's state: a reload or a step back or forward, not a fresh open.
  const restored = chain !== null;
  if (chain === null) {
    const opener = read(LAST);
    const previous = known(read(CHAIN));
    if (opener !== null && came === opener.page && new URL(opener.to).href.split("#")[0] === location.href.split("#")[0])
      chain = { opener, depth: 1, step: 1 };
    // Drawn again for a submission. That takes a new entry, except in Firefox when the answer
    // redirects to the dialog's own address, which replaces the dialog's entry instead: only a
    // history whose length changed is sure to hold one more.
    else if (previous !== null && came === previous.at)
      chain = { opener: previous.opener, depth: previous.depth + (history.length === previous.length ? 0 : 1), step: previous.step + 1 };
    if (chain !== null) history.replaceState({ ...(history.state ?? {}), patchyDialog: chain }, "");
  }
  // Reached from a page on this site, closing goes back past every entry the dialog took, to
  // that page, so neither closing nor Back revisits a submission; loaded any other way, closing
  // goes to the dialog's own page.
  const leave = () => {
    if (chain !== null) {
      write(RETURN, chain.opener);
      write(CHAIN, null);
      history.go(-chain.depth);
    } else location.assign(new URL(close, location.href).href);
  };
  // A step back from a submission lands on an earlier entry of the same chain, which the later
  // one has left in storage: that closes the dialog too, on to the page that opened it. So does a
  // close that fell short of that page, its depth counted low: a history at its longest takes a
  // new entry without growing. Shown again from the back-forward cache, the page settles the same
  // way.
  const settle = (traversed) => {
    const mine = (opener) => chain !== null && JSON.stringify(opener) === JSON.stringify(chain.opener);
    const later = known(read(CHAIN));
    if (traversed && (mine(read(RETURN)) || (later !== null && later.step > chain?.step && mine(later.opener))))
      return leave();
    write(CHAIN, chain === null ? null : { ...chain, at: here(), length: history.length });
  };
  settle(restored);
  addEventListener("pageshow", (event) => {
    if (event.persisted) settle(true);
  });
  // Captured before a menu or the switcher handles it: Escape closes those first, then the dialog.
  addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (document.querySelector(":popover-open, dialog[open]") !== null) return;
    event.preventDefault();
    leave();
  }, true);
  for (const link of dialog.querySelectorAll("a[href]"))
    if (link.getAttribute("href") === close)
      link.addEventListener("click", (event) => {
        event.preventDefault();
        leave();
      });
})();
`;
