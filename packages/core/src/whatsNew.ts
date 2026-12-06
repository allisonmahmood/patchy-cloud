/**
 * What's new: the changelog behind What's new in the sidebar and `/whats-new`. It ships with the
 * server, so production shows the releases its own commit carries, and a rollback shows the
 * older list. Its New and Improved changes are public too: patchyhq.com reads them from
 * `/whats-new.json`, without the PRs, `through` or behind-the-scenes lines. Every instance shows
 * the list as its deployment does (`shownBy`): without the entries whose needs it doesn't meet.
 *
 * The agent that deploys writes the next release, following AGENTS.md › Deploying. Put it
 * first: `id` one above the newest, `date` today, `through` the full sha of `origin/main`
 * that it was written from. It covers what merged after the previous release's `through`.
 * Never reuse or renumber an id: each person's seen marker compares against it. Set the
 * `patchy` version in `packages/patchy/package.json` and `CURRENT_RELEASE` in
 * `packages/api/src/schemas.ts` to `0.<id>.0`, so CLIs and patch repos installed before this
 * deploy are told to upgrade.
 *
 * Write for a colleague who has never read the code.
 * - One change per thing a person would notice. Combine PRs that make one change, and split
 *   a PR that makes two. Lead with what they can do now or what stopped going wrong, in
 *   everyday words and short sentences.
 * - New: something they could not do before. Improved: something that works better. Fixed:
 *   something that was broken.
 * - Work nobody would notice goes in `behindTheScenes`, a plain sentence per kind of work;
 *   test and tooling churn needs no line at all.
 * - No PR numbers, file paths, jargon, hype, or "bug fixes and improvements". Announce only
 *   what this deploy makes available: nothing behind a flag or waiting on infrastructure.
 * - New and Improved changes reach the website too, so they must read well to anyone.
 * - Give a change or line about what not every instance has its `needs`, the `Deployment`
 *   questions it needs answered yes: `allowsClerk` for anything of Clerk's, such as its sign-in,
 *   emailed invitations, the waitlist or the demo account; `reachesPatchysTeam` for Tell Patchy
 *   and anything else that reaches Patchy's team, such as Ask; `runByPatchy` for what Patchy
 *   operates, such as its servers, the machines that run tools and their capacity, size and
 *   upkeep, or its own site, and for Patchy Cloud's terms; `holdsManyCompanies` for anything
 *   about another company, such as guests, sharing with someone at another company, or starting
 *   or joining a company. An entry that mixes what every instance has with what only some do is
 *   marked whole.
 *
 * `patchChanges` is read by the agent whose refresh moves a patch repo across this release: each
 * way the release can make a patch built before it build or behave differently, such as a
 * stricter type, a new kind of row or a changed error, and what to check. Write for that agent,
 * naming the API. Refresh announces new capabilities already; leave them out. Most releases have
 * none.
 */

import type { Deployment } from "./Deployment.js";

/** New: they could not do it before. Improved: it works better. Fixed: it was broken. */
export type ChangeKind = "New" | "Improved" | "Fixed";

/** A question the deployment answers (`Deployment`), which an entry can need it to answer yes. */
export type Need = keyof Deployment["Service"];

export interface Change {
  readonly kind: ChangeKind;
  /** A short headline in the reader's words. */
  readonly title: string;
  /** A sentence or two: what it means for them, and where to find it if that helps. */
  readonly detail: string;
  /** The merged PRs it describes, for review; readers never see them. */
  readonly prs: ReadonlyArray<number>;
  /** What it needs the deployment to answer yes, when it is about what not every instance has. */
  readonly needs?: ReadonlyArray<Need>;
}

/** A behind-the-scenes line: a sentence, or one with what it needs, as a change's `needs`. */
export type Line = string | { readonly text: string; readonly needs: ReadonlyArray<Need> };

export interface Release {
  /** One above the previous release. A person has seen everything up to their marker's id. */
  readonly id: number;
  /** The day it was written, just before its deploy: `YYYY-MM-DD`. */
  readonly date: string;
  /** The full sha of main it was written from; the next release starts after it. */
  readonly through: string;
  readonly changes: ReadonlyArray<Change>;
  readonly behindTheScenes: ReadonlyArray<Line>;
  /** How it can change a patch built before it, for the agent refreshing that patch's repo. */
  readonly patchChanges: ReadonlyArray<string>;
}

/** Newest first. */
export const releases: ReadonlyArray<Release> = [
  {
    id: 54,
    date: "2026-12-17",
    through: "c8202eaccda7fdba6dce154bb9f97048f58a08cb",
    changes: [
      {
        kind: "New",
        title: "Spot a patch by its icon",
        detail:
          "Every patch now has an icon you can recognize in the sidebar, in search and on its browser tab. Your agent can choose or draw one to match your company's style.",
        prs: [1818]
      },
      {
        kind: "New",
        title: "Choose an icon for everyone",
        detail:
          "Patch owners and admins with access can change the symbol and color in the patch's settings. Your choice survives updates until you reset it.",
        prs: [1818]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 53,
    date: "2026-12-13",
    through: "3f281f81af9447d12acc2a3a82ba0f0475acac01",
    changes: [],
    behindTheScenes: [
      "Patchy can sign the desktop app in through your own browser and give its window a sign-in of its own, ready for the app's next build."
    ],
    patchChanges: []
  },
  {
    id: 52,
    date: "2026-12-12",
    through: "f4756edfcfc0b7c54b249f26c96e92dfaef1a7c5",
    changes: [
      {
        kind: "Improved",
        title: "A tool's first request gets as much time as the next",
        detail:
          "When you or your agent use a tool after a quiet spell, loading it no longer cuts into the time it has to answer. If loading takes too long, Patchy tells you the request didn't run.",
        prs: [1795]
      },
      {
        kind: "Fixed",
        title: "Escape closes the dialog in front of you",
        detail:
          "In tools rebuilt with this release, a page shortcut can no longer stop the browser from closing an open dialog or popover when you press Escape.",
        prs: [1775]
      }
    ],
    behindTheScenes: [
      "Patchy finds the machine running a tool without going back through its history of retired machines.",
      "Work on AI models covered how Patchy checks answers, explains OpenRouter settings and frees a place when a waiting caller leaves. AI models remain switched off."
    ],
    patchChanges: [
      'Tier 2 calls now have 10 seconds after company task admission to prepare the version. A `busy` error with `limitId: "tier2.prepare.deadline"` means the handler never ran. Check timeout handling for this refusal. The query, mutation or action deadline starts once the version is ready and stays fixed across retries.',
      "After rebuilding with `patchy/hotkeys`, check Escape in native dialogs and popovers. Use `onCancel` on a native `<dialog>` or register Escape `within` it. A sequence in progress gets its next key before a shortcut on a nested element.",
      "Check `patchy/hotkeys` shortcuts in text fields. Function keys can fire there by default. Use `whileTyping: false` on page shortcuts to leave editing alone. Bindings with `whileTyping: true` can now take typing keys, and a binding `within` the field itself takes its key regardless of that option. `useHotkeyList` now includes `Mod+/` when the shortcuts sheet is mounted."
    ]
  },
  {
    id: 51,
    date: "2026-12-01",
    through: "8e17e644d557f2b97d777eb1a448a73b794e7888",
    changes: [
      {
        kind: "Fixed",
        title: "Notion shows its own logo",
        detail:
          "Notion connections now show Notion's logo in Settings › Integrations, like the other integrations, instead of a plain N.",
        prs: [1674]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 50,
    date: "2026-12-01",
    through: "71f983ac689d9b1256dfc737f9b3851b7c77caec",
    changes: [
      {
        kind: "New",
        title: "Connect Notion",
        detail:
          "An admin can connect a Notion workspace in Settings › Integrations. Tools can then read the databases, pages and people it shares with Patchy. Once the admin allows writing, they can also add, change, trash and restore database rows.",
        prs: [1621]
      },
      {
        kind: "Improved",
        title: "Replacing a key warns what tools would lose",
        detail:
          "Suppose an admin replaces an Attio key or a Notion token with one that reaches fewer lists, objects or databases. Patchy now names what would be lost and which tools may be affected, and asks before switching. Cancel keeps the current key.",
        prs: [1598, 1621]
      },
      {
        kind: "Improved",
        title: "A failed email or Notion change says whether it went through",
        detail:
          "When a tool's email or Notion change fails, the tool now learns whether nothing happened or whether it may have gone through. That tells it when trying again is safe. A connection's Recent calls shows Unknown when Patchy can't tell.",
        prs: [1594, 1621]
      }
    ],
    behindTheScenes: [
      "Every integration now handles its calls the same way. It checks who's asking, waits its turn, opens its key only when it must, and reports what happened. Adding an integration now takes one entry instead of edits across the codebase.",
      "A tool call that only read and failed is always recorded as Failed."
    ],
    patchChanges: [
      "A failed integration write's error now carries `details.applied`. It's `false` when the write didn't take effect, and `\"unknown\"` when it may have, counting an earlier attempt with the same `idempotencyKey`. Read it before sending a failed Pidgeon `messages.send` or `messages.reply` again. If you send again, use the same `idempotencyKey`.",
      'Patchy\'s own refusals now carry `details.reason`: one of `read_only_action`, `read_only_connection`, `connection_paused`, `connection_removed`, `owner_cannot_use` or `connection_changed`. Their messages changed too. For example, "so nothing was sent" now reads "so this call sent nothing". Branch on `code` and `details.reason`, never on the message.',
      'Suppose Pidgeon answers a send\'s final request with 404 or 409. The send now fails with `details.applied: "unknown"`, because the email may have left. To find out, send the same draft again later with the same `idempotencyKey`.',
      "On a paused IMAP connection, a `getMessages` or `stageAttachment` call that passes a ref from another connection now gets that ref's refusal, not `connection_paused`."
    ]
  },
  {
    id: 49,
    date: "2026-12-01",
    through: "2f74f83d20e79f6826807896c09b7ac1e4e8cd35",
    changes: [
      {
        kind: "New",
        title: "Links to other sites open from a tool",
        detail:
          "Click a link to another site inside a tool or page and Patchy asks before opening it in a new tab. Choose Always for a site and that tool's links to it open straight away; Ask each time, on the note that follows, turns that off. Before, such a link did nothing or left the tool blank.",
        prs: [1667]
      },
      {
        kind: "Improved",
        title: "Builds say when a page tries to open a window",
        detail:
          "When you or your agent publish or preview a tool, Patchy now warns where its page tries to open a new window or send itself to another address from code. Neither works inside a tool, and the warning names what to use instead.",
        prs: [1667]
      }
    ],
    behindTheScenes: [
      "The guide agents follow for the coming AI models work says more about how many of a page's actions run at once. It's still switched off."
    ],
    patchChanges: [
      "A plain click on an `<a href>` or `<area>` to an http(s) address on another origin is now cancelled by Patchy's page script and put to the viewer in Patchy's own dialog, which opens it in a new tab; `target` no longer matters. Before, it did nothing or left the frame blank. A page that handles such a link itself keeps it by cancelling the click on the link, an ancestor or `document`; a cancel from a listener on `window` comes after Patchy's, so Patchy still asks. For a button, use the client's `openLink(url)` instead of `window.open`, which still returns `null`.",
      "Builds now warn, as `<file>:<line>: …`, where the company's page source calls `window.open(...)` or navigates with `location` (`location.assign`, `window.location.replace`, or assigning `location` or `location.href`). They are warnings in `patchy publish`'s `warnings`, `dev.log` and `patchy validate`, never refusals; replace each with a link, `openLink(url)` or `route.set(path)`."
    ]
  },
  {
    id: 48,
    date: "2026-11-30",
    through: "f915af4f8deee072e116550d6411353af1e83922",
    changes: [],
    behindTheScenes: [
      "Tools' server code runs on a newer version of its engine, which clears memory before a busy tool reaches its limit. Patchy's own libraries, Node and Bun moved to their latest releases.",
      {
        text: "Signing in is stricter about which tokens count as a session.",
        needs: ["allowsClerk"]
      },
      "The coming AI models work grew: an admin page for model providers and roles, key checks and usage, more providers and real model calls while building a tool. It's still switched off."
    ],
    patchChanges: [
      "Tier 2 repos move to workerd 1.20261128.1 (V8 15.9) at refresh. The wire version, compatibility date and flags are unchanged; run the handlers once in `pnpm patchy dev` after refreshing.",
      "A tier 2 process's JavaScript heap is now capped at about 320 MiB of live objects, 192 MiB below the 512 MiB process limit. A handler that held more than that at once, which could finish before, now ends as out of memory; read rows in pages or files in parts instead of holding them whole. Churning many large ArrayBuffers also costs more CPU on this engine, so check such handlers against their deadlines."
    ]
  },
  {
    id: 47,
    date: "2026-11-28",
    through: "6742dc629b5fee5b905bbce015c1ba2aef3eb025",
    changes: [
      {
        kind: "New",
        title: "Sign in with Google",
        detail:
          "Choose Continue with Google on the sign-in page instead of waiting for an emailed code. It opens the same account, as long as your Google account uses the email you joined Patchy with. Email codes still work.",
        prs: [1572],
        needs: ["allowsClerk"]
      }
    ],
    behindTheScenes: [
      {
        text: "Patchy can now run a one-person company's tools on a smaller machine, and release it sooner once nobody is using them.",
        needs: ["runByPatchy"]
      }
    ],
    patchChanges: []
  },
  {
    id: 46,
    date: "2026-11-27",
    through: "5f316063a0904ae31ac419721ada30a2d5f78355",
    changes: [
      {
        kind: "Improved",
        title: "Home leads with tools",
        detail:
          "Home now lists every tool A–Z under Tools, with your recent pages in a narrow list beside them, or under them on a phone. Every page is still on All patches, in search and in the switcher.",
        prs: [1540]
      },
      {
        kind: "Improved",
        title: "Sort All patches by when you opened them",
        detail:
          "Click a heading on All patches to sort by name, by when you last opened each patch, by when it was updated or by visits. The new Opened column shows when you last opened each one, and your choice stays while you filter, search and page through the list.",
        prs: [1542]
      },
      {
        kind: "Improved",
        title: "Tools can build on each other's data",
        detail:
          "A tool can now read the tables and files of your company's other patches without their owners changing anything. It only reads: no tool can change another's data, nothing leaves your company, and each person still sees only what they can open. A builder can keep a tool's data to itself.",
        prs: [1282]
      },
      {
        kind: "Improved",
        title: "Patchy works in Safari",
        detail:
          "Safari on a Mac is now supported, beside Chrome, Firefox and the browsers built on Chrome.",
        prs: [1505]
      },
      {
        kind: "Fixed",
        title: "A busy tool no longer fails all at once",
        detail:
          "A tool waiting on many things at once could be stopped as if it had hung, failing everything running in it. It keeps running now.",
        prs: [1533, 1541]
      },
      {
        kind: "Fixed",
        title: "No more skill approval notice in tool repos",
        detail:
          "Installing a tool's repo printed “Agent skills awaiting approval: patchy” and asked you to run pnpm approve, though there was nothing to approve. Once your agent refreshes the repo, it stops asking.",
        prs: [1452]
      }
    ],
    behindTheScenes: [
      "Patchy now stores AI model providers and roles, and can call a model for a tool, ahead of tools using AI models on the company's own key. It's switched off for now.",
      {
        text: "When several companies open their tools at once, Patchy now starts machines for all of them together instead of a few at a time.",
        needs: ["runByPatchy"]
      },
      "Pages can reach only the operations meant for them, and every form refuses a submission far larger than it could need.",
      "Tools' server code runs on a newer version of its engine, and Patchy's own libraries moved to their latest releases.",
      {
        text: "Patchy records how long each tool waits for its machine, and warns when there's no room left for spare machines.",
        needs: ["runByPatchy"]
      }
    ],
    patchChanges: [
      "Every table and file store is now shared, read-only, with the company's other tier 2 patches unless its definition says `shared: false`, and publish shares any the repo defines without it. Tables and stores provisioned before this release are shared too. If this patch's handlers filter a table's rows by viewer, such as per-person notes, add `{ shared: false }` to its definition (`table(\"…\", { … }, { shared: false })` or `files(description, { shared: false })`) and publish; while another live patch reads it, publish refuses with `has_dependants` unless forced.",
      "In pages on `patchy/preact` or the generated client, Option+Tab and Option+Shift+Tab in Safari and Chromium on a desktop Mac now wrap inside a plain modal `<dialog>` as Tab does, instead of leaving it for Patchy's page. With Safari's “Press Tab to highlight each item” or macOS's Keyboard navigation turned on, Tab can still leave past a control the browser skips.",
      "Tier 2 repos move to workerd 1.20261112.1 (V8 15.8) at refresh. The wire version, compatibility date and flags are unchanged; run the handlers once in `pnpm patchy dev` after refreshing."
    ]
  },
  {
    id: 45,
    date: "2026-11-18",
    through: "e31eaab99867af1fe45d68b912bc394dda0399a5",
    changes: [
      {
        kind: "Improved",
        title: "Pidgeon works on its new platform",
        detail:
          "Pidgeon moved to a new platform, and its old one stops on 22 November. To connect an inbox, an admin pastes a key from Pidgeon's dashboard, types the inbox's address and chooses Read or Read and send. A Pidgeon key reaches every inbox in its account, so Patchy keeps each connection to the one inbox you typed. An email a patch sends still goes once, even when it asks twice.",
        prs: [1458]
      }
    ],
    behindTheScenes: [
      "Pidgeon connections made before this release are removed, since they can't work on Pidgeon's new platform."
    ],
    patchChanges: [
      "Pidgeon's contract follows Pidgeon's new API. threads.list takes folder and labelId, and a thread drops from, preview and hasAttachments for folder, labels and unreadCount. messages.search requires text, 1 to 200 characters, and its from, to, labelId, hasAttachment and folder filters are gone. attachments.text is removed. messages.get drops delivery, and a held message answers not_found. messages.reply and messages.send answer { status: \"sent\" | \"held\", messageId, threadId, replayed }, with no rejected, test or pending_approval. idempotency_conflict gains reason unconfirmed: Patchy can't tell whether the email left, and doesn't send it again. Check every Pidgeon call against the patchy-pidgeon skill, and drop what the patch read from the removed fields."
    ]
  },
  {
    id: 44,
    date: "2026-11-15",
    through: "b653816089b808ff28989e6fd179a43bdfa48810",
    changes: [
      {
        kind: "New",
        title: "Connect GitHub",
        detail:
          "Admins can connect GitHub in Settings › Integrations: sign in to GitHub, then tick the repositories to connect. Patches built with the connection can show workflow runs, which job failed and the end of its log, and pull requests with their checks and reviews. Patchy only reads: nothing a patch does can change anything on GitHub.",
        prs: [1448, 1451]
      },
      {
        kind: "New",
        title: "Pin patches to your sidebar",
        detail:
          "Pin a page or a tool from its menu, on Home, All patches or the patch's own page, and it stays in your sidebar wherever you are. Pins are yours alone. On a phone they're in Menu.",
        prs: [1437]
      },
      {
        kind: "Improved",
        title: "Patchy works in Firefox",
        detail:
          "Firefox on a computer is now supported, beside Chrome and the browsers built on it.",
        prs: [1427]
      },
      {
        kind: "Improved",
        title: "Your agent's Patchy skill keeps up",
        detail:
          "When your agent refreshes a patch's repo, it now also updates the Patchy CLI and skill installed on that computer, so it stops working from old instructions.",
        prs: [1446]
      },
      {
        kind: "Fixed",
        title: "Dialogs close in Firefox",
        detail:
          "In Firefox, a dialog such as Share stayed open once you had submitted its form: Done, Close and Escape did nothing. It closes now.",
        prs: [1427]
      },
      {
        kind: "Fixed",
        title: "Publishing a tool no longer fails by chance",
        detail:
          "Publishing a tool could now and then be refused with “Invalid server manifest: inspection.” when nothing was wrong with it. That no longer happens.",
        prs: [1444]
      }
    ],
    behindTheScenes: [
      "Agents starting a new tool now read what each tier means before they pick one."
    ],
    patchChanges: []
  },
  {
    id: 43,
    date: "2026-11-13",
    through: "1cbd39f8dc59842cbb773feb5ac368e0bacfd98f",
    changes: [
      {
        kind: "New",
        title: "Teams",
        detail:
          "Admins can now make teams in Settings › Teams and tick people in or out of each. Before anything is saved, Patchy shows who gains or loses what. Everyone can see every team and who's on it.",
        prs: [1417]
      },
      {
        kind: "New",
        title: "Share a patch with just your team",
        detail:
          "A patch can now be open to one or more teams instead of the whole company. Only people on those teams can find or open it, and anyone taken off a team loses it straight away. Pick the teams in the Share dialog, or ask your agent to share it with a team.",
        prs: [1417]
      },
      {
        kind: "New",
        title: "Choose who builds with a connection",
        detail:
          "Admins can limit a connection to some teams, so only people on them can build patches with it. Everyone a patch is shared with can still use it through that patch.",
        prs: [1417]
      },
      {
        kind: "Improved",
        title: "Admins look after every patch without opening it",
        detail:
          "Admins can change any patch's owner and who can open it, without seeing what's inside. If an owner loses access to their own patch, it shows under Needs attention so an admin can hand it on. A patch's owner sees every change someone else made to who can open it.",
        prs: [1417]
      }
    ],
    behindTheScenes: [
      "Agents and CLIs installed before today keep working, and are asked to update before they change who can open a team's patch."
    ],
    patchChanges: [
      "A patch that reads another patch's shared tables or stores now fails those reads for some viewers once that source is open only to teams they aren't on: they get `access_denied` while everyone else keeps working, and publish and share warn about it. A connection limited to teams stops working for a patch once its owner is on none of them. Keep the shell's notice for `access_denied` instead of rendering an empty table. In `pnpm patchy dev`, the colleague is on none of your teams, so the failure shows locally."
    ]
  },
  {
    id: 42,
    date: "2026-11-12",
    through: "1cd6d12404a67f7954bbe80583b22847431a6f70",
    changes: [
      {
        kind: "New",
        title: "Tell Patchy what it's missing",
        detail:
          "Tell Patchy, at the foot of the sidebar, sends Patchy's team a request for something Patchy can't do yet, or feedback on something it got wrong. A request shows similar ones already asked for and where each stands. What you sent lists everything you and your agents sent, and you can take any of it back. Your agents can send them too, from the CLI or through Patchy's connection for agents.",
        prs: [1217, 1218, 1219, 1227, 1228],
        needs: ["reachesPatchysTeam"]
      },
      {
        kind: "New",
        title: "Turn off single-key shortcuts",
        detail:
          "If speech input or a stray key keeps setting off a patch's one-letter shortcuts, turn them off from a patch's shortcuts sheet or the account menu. Shortcuts with ⌘, Ctrl or a named key keep working. A patch built before today says its shortcuts still work until it's rebuilt.",
        prs: [1276, 1279, 1301]
      },
      {
        kind: "Fixed",
        title: "Typing reaches the patch again",
        detail:
          "In Firefox, pressing one of Patchy's own buttons around a patch with the keyboard, such as Not now on the new-version bar or Download on a download card, no longer leaves your typing going nowhere. The same goes for the moment a patch opens in desktop Chrome.",
        prs: [1407, 1412]
      },
      {
        kind: "Fixed",
        title: "Dialogs in patches keep your place",
        detail:
          "In a rebuilt patch, Tab stays inside an open dialog instead of wandering out to Patchy's or the browser's controls, and dragging while you select text in the shortcuts sheet no longer closes it.",
        prs: [1420, 1255]
      }
    ],
    behindTheScenes: [
      "Agents building patches now read plainer facts about forms, errors, tool arguments, list order, dialogs and checking their page in a browser.",
      "Patchy now stores teams and who a patch or connection is for, ahead of teams arriving. Nothing is open to a team yet."
    ],
    patchChanges: [
      "patchy/hotkeys: Mod+/ always opens a mounted `HotkeySheet`, ahead of every other hotkey, and its `hotkey` prop replaces only `?`, so a page's own `Mod+/` hotkey, `within` an element or not, never fires while a sheet is mounted: move it to another chord. `client.close()` no longer closes the page's connection to Patchy: it stops that client's subscriptions and refuses its later calls, a call already sent settles with its own outcome, and a client made afterwards works.",
      "patchy/hotkeys: a viewer can now turn single-key shortcuts off. Then a page-wide hotkey whose every step types a character, such as `A`, `G H` or `?`, fires nothing, while chords, named keys and hotkeys `within` an element still fire. Label those commands so the sheet keeps them as buttons, and write a key that belongs to one part of the page `within` it. `window.name` carries the setting and is Patchy's: don't set it.",
      "In pages on `patchy/preact` or the generated client, Tab now wraps inside a plain modal `<dialog>` opened with `showModal()`: from its last control to its first, and Shift+Tab from its first to its last; a plain dialog with no controls keeps focus. A plain dialog holds only ordinary containers and text with buttons, links, selects, checkboxes, summaries, one-line inputs and elements with `tabindex=\"0\"`. A richer dialog, such as one with a textarea, radio, date input, frame, popover, custom element, scrolling region or positive `tabindex`, keeps the browser's own Tab, and so does every dialog while a popover is open anywhere in the page. A patch's own Tab wrapping for a plain dialog can come out."
    ]
  },
  {
    id: 41,
    date: "2026-11-11",
    through: "a25a9c53dfc767851a4e5e560299d9d33bff5291",
    changes: [
      {
        kind: "Improved",
        title: "Patchy has a new look",
        detail:
          "Every Patchy page has been redesigned to read as one: one typeface with bold titles, buttons and dialogs that look and behave the same everywhere, and the squared paper from sign-in behind the whole app. Signing in, logging in a computer and approving an app match the rest of Patchy too. Your patches look exactly as they did.",
        prs: [1332, 1336, 1338, 1343, 1353, 1354, 1369, 1372]
      },
      {
        kind: "New",
        title: "Accept updated terms once",
        detail:
          "When Patchy's terms or privacy notice change, you're asked once, on your next page in a browser, to accept them or sign out. Agents, the CLI and connected apps are never interrupted.",
        prs: [1204],
        needs: ["runByPatchy"]
      },
      {
        kind: "Improved",
        title: "Settings holds People, Integrations and Agent access",
        detail:
          "The sidebar is now Home, All patches, Your agents and Settings, with New patch under the search. Settings opens on People, with Integrations and Agent access beside it. Old links and bookmarks still take you to the right page. On a phone, the sidebar folds into a bar at the top with a Menu.",
        prs: [1334, 1341]
      },
      {
        kind: "Improved",
        title: "Home starts with what needs you",
        detail:
          "When something is wrong, Home now says so first: your tools that failed in the last day, an app or computer whose access ended, with Reconnect, and for admins a connection that needs fixing, with the button that fixes it. Below that come the patches you use most, your own with Share on each, and your colleagues'.",
        prs: [1344, 1353]
      },
      {
        kind: "New",
        title: "A blue dot marks patches you haven't opened",
        detail:
          "Like unread mail, a blue dot after a patch's name marks a colleague's patch you've never opened, and a patch shared with you that you haven't opened yet. Opening it clears the dot.",
        prs: [1370]
      },
      {
        kind: "Improved",
        title: "A patch's page has one header and tabs",
        detail:
          "A patch's page keeps the same header on every tab, with Share and Open at the top. Its log groups calls by day and filters by what happened, and Retire, Delete, Restore, Reassign and going back to an earlier version each ask in a dialog first.",
        prs: [1345]
      },
      {
        kind: "Improved",
        title: "Search lands on All patches",
        detail:
          "Searching from the sidebar now shows its results on All patches, which filters by kind, shows each tool's failures in the last day (or that nobody called it) and has Share on the patches you own. The Share dialog is clearer, and See their patches on People lists exactly that person's patches.",
        prs: [1346, 1353]
      },
      {
        kind: "Improved",
        title: "Inviting and deactivating people is clearer",
        detail:
          "Invite people opens over the list, and People filters by admins, invites and guests. Deactivating someone walks you through what happens to their patches: keep them live, retire some or retire them all. Agent access is a single switch that says who turned it on.",
        prs: [1349],
        needs: ["holdsManyCompanies"]
      },
      {
        kind: "Improved",
        title: "Your agents shows what's connected",
        detail:
          "Your agents now says whether agent access is on, lists your apps and computers with when each was last used, and warns when one is about to expire. Connecting an app or adding a computer is a few numbered steps, and Disconnect replaces Revoke.",
        prs: [1352]
      },
      {
        kind: "Improved",
        title: "Integrations use plain words",
        detail:
          "Each connection has its own page with tabs, like a patch. Pause and Resume keep its credentials, Disconnect forgets them and says which patch still uses it, and Replace key swaps them. Connecting any integration now follows the same steps.",
        prs: [1347, 1351]
      },
      {
        kind: "Improved",
        title: "Agents and integrations show their own logos",
        detail:
          "Claude, ChatGPT, Codex, Cursor, Postgres, PostHog, Attio and Pidgeon now show their own logos instead of letters, and a Gmail mailbox shows Gmail's.",
        prs: [1371]
      },
      {
        kind: "Improved",
        title: "What's new goes by month",
        detail:
          "What's new has a page for each month, with each change on one line that opens to its detail and a link you can share. Changes you haven't seen yet start open.",
        prs: [1350]
      },
      {
        kind: "Fixed",
        title: "⌘⇧K works on your company's public patches",
        detail:
          "Signed in, you can now leave one of your company's public patches with ⌘⇧K, as you can any other patch.",
        prs: [1339]
      },
      {
        kind: "Fixed",
        title: "Saving works after a patch stops being public",
        detail:
          "If a patch was made public and then switched back to your company, a copy of the public page your browser kept could open with every save failing. Your browser no longer keeps a public page for you, and a kept copy now reloads into the company page.",
        prs: [1339, 1375]
      }
    ],
    behindTheScenes: [
      "Every Patchy page is now built from one shared set of parts, and a check stops a new page from styling itself.",
      "Agents building a patch now know that a page opened while it was public needs a reload once it's company-only again, and that retries should wait and then stop."
    ],
    patchChanges: [
      "A public page that starts after its patch went back to company-only now reloads itself into the company page, instead of running with every data call refused `principal_changed`. Check that the patch's retries of a failed call wait before each try and stop when the same refusal comes back, as the project loop skill now says."
    ]
  },
  {
    id: 40,
    date: "2026-11-08",
    through: "08e1fd9e2dc8d1786f5f9d4fee3c009add22d564",
    changes: [
      {
        kind: "New",
        title: "Jump anywhere with ⌘⇧K",
        detail:
          "Press ⌘⇧K (Ctrl+Shift+K away from a Mac) on any Patchy page, even inside a patch or while you're typing, to open Go to…. The patch you were last in is already picked, so ⌘⇧K then Enter flips straight back to it. Type a few letters to find any of your company's patches, the ones shared with you, or a page like People or Integrations, and press Enter to go. Escape, or ⌘⇧K again, closes it and puts your cursor back where it was.",
        prs: [1294, 1298, 1304, 1307]
      },
      {
        kind: "Improved",
        title: "Your usual stays yours",
        detail:
          "Opening a patch again within 10 minutes no longer counts as another visit, so flipping between two patches doesn't push the tools you use most out of Your usual on Home.",
        prs: [1295]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      "Mod+Shift+K (⌘⇧K on a Mac, Ctrl+Shift+K elsewhere) no longer reaches patch code: Patchy claims it in every patch for its switcher. `patchy/hotkeys` already refused it; a patch that listened for it with its own `keydown` handler should move that action to another key.",
      "Patchy now serves one small script first in every patch document's `<head>`, ahead of the patch's own code. The stored file and its digest are unchanged; a patch that assumes its own script is the document's first should not."
    ]
  },
  {
    id: 39,
    date: "2026-11-07",
    through: "17b1ad85f33fc61509342500b24ee9dd97dc650b",
    changes: [
      {
        kind: "New",
        title: "Patches can read a company mailbox",
        detail:
          "If your company's mail is on an ordinary email host, an admin can connect a mailbox from Integrations with its server, username and password. Patchy checks it before saving and says what's missing if it can't connect. Patches can then list its folders, bring in mail from a date and carry on where they left off, search it, and read messages as text. Patchy only reads: it never sends, moves or deletes mail, or marks it as read.",
        prs: [1266, 1262]
      },
      {
        kind: "New",
        title: "Patches can keep email attachments",
        detail:
          "A patch can save the files attached to a message into its own files, exactly as they were sent, up to 20 MB each. Bigger attachments are listed by name and size instead.",
        prs: [1264]
      },
      {
        kind: "Improved",
        title: "Recent calls fit a connection's page",
        detail:
          "On a connection's page in Integrations, recent calls now span the page so every column shows, and each kind of connection says in its own words what its calls record.",
        prs: [1266]
      }
    ],
    behindTheScenes: [
      "When a mail server turns down a mailbox's password, Patchy pauses that connection after one try and stops logging in until an admin fixes it, so a wrong password can't get Patchy blocked by the mail host."
    ],
    patchChanges: []
  },
  {
    id: 38,
    date: "2026-11-05",
    through: "1d59c40877c532357904972954c18a35f05d762a",
    changes: [],
    behindTheScenes: [
      {
        text: "Patchy can now give a prospect a link that lets one person on their team skip the waitlist, for someone whose email nobody knows yet.",
        needs: ["allowsClerk"]
      }
    ],
    patchChanges: []
  },
  {
    id: 37,
    date: "2026-11-04",
    through: "dc89c7008196471b9e1c6bf51d2ef3ea7858088b",
    changes: [],
    behindTheScenes: [
      {
        text: "Patchy can now give reviewers a sign-in link to a demo account, for people nobody can invite by email.",
        needs: ["allowsClerk"]
      }
    ],
    patchChanges: []
  },
  {
    id: 36,
    date: "2026-11-04",
    through: "1acc968501baa46c16fb699a34cbb3fc303751b3",
    changes: [
      {
        kind: "Improved",
        title: "Shortcuts work where you use them",
        detail:
          "A shortcut can now belong to one part of a patch, such as the arrow keys in a list or Enter in a title field, and the one closest to where you are wins, so Escape in an editor cancels the edit instead of closing the dialog around it. Typing in a text box always types: Ctrl+A selects your text and Backspace deletes it, whatever shortcuts the patch has. Your agent picks this up the next time it refreshes the patch.",
        prs: [1231]
      },
      {
        kind: "Improved",
        title: "The shortcuts sheet shows what works where you are",
        detail:
          "In a patch with a shortcuts sheet, press ? to see the shortcuts that work where you are, or Ctrl+/ (⌘/ on a Mac), which works inside dialogs and while you type. Click a shortcut to run it. The sheet can also open from a patch's own menu, opens in view on a narrow screen, and keeps your company's look whatever the page's own styles. Away from a Mac it spells keys out, such as Ctrl+Enter. Your agent picks this up the next time it refreshes the patch.",
        prs: [1231, 1181, 1178, 1180, 1177]
      },
      {
        kind: "Fixed",
        title: "Keys pressed while a patch opens reach it",
        detail:
          "A key pressed after a patch appeared but before its last images or fonts arrived went nowhere. The patch now gets it.",
        prs: [1183]
      },
      {
        kind: "Fixed",
        title: "Pages styled with Tailwind 4 publish",
        detail:
          "Publishing refused every page styled with version 4 of Tailwind CSS, a common way to style pages, saying it couldn't inspect the page. Those pages publish now, and a company look with the same kind of style rule saves too.",
        prs: [1191]
      },
      {
        kind: "Fixed",
        title: "An old copy of a patch no longer replaces newer work",
        detail:
          "A copy of a patch last published before Patchy recorded versions used to publish over whatever was live, even newer work. It now stops first. Your agent can pull the newest version, or publish once more after you agree to replace what's live, and from then on it publishes as before.",
        prs: [1179]
      },
      {
        kind: "Improved",
        title: "Your agent can check a publish before sending it",
        detail:
          "Ask your agent to check a patch before it publishes, and it sees what publishing would refuse and how much of Patchy's size limit the patch's files use, folder by folder, without building or sending anything. Publishing also warns when a patch gets close to the limit.",
        prs: [1188]
      },
      {
        kind: "Improved",
        title: "Your agent hears what changed when it updates a patch",
        detail:
          "When your agent brings an older patch up to date with Patchy, it's told each change since then that could make the patch build or behave differently and what to check, including when the patch needs a newer version of TypeScript.",
        prs: [1186, 1185]
      },
      {
        kind: "Fixed",
        title: "Your agent stops chasing false alarms",
        detail:
          "Adding a package to a patch with server code no longer reports a failure after it worked. Switching between commands no longer leaves a changed file to tidy up, and your agent hears that a patch's description changed only when someone really changed it. A copied patch also says how to start its local preview fresh.",
        prs: [1176, 1174, 1175]
      }
    ],
    behindTheScenes: [
      "Agents get fuller instructions for keyboard shortcuts, so they reach for Patchy's shortcuts instead of writing their own.",
      "Patches with many keyboard shortcuts do less work each time they redraw."
    ],
    patchChanges: [
      "patchy/hotkeys: a text field now keeps every key that types, composes or edits text, whatever `whileTyping` says, so a `whileTyping: true` single key, Shift or Alt chord no longer fires in one, and neither does Mod with A, C, X, V, Z or Y, or Backspace, Delete, the arrows, Home and End with any modifier; other Mod chords and Escape still fire. A key the page already handled with `preventDefault()`, such as a form's own Enter, fires no hotkey and steps no sequence. `HotkeySheet` also opens with Mod+/, inside dialogs too, lists only the commands where focus was, and runs them: check that the page doesn't bind `Mod+/` itself and mounts one `HotkeySheet`, and that CSS restyling `.hotkey-row` still fits rows whose label and keycaps sit inside a button.",
      "patchy/hotkeys: `HotkeySheet`'s dialog renders in `document.body`, not where the sheet is mounted, and the page's rules made only of element names, such as `kbd` or `button`, no longer reach it or its `?` button, so restyle it through the `hotkey-*` classes alone. Its own row lists after the page's hotkeys, under General unless its `group` prop names another. `formatHotkey` and `hotkeyKeys` take only valid hotkey literals, so a misspelt one such as `Mod+Entr` fails typecheck, and away from a Mac they show Delete, Backspace, Enter, Space and Tab as words.",
      "Publish refuses a repo bound to a patch with no `version` in patchy.json, last published by a CLI from before versions were recorded, with unknown_base_version: pull a fresh copy with `patchy pull`, or publish once with `--allow-behind` after the person agrees to replace what's live."
    ]
  },
  {
    id: 35,
    date: "2026-11-04",
    through: "dd0e2ecc3d9079c7e188b21ba2d65800514e1aed",
    changes: [
      {
        kind: "Fixed",
        title: "Keyboard shortcuts in patches do what they say",
        detail:
          "A shortcut meant to fire once per press, such as approving a record, no longer fires again while you hold the key. Shortcuts wait while you type in a language that builds characters as you go, such as Japanese, so Escape cancels the word instead of closing the dialog. Shortcuts on symbol keys such as + work on every keyboard. Your agent picks this up the next time it refreshes the patch.",
        prs: [1152]
      },
      {
        kind: "Improved",
        title: "Agents keep shared totals exact",
        detail:
          "Ask your agent for a count or total that several people change at once, such as a team's running tally of cheers, and it keeps the total so nobody's change is lost and the page stays quick. Your agent picks this up the next time it starts or refreshes a patch.",
        prs: [1184]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      'patchy/hotkeys: a repeat: false hotkey fires once per physical press, even when its component remounts while the key is held, and no hotkey fires while an input method composes text, its Escape, Enter and arrow keys included. A symbol is written as the character it types, "+" and "Mod++" included: a hotkey written "Shift+=" or with Shift on another symbol fires only from that key\'s US position, so write the character instead.'
    ]
  },
  {
    id: 34,
    date: "2026-11-01",
    through: "e5334caefd847de4c5ad7e5b7e61b0cea0e7b149",
    changes: [],
    behindTheScenes: [
      "Patchy's servers moved to a faster JavaScript runtime, Bun, so each one uses less memory and handles more requests."
    ],
    patchChanges: []
  },
  {
    id: 33,
    date: "2026-11-01",
    through: "d5a7862940822475a089a147659fc4718dc47c20",
    changes: [
      {
        kind: "New",
        title: "Patches can have keyboard shortcuts",
        detail:
          "Ask your agent for shortcuts, such as Ctrl+K (⌘K on a Mac) to search or G then H to go home, and the patch responds to them as soon as it opens. A patch can also list its shortcuts, in your company's look, for you to open with ?. Your agent picks this up the next time it refreshes the patch.",
        prs: [1098, 1107]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 32,
    date: "2026-11-01",
    through: "58d94b3050a2704b00a1fc92b6e9698e5b47f267",
    changes: [
      {
        kind: "Fixed",
        title: "A patch takes the keyboard as soon as it opens",
        detail:
          "Open a patch and its keyboard shortcuts work straight away, and a page scrolls with Space or Page Down, without clicking into it first.",
        prs: [1097]
      },
      {
        kind: "Improved",
        title: "Agents give a patch pages of its own",
        detail:
          "Ask your agent for a patch with separate views, such as one page per deal, and each view gets its own address under the patch. You can bookmark it and share it, and back and forward work. Your agent picks this up the next time it refreshes the patch.",
        prs: [1095]
      },
      {
        kind: "Fixed",
        title: "Pidgeon's hold on a new message is explained",
        detail:
          "Pidgeon holds back a new message to someone the address has just written to, while replies always go. A patch that hits that hold is now told that nothing was sent and to reply in the conversation, instead of being told to wait and try again.",
        prs: [1139]
      }
    ],
    behindTheScenes: [
      "Refreshing a patch repo and starting a local preview keep working when the repo holds a skill this release doesn't ship, so a rollback can't break them."
    ],
    patchChanges: [
      "A Pidgeon send held by the recipient cooldown, a new message to someone the address wrote to recently, fails with source_rate_limited and details.limit recipient_cooldown: nothing was sent, and sending again soon is held too, so reply in the conversation instead."
    ]
  },
  {
    id: 31,
    date: "2026-10-31",
    through: "5888411ffba9cbeaab212583c466f23412a3b0d7",
    changes: [
      {
        kind: "New",
        title: "Share a patch with someone at another company",
        detail:
          "Choose Share… in a patch's menu and add someone at another company by email, as long as they have a Patchy account. They're in at once, find it under Shared with you on their Home, and use it as themselves. They can also be picked wherever the patch asks for a person. On a patch that runs code on Patchy, they reach only the parts its builder opened to guests. Whether the patch is open to your company or to anyone on the internet is set in the same dialog now, and your agent can share too.",
        prs: [1108, 1110, 1113, 1114],
        needs: ["holdsManyCompanies"]
      },
      {
        kind: "New",
        title: "See your company's guests in People",
        detail:
          "People has a Guests tab listing everyone outside your company that your patches are shared with. Open a guest to see which patches they have, and who shared each one and when. An admin can remove a guest from all of them at once.",
        prs: [1115],
        needs: ["holdsManyCompanies"]
      },
      {
        kind: "New",
        title: "Keep a connection away from guests",
        detail:
          "Connections let guests through until an admin blocks guests on the connection's page. Guests then can't use the patches that rely on it until the block comes off, and the patch's owner sees why on its card.",
        prs: [1112],
        needs: ["holdsManyCompanies"]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      "The member directory includes the patch's guests, people at another company it's shared with: list, search, get, pickers and member columns can return them, with guest: true and never admin. Code that counts every member as company staff should check guest, and a handler result schema that lists a member's fields needs guest too."
    ]
  },
  {
    id: 30,
    date: "2026-10-31",
    through: "e3d50f042c177121b4c2338ef7350d3b9a49ccca",
    changes: [
      {
        kind: "Improved",
        title: "Patches move to Preact 11",
        detail:
          "Patches now build on Preact 11, and each page comes out a little smaller. An existing patch moves over the next time you publish it, and your agent may need to fix a few type errors first; publishing tells it where to look. Your published patches keep working the whole time.",
        prs: [975]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      "Pages build on Preact 11, whose types are stricter, so publish's typecheck can fail where it passed before. Attribute and event types such as HTMLAttributes, TargetedEvent and CSSProperties come from patchy/preact, no longer from its JSX namespace."
    ]
  },
  {
    id: 29,
    date: "2026-10-31",
    through: "5eeb1545ae83dacab543aa9e06e6bb2a107b4bb3",
    changes: [
      {
        kind: "New",
        title: "Pick up a patch someone else built",
        detail:
          "Your agent can now pull a copy of any patch you can open, with the files it was published from, ready to change and run. A patch handed to you, or a new laptop, no longer means starting over. Files kept out of git and .env files stay on the computer they came from. A patch built in a repo before today can be pulled once its owner publishes it again.",
        prs: [1003]
      },
      {
        kind: "Improved",
        title: "Publishing won't replace newer work",
        detail:
          "If someone published a newer version after your copy was made, publishing now stops and says so instead of replacing it. Your agent can pull the newest version and make the change there, or publish anyway when replacing it is what you meant.",
        prs: [1004]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 28,
    date: "2026-10-30",
    through: "ebbc21598f7821ceeef12f64fc46213a4bcb93cd",
    changes: [],
    behindTheScenes: [
      "Patchy can now keep the files of the repo each version was published from, the groundwork for pulling a patch back down to work on it."
    ],
    patchChanges: []
  },
  {
    id: 27,
    date: "2026-10-30",
    through: "d285816c49b771baebb3c6528e245c7e70690d0a",
    changes: [
      {
        kind: "Fixed",
        title: "Your agent gets just the error when it mistypes a command",
        detail:
          "When your agent got an option wrong in a patchy command, patchy used to answer with a page of help as well as the error, which the agent could mistake for a result. Now it answers with just the error, naming the option to fix.",
        prs: [1073]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 26,
    date: "2026-10-30",
    through: "eabf2e6404258c03b7f1b4e43c067b98dd95cea5",
    changes: [],
    behindTheScenes: [
      "Older pages published from a single HTML file now run the same way as new ones, so Patchy has one kind of page instead of two."
    ],
    patchChanges: []
  },
  {
    id: 25,
    date: "2026-10-29",
    through: "18b39ae57bd98a8091bfdea23b6a76f84404e145",
    changes: [
      {
        kind: "New",
        title: "Pages published from one HTML file can run script",
        detail:
          "A page your agent publishes from a single HTML file can now run its own script, so it can sort a table, switch tabs or draw a chart, and it can be up to 10 MiB. It still has to carry everything it shows: an image, font or stylesheet loaded from another address is refused at publish and named, so put it in the file instead, for example as a data: URL.",
        prs: [1045]
      },
      {
        kind: "Improved",
        title: "Pages and Tools sort by what a patch runs",
        detail:
          "On Home and All patches, a patch that runs only in your browser is now listed under Pages, and a patch with its own server code is listed under Tools.",
        prs: [1045]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      "Tier 0 is gone: a repo still at tier 0 is refused until patchy.config.ts says tier: 1 and refresh runs."
    ]
  },
  {
    id: 24,
    date: "2026-10-29",
    through: "9ee90e3a5d5aaa286fda468c550d1e6f154e1875",
    changes: [
      {
        kind: "Improved",
        title: "Company data goes through a patch's own rules",
        detail:
          "A patch that reads a company connection such as Postgres, PostHog, Pidgeon or Attio, another patch's shared data, or the member directory now does it from its server code, where the patch's rules hold and nobody viewing it can go around them. A patch that runs only in the browser reaches its own tables and files. One that already read any of these stops getting that data until it moves to server code, and Patchy tells your agent what to change.",
        prs: [1047]
      },
      {
        kind: "Fixed",
        title: "Plain pages no longer say they could not start",
        detail:
          "A page that doesn't use Patchy's code, such as hand-written HTML in a patch repo, was covered by \"This patch could not start\" after ten seconds. It now just shows.",
        prs: [1044]
      }
    ],
    behindTheScenes: [],
    patchChanges: [
      "A tier 1 page reaches only its own tables and files. Company connections, other patches' shared tables and stores, the member directory and member columns are tier 2's, reached from server handlers; refresh, dev and publish refuse a tier 1 repo that declares any of them with tier_mismatch."
    ]
  },
  {
    id: 23,
    date: "2026-10-29",
    through: "ed80fc7df41fb4f8c93120caa59d41ee0dd6d48a",
    changes: [
      {
        kind: "Improved",
        title: "Patches with server code open faster",
        detail:
          "When you land on Home or All patches, Patchy now gets your company's server and the three patches you open most ready in the background, so opening one is quick. A patch you just used stays ready for ten minutes instead of one, loading a patch onto its server takes about a third of the time it did, and each company's server has twice the processing power.",
        prs: [991, 992, 997, 999, 984],
        needs: ["runByPatchy"]
      }
    ],
    behindTheScenes: [
      {
        text: "Patchy can now run patches for more companies at the same time, so a busy day is less likely to leave anyone waiting for a free server.",
        needs: ["runByPatchy"]
      }
    ],
    patchChanges: []
  },
  {
    id: 22,
    date: "2026-10-29",
    through: "a2d133130d6dbd86df6d36c8e21254306d8c649a",
    changes: [
      {
        kind: "Improved",
        title: "Your agent checks patches several times faster",
        detail:
          "New patch repos now use TypeScript 7 and Oxlint, which check a patch several times faster, and the patchy download is about a third smaller. The next time you publish an existing repo, patchy asks you to move it over first and names the one command to run. Your published patches keep working the whole time.",
        prs: [989, 994, 1009, 1010]
      }
    ],
    behindTheScenes: [
      "Patchy itself now builds with TypeScript 7 and Oxlint, so its own checks run several times faster.",
      "Encryption, signing and ids all go through one place in Patchy now, with tests proving everything already stored still opens."
    ],
    patchChanges: [
      "Publish needs TypeScript 7: it refuses a repo whose installed TypeScript is outside the release's range. typescript-eslint can't run beside TypeScript 7, so a lint script on ESLint moves to Oxlint, as Toolchain in .agents/skills/patchy-loop/SKILL.md says."
    ]
  },
  {
    id: 21,
    date: "2026-10-28",
    through: "f30d8fef1a615b41218f8e388359a483ab86a5e4",
    changes: [
      {
        kind: "New",
        title: "Patches can read your Attio CRM",
        detail:
          "If your company keeps its customers, deals and pipelines in Attio, an admin can connect the workspace from Integrations with a read-only key. Patches can then find, sort and open its records and lists, shaped to your own objects and fields, and nothing in Attio can be changed through Patchy. While your agent builds one, it reads your real CRM.",
        prs: [967, 968]
      }
    ],
    behindTheScenes: [
      "Patchy refuses an Attio key that can change anything, and stops using a connected key if it later gains that power."
    ],
    patchChanges: []
  },
  {
    id: 20,
    date: "2026-10-28",
    through: "c5175bd033ed773f499368363c64ac8e9f9e9820",
    changes: [
      {
        kind: "New",
        title: "Patches can read and answer a company email address",
        detail:
          "If your company's mail runs through Pidgeon, an admin can connect one of its addresses from Integrations, choosing Read or Read and send. Patches can then read that inbox and, with Read and send, reply and send from it, up to 200 sends a day; mail Pidgeon holds for someone's approval shows as waiting, never as sent. While your agent builds one, it reads the real mail and sends nothing.",
        prs: [921, 954, 955]
      },
      {
        kind: "Fixed",
        title: "The patchy command survives a Node update",
        detail:
          "Switching Node versions, as tools like nvm and mise do, used to make the patchy command disappear. Run your install line once more and it moves somewhere that lasts; if your terminal can't find it there yet, the install line shows the one line to add.",
        prs: [944]
      }
    ],
    behindTheScenes: [
      "Patchy keeps only a key for the one connected email address, never your Pidgeon admin key."
    ],
    patchChanges: []
  },
  {
    id: 19,
    date: "2026-10-25",
    through: "156a22858887452c3cd87ee70997912f2a536f31",
    changes: [
      {
        kind: "Improved",
        title: "A sidebar that keeps your things and the company's apart",
        detail:
          "Every page now has a sidebar: Home, All patches and Your agents, then your company's People, Integrations and Agent access. Search sits at the top, and What's new and your name, which opens Sign out, sit at the bottom. On a phone, Menu opens the same list. Pages are calmer too, with fewer heavy borders, shadows and badges.",
        prs: [930]
      },
      {
        kind: "Improved",
        title: "Your agents shows what's connected first",
        detail:
          "Your machines is now Your agents. It starts with the computers that publish as you and the apps that use your company's tools as you, each with a button to end it. Add a computer and Connect an app open the steps only when you want them, and Disconnect everything says what it ends and asks once before it does.",
        prs: [932]
      },
      {
        kind: "Improved",
        title: "People, Integrations and Agent access each have a page",
        detail:
          "The Company page is now People, with Invite people in its toolbar. Agent access has a page of its own that says what turning it off does before you do it, and the page for your company's databases and analytics is now called Integrations.",
        prs: [931]
      },
      {
        kind: "Improved",
        title: "Patches go by their real names, and one click opens them",
        detail:
          "Lists show a patch's title, like Spend Requests, instead of its short name, and clicking a patch opens it wherever it's listed. Its menu has About, Copy link and the rest.",
        prs: [933]
      },
      {
        kind: "New",
        title: "Patchy says what just happened",
        detail:
          "After you revoke a computer, invite someone, change who can open a patch or anything like it, a line at the top of the page says what was done.",
        prs: [930, 931, 932, 933]
      },
      {
        kind: "Improved",
        title: "Making a patch public asks first",
        detail:
          "Choosing Anyone on the internet now shows one step that says anyone with the link can open it without signing in, so nothing goes public by accident.",
        prs: [933]
      }
    ],
    behindTheScenes: [
      "Agents' instructions and Patchy's docs use the new page names, and send people to Agent access when an admin needs to turn it on."
    ],
    patchChanges: []
  },
  {
    id: 18,
    date: "2026-10-24",
    through: "b23e6ad8fec8d052263a6f940d525428d7222de2",
    changes: [
      {
        kind: "New",
        title: "A Final step to connect your AI agent",
        detail:
          "Until your agent is connected, Home opens with a short Final step: give your agent one line, then confirm it's you. It follows along as your agent works, showing when it opened the line, when it's waiting for you and when it's connected, and if something goes wrong it says what happened and gives you a new line. It comes back each time you sign in, for your first week or your first three sign-ins, whichever lasts longer, and Later puts it away until next time.",
        prs: [916, 917]
      },
      {
        kind: "New",
        title: "Confirm your computer without leaving Home",
        detail:
          "When your agent asks to connect, the Final step shows its code and asks if it's yours. Check it against the code your agent shows, then confirm right there, with no second tab. If you didn't start it, Not me turns it away and nothing is connected.",
        prs: [918]
      },
      {
        kind: "Improved",
        title: "Setting up ends with your first page",
        detail:
          "When you set Patchy up with your AI agent, it now finishes by publishing a welcome page in your company's look, so you have something live straight away. Then it suggests a first tool to build, based on what it knows about your work.",
        prs: [914]
      },
      {
        kind: "Improved",
        title: "The logo takes you Home",
        detail:
          "Clicking the Patchy logo at the top of any page now takes you to Home, and Patches opens the full list of your company's patches.",
        prs: [913]
      }
    ],
    behindTheScenes: [
      "Patchy now notices the first time someone opens a colleague's tool, so we can tell whether new people find something useful in their first week."
    ],
    patchChanges: []
  },
  {
    id: 17,
    date: "2026-10-23",
    through: "5dd94f381d3fae4c6957e76beceeb66b0ebec467",
    changes: [
      {
        kind: "New",
        title: "Your AI agent can use your company's tools",
        detail:
          "Connect Claude Code or Codex to Patchy once, with the steps on Your machines, and it can find your company's tools and read or change them for you. It reaches only a tool's agent tools, the parts made for agents, and it can't do anything you can't. Before it connects, Patchy asks you in your browser, showing what it will and won't be able to do.",
        prs: [873, 878, 880, 881, 882, 883, 884, 886, 887]
      },
      {
        kind: "New",
        title: "Admins choose whether agents can use the company's tools",
        detail:
          "Agent access, at the foot of the Company page, starts off. An admin turns it on to let everyone connect their own agent, or off to refuse every agent until it's back on, without ending anyone's connection. Everyone can see whether it's on and who changed it last.",
        prs: [871]
      },
      {
        kind: "Improved",
        title: "Your machines shows your agents too",
        detail:
          "Your machines now shows how to connect your agent, and lists the agents you've connected beside your computers, with when each was last used and a button to disconnect it. Revoke all machines is now Disconnect everything, at the foot of the page. It's always there, and it disconnects your agents as well as your computers.",
        prs: [885, 879]
      },
      {
        kind: "New",
        title: "See what agents can do with a tool",
        detail:
          "A tool's page now lists its agent tools beside the Overview, under What agents can do: what each one does and whether it reads or changes anything, with a link to connect your agent.",
        prs: [876]
      },
      {
        kind: "New",
        title: "The log says when an agent made a change",
        detail:
          "A tool's log now names agent work as the person via their agent, such as \"Jordan Lee via Claude\", so you can tell someone's own changes from their agent's. It shows in the Log tab, the tool's recent activity and the log your agent reads.",
        prs: [888]
      },
      {
        kind: "New",
        title: "Your agent can make a tool ready for agents",
        detail:
          "When your AI agent builds a tool with server code, it can now add agent tools: what people's agents may read and change in it, under the tool's own rules. It can try them on your computer before publishing, and publishing lists them and says if agent access is still off.",
        prs: [869, 870, 872, 875, 896]
      }
    ],
    behindTheScenes: [
      "Agents' calls to a tool have limits of their own, and a tool's server that only an agent is using rests a minute after its last call.",
      {
        text: "The New and Improved changes in this list are now public, so patchyhq.com can show them too.",
        needs: ["runByPatchy"]
      },
      "We updated the libraries Patchy is built on to their latest fixes."
    ],
    patchChanges: []
  },
  {
    id: 16,
    date: "2026-10-22",
    through: "dd3f41f26da57474bd53df564a8f8b8d3d029847",
    changes: [
      {
        kind: "Fixed",
        title: "Revoke all machines stops logins still on their way",
        detail:
          "A login you had approved in the browser could still finish on its computer after you pressed Revoke all machines on Your machines. Now Revoke all machines cancels it too, and so does deactivating someone.",
        prs: [867]
      }
    ],
    behindTheScenes: [
      "Patchy keeps two more company addresses, mcp and oauth, for its own use.",
      "Patchy already understands, and enforces, tools' parts that only read and parts made for agents, so going back to this version stays safe once tools start using them.",
      "Patchy's own logs record how long a tool's server takes to start."
    ],
    patchChanges: []
  },
  {
    id: 15,
    date: "2026-10-19",
    through: "9e4b0dfc8f5868035c8c40821b28145a4abbd804",
    changes: [
      {
        kind: "New",
        title: "Your agent can read a tool's log",
        detail:
          "When a tool your agent published goes wrong, the agent can now read the tool's log itself, errors included, instead of you copying them out of the Log tab. Ask it to look at what happened, fix the tool and publish again. It sees the same log you do as the tool's owner or a company admin.",
        prs: [786]
      },
      {
        kind: "Fixed",
        title: "Tools with server code keep one steady connection",
        detail:
          "Opening a tool with server code sometimes dropped its live connection a moment later and set it up again, which held up its data. It now stays connected from the start.",
        prs: [798]
      }
    ],
    behindTheScenes: [
      "A tool left open but unused no longer keeps its server running all the time. After a while the server rests, and it starts again when you next use the tool."
    ],
    patchChanges: []
  },
  {
    id: 14,
    date: "2026-10-19",
    through: "7694babf056f355ba9cd0e239febfd1cae907d7a",
    changes: [
      {
        kind: "Improved",
        title: "Tools with server code answer faster",
        detail:
          "A tool your agent built with server code now keeps its server ready while you have it open, so switching screens or saving after a pause no longer waits for it to start again. Each call also does less work before it reaches your data, and a screen runs two of its lookups at once instead of one after another.",
        prs: [756, 764, 768, 769, 771, 772, 773, 775, 778]
      },
      {
        kind: "Improved",
        title: "Your company's tools and pages open sooner",
        detail:
          "Opening a tool or page no longer waits for Patchy to check who you are before it starts loading its data. Its files come from memory and arrive compressed, and the parts every tool shares stay in your browser between visits.",
        prs: [759, 761, 766, 770]
      },
      {
        kind: "Fixed",
        title: "Tools stop flashing Reconnecting while they load",
        detail:
          "A tool with several slow lookups used to show Reconnecting and ask for its data again while it was still loading. It now waits for the answers, picks a lost connection back up at once, and backs off calmly when it can't.",
        prs: [755, 776, 780]
      },
      {
        kind: "Improved",
        title: "Publishing is quicker",
        detail:
          "When your agent publishes a tool that uses your company's look, Patchy checks the look is current without downloading all of it first.",
        prs: [729]
      },
      {
        kind: "Improved",
        title: "New tools start with a tidy layout",
        detail:
          "A tool your agent starts now opens as a centred column with room around it, instead of text pressed into the top-left corner.",
        prs: [763]
      },
      {
        kind: "Improved",
        title: "Your usual is easier to scan",
        detail:
          "The patches in Your usual on Home now show just their name and why they're there. On a mid-sized window, Home's rows fit their column instead of breaking names across lines.",
        prs: [721]
      },
      {
        kind: "Fixed",
        title: "A page that isn't there says what to do",
        detail:
          "An address that doesn't lead anywhere now shows a full-page notice like the rest of Patchy, with a link back to Home.",
        prs: [762]
      },
      {
        kind: "Fixed",
        title: "A logo Patchy can't read is refused, not a crash",
        detail:
          "If a company logo has text Patchy can't check, publishing the look now says which part to fix instead of failing with an unexpected error.",
        prs: [728]
      }
    ],
    behindTheScenes: [
      "Patchy's own logs record more about how tools keep their live data up to date, to find what's still slow."
    ],
    patchChanges: []
  },
  {
    id: 13,
    date: "2026-10-16",
    through: "c9b8fc48622ddff2a02251f4415dcbbcbe841ec6",
    changes: [
      {
        kind: "New",
        title: "Home puts the patches you use first",
        detail:
          "Signing in now opens Home. Your usual shows the four patches you open most, so you're one click from them, then come your company's tools and its pages, with new pages marked until you read them. Search covers every patch by name, what it does or who made it, and when nothing matches, Home gives you a line to ask your AI agent to build it.",
        prs: [713, 716, 719]
      },
      {
        kind: "New",
        title: "Every patch in one list",
        detail:
          "All patches lists everything your company has published, with tabs for tools, pages, your own, and retired and deleted ones, plus a search. Each row's menu holds its actions. Owners and admins also get a Needs attention tab for patches whose owner has left or that are about to be deleted for good.",
        prs: [715]
      },
      {
        kind: "Improved",
        title: "Each patch's page leads with Open",
        detail:
          "A patch's page now starts with Open and its address, then tabs: Overview and Versions for everyone, and Log and Settings for its owner and admins. Settings holds the description, who can open it, and retiring or deleting it.",
        prs: [717]
      },
      {
        kind: "New",
        title: "See when your tools are failing",
        detail:
          "If a tool you own with server code had calls fail in the last day, Home tells you which, with a link to the failures in its log. Owners and admins also see each tool's health in All patches.",
        prs: [718]
      },
      {
        kind: "Fixed",
        title: "Everyone has a name",
        detail:
          'People who signed up with only an email used to show as a blank name in Patchy, as in "Description edited by on…". They now go by the first part of their email until they set a name.',
        prs: [687]
      },
      {
        kind: "Improved",
        title: "Your company's look is easier to get right",
        detail:
          "When your agent previews a first company look, it can now compare it with the look your tools use today, both shown whole in one screenshot. A logo that browsers can't show is refused when the look is published instead of appearing broken in every tool. Restoring an earlier look now records who restored it and why.",
        prs: [697, 696, 703, 688]
      },
      {
        kind: "Improved",
        title: "Forms follow your look's error states",
        detail:
          "Tools your agent builds now show a field with a problem, and a disabled one, the way your company's look styles them. The example looks your agent learns from got the same fix.",
        prs: [691, 692]
      },
      {
        kind: "Improved",
        title: "Clearer answers when a publish goes wrong",
        detail:
          "When a page can't be built because something it uses is missing, your agent is told exactly what. A page whose font or stylesheet won't load is published with a note naming it, and a file too big to save says so.",
        prs: [686, 685, 689]
      },
      {
        kind: "Fixed",
        title: "Your agent's Patchy commands are steadier",
        detail:
          "An update to a tool's project that was cut off halfway no longer locks it. Previewing a tool on your computer no longer crashes on Node.js 24, it says when it's joining a preview already running, and every command's help explains each option.",
        prs: [695, 704, 680, 681]
      }
    ],
    behindTheScenes: [
      "Patchy checks static pages and tools' database requests more strictly, and logs a malformed request instead of failing it silently.",
      "Patchy's own usage numbers now count every publish, sharing change and restore, and keep less of what a tool imports."
    ],
    patchChanges: []
  },
  {
    id: 12,
    date: "2026-10-15",
    through: "b58b8996619cfaf48670e3a86d5555bb680e7f25",
    changes: [
      {
        kind: "Fixed",
        title: "Links within a page jump to their section",
        detail:
          "On a page your agent publishes, a table of contents or a back-to-top link now scrolls to its section. Clicking one used to blank the page and show a browser error instead. Pages already published work now, with nothing to republish.",
        prs: [677]
      },
      {
        kind: "Improved",
        title: "Set up Patchy however you ask",
        detail:
          "Your AI agent now sets Patchy up on your computer whatever words you use, not only the line from the guide, and still sets up your company's look. If you give your agent nothing but Patchy's address, the sign-in page now shows it the line to start from, so it no longer has to guess.",
        prs: [672, 674]
      },
      {
        kind: "Improved",
        title: "Claude Code can know Patchy is your company's own",
        detail:
          "If you use Claude Code, setting up Patchy now offers to tell its auto mode that Patchy is your company's own service, so it doesn't treat publishing a page as sending it outside the company. It asks you first, applies to all your projects and can be undone. If auto mode still stops a publish, your agent explains why and asks you what to do.",
        prs: [676]
      },
      {
        kind: "Fixed",
        title: "Your agent remembers Patchy after a Node.js update",
        detail:
          "Patchy's instructions for your AI agent now live in your home folder, so switching or removing a version of Node.js no longer makes your agent forget Patchy. If the patchy command itself goes missing, your agent reinstalls it from your company's Patchy.",
        prs: [673]
      },
      {
        kind: "Fixed",
        title: "Sign-in codes say how many minutes they have left",
        detail:
          "When your agent signs you in on a new computer, it now tells you how many minutes the code has left, instead of a time that could be in another time zone.",
        prs: [675]
      }
    ],
    behindTheScenes: [
      "Patchy checks uploaded pages and logos within strict limits, so one unusual upload can't slow Patchy down for everyone."
    ],
    patchChanges: []
  },
  {
    id: 11,
    date: "2026-10-13",
    through: "a253cb2df4da03fbbac3f4dad9ec376a95115aad",
    changes: [
      {
        kind: "New",
        title: "Tools can show your PostHog data",
        detail:
          "An admin can now connect your company's PostHog project on the Connections page. Your AI agent can then build dashboards and tools that read its events and numbers. They only read: nothing a tool does changes your PostHog data. While your agent builds, it works from the real data, so what you try is what your team will see.",
        prs: [662, 664]
      },
      {
        kind: "Improved",
        title: "The Connections page stays clear with one connection or thirty",
        detail:
          "Each of your company's data connections is now one row in a table that shows what it reaches, whether it's working and which tools use it. New ones start from Connect a source, and each connection's own page keeps its actions together. If you need a source Patchy doesn't connect yet, the page tells you how to ask.",
        prs: [657],
        needs: ["reachesPatchysTeam"]
      },
      {
        kind: "Improved",
        title: "Find anyone on the Company page",
        detail:
          "The Company page is now one table of people and invites, with a search box and tabs for admins, invites and deactivated people. Invites that need you, because the email didn't go out or the invite expired, come first with a Resend button beside them. Each row keeps its actions in one menu.",
        prs: [661],
        needs: ["allowsClerk"]
      },
      {
        kind: "New",
        title: "Invite many people at once",
        detail:
          "Paste up to 50 email addresses into the invite box, separated by commas or new lines, and each person gets their own invitation. If any address is wrong, nothing is sent and your list stays in the box so you can fix it.",
        prs: [661],
        needs: ["allowsClerk"]
      },
      {
        kind: "Fixed",
        title: "Browser tabs show Patchy's icon and your tool's name",
        detail:
          "Patchy's pages and your tools now show Patchy's icon in the browser tab instead of a blank square. A tool's tab shows the title its page gives it rather than its web address. Existing tools pick up their title the next time they are published.",
        prs: [660]
      }
    ],
    behindTheScenes: [
      "Each version of Patchy now skips kinds of connection it doesn't know, so going back to an earlier version stays safe."
    ],
    patchChanges: []
  },
  {
    id: 10,
    date: "2026-10-13",
    through: "64458b2207890bb9d5674ebde038a65c86ea7652",
    changes: [
      {
        kind: "Fixed",
        title: "New pages and tools no longer get lost in a temporary folder",
        detail:
          "Your AI agent now keeps the pages and tools it makes in a Patchy folder in your home folder, unless you choose another, and tells you where they are. Before, they could land in a temporary folder, which made a page hard to update later and could lose the only copy of a tool. Setting up Patchy again on another computer now updates your welcome page instead of making a second one.",
        prs: [658]
      },
      {
        kind: "Fixed",
        title: "Your agent hears when its copy of Patchy is out of date",
        detail:
          "Each Patchy update now has its own version number. When your AI agent publishes a page, starts a new tool or publishes the company look with an older copy of the patchy command, it is told to update first, and the update brings its newest instructions too. An older copy used to carry on without ever finding out.",
        prs: [649, 654]
      },
      {
        kind: "Improved",
        title: "See a sample tool in your look before you approve it",
        detail:
          "When your agent captures your company's look, it now also builds a small sample tool in it, with your logo, a filter, a table and buttons, and shows it beside the sample page. You see how your tools will really look before you agree, and the agent fills any gaps the sample finds in the look's brief.",
        prs: [656]
      },
      {
        kind: "Improved",
        title: "Publishing the company look says who it's for",
        detail:
          "When an admin's agent publishes the company look, it now says the look is for everyone at the company and that colleagues' agents use it for new pages and tools with nothing to set up. It no longer offers to keep a copy of the look's files, since Patchy already holds them.",
        prs: [655]
      }
    ],
    behindTheScenes: [
      "Connections to your company's data now record what kind of service each one reaches."
    ],
    patchChanges: []
  },
  {
    id: 9,
    date: "2026-10-10",
    through: "7164ab47d3965e2ca432f0e9660fcfcd40e9ef45",
    changes: [
      {
        kind: "Fixed",
        title: "Trying a patch on your computer no longer shows a false error",
        detail:
          "When your AI agent deletes or replaces a patch's server code while the patch runs on your computer, Patchy now picks up the change. It used to print an error saying it could not watch the server files.",
        prs: [613]
      }
    ],
    behindTheScenes: [
      {
        text: "The machines that run your tools' server code keep up their routine upkeep when the database is slow to answer, instead of stopping early and trying again later.",
        needs: ["runByPatchy"]
      }
    ],
    patchChanges: []
  },
  {
    id: 8,
    date: "2026-10-07",
    through: "f11604cde938a7115b16ff385b93f2f73fffd55c",
    changes: [
      {
        kind: "New",
        title: "Your tools can look like your company",
        detail:
          "An admin's agent can now publish a company look: your colours, type, spacing and a short brief on how your brand reads. Every new patch starts in it, so the first page your agent builds already looks like you, and your agent sees the brief before it styles anything. Patchy never enforces it: a Halloween page or a page for a client can look however you ask. Admins can publish a new revision or go back to an earlier one, and anyone can ask their agent what the company look is.",
        prs: [577, 579]
      },
      {
        kind: "New",
        title: "Preview a look before you publish it",
        detail:
          "Your agent can render any candidate look on a fixed sample page, headings, buttons, a table, a form, badges and colour swatches, and show it beside the current look, so you judge a picture rather than a stylesheet. The same checks that publishing runs are listed with the preview, so problems get fixed before anything changes for your colleagues.",
        prs: [578]
      },
      {
        kind: "New",
        title: "Setting up Patchy sets up your look",
        detail:
          "When you create a company, your agent guesses your website from your email address and asks whether your tools should look like it. If you say yes, it captures the look, shows you the sample page, and publishes it, so your welcome page and every tool after it start in your company's look. People who join later are told their tools will use it, with nothing to set up.",
        prs: [598]
      },
      {
        kind: "Improved",
        title: "Patches hear when the look changes",
        detail:
          "When an admin publishes or restores a look, each patch picks it up the next time its agent starts or refreshes it, and says what changed and who changed it. Publishing a patch that is behind warns you and ships the look it was built with, so nothing goes live in a look nobody has checked.",
        prs: [581]
      },
      {
        kind: "Improved",
        title: "Static pages can use embedded fonts",
        detail:
          "A static page can now carry its own font inside the page, so a company look's typeface shows on every tier. Fonts fetched from other sites stay blocked.",
        prs: [576]
      }
    ],
    behindTheScenes: [
      "Your agent no longer keeps a personal style file on your computer; the company look replaces it."
    ],
    patchChanges: []
  },
  {
    id: 7,
    date: "2026-10-07",
    through: "48704b0e786e380cff38819aab1b422bd3c1219a",
    changes: [
      {
        kind: "Fixed",
        title: "A patch that fails to set up says why",
        detail:
          "When your AI agent starts or refreshes a patch and its packages fail to install, the patchy command now gives the reason, like a download that wasn’t found. With the newest pnpm, the tool that installs those packages, it used to say only that installing failed.",
        prs: [561]
      }
    ],
    behindTheScenes: [
      "We updated the libraries Patchy is built on to their latest fixes.",
      "We now build Patchy with the newest version of its package manager."
    ],
    patchChanges: []
  },
  {
    id: 6,
    date: "2026-10-07",
    through: "b765183b91b6335fffec5b70b33ad1f2b8b235f4",
    changes: [
      {
        kind: "New",
        title: "A guide to your first patch",
        detail:
          "Until you have a patch of your own, Patches opens on a short guide: what Patchy is, the line to give your AI agent, and what to ask it for, each with a Copy button. It moves on as you go and steps aside once your first patch is live.",
        prs: [571]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 5,
    date: "2026-10-06",
    through: "5b1a62de21d43e3a06cde0571bb601ee4260f422",
    changes: [
      {
        kind: "Fixed",
        title: "The bell and text buttons no longer leave a stray shadow",
        detail:
          "Pointing at or tapping the bell, Sign out, Cancel, or Hide and Not now on a patch’s notices used to draw a black shadow with no box around it. They now turn light blue instead, and the bell turns yellow while its panel is open.",
        prs: [559]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 4,
    date: "2026-10-06",
    through: "86974632738a3fcc19935ee4b28e7b87fc494a9a",
    changes: [
      {
        kind: "New",
        title: "See what’s new in Patchy",
        detail:
          "A bell beside your name shows a dot when something has shipped since you last looked. Open it for the latest changes, or choose See all changes for the full history.",
        prs: [555]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 3,
    date: "2026-10-06",
    through: "4a928f7b3c821b4d6941c4ea9968d43773897526",
    changes: [
      {
        kind: "Fixed",
        title: "Creating a company explains a handle it can’t use",
        detail:
          "If Patchy can’t use the company handle you typed, it now says why beside the field and suggests one that works when it can. Before, some mistakes, like a capital letter, stopped the form without saying why.",
        prs: [553],
        needs: ["holdsManyCompanies"]
      }
    ],
    behindTheScenes: [],
    patchChanges: []
  },
  {
    id: 2,
    date: "2026-10-05",
    through: "aed1454ba2b67a0df52f2017ff7ea7350af6d3ba",
    changes: [],
    behindTheScenes: [
      "We now record key moments, like creating a company, inviting a colleague or retiring a patch, so we can see where people get stuck. They identify people by id, never by name or email address.",
      "The patchy command now tells us its version, which command ran and which coding agent ran it, so we can fix problems faster."
    ],
    patchChanges: []
  },
  {
    id: 1,
    date: "2026-10-05",
    through: "48153dc8ba948d6903f735be1f5598b6386e6e60",
    changes: [],
    behindTheScenes: [
      {
        text: "Patchy Cloud’s first release went live on its own production servers.",
        needs: ["runByPatchy"]
      }
    ],
    patchChanges: []
  }
];

/** The newest release's id: a new member starts here, caught up. */
export const latestRelease = releases[0]?.id ?? 0;

/**
 * What a refresh from release `from` to release `to` can change for a patch, oldest first, each
 * with the release that brought it. Nothing when `to` isn't after `from`.
 */
export const patchChangesBetween = (from: number, to: number) =>
  releases
    .filter((release) => release.id > from && release.id <= to)
    .reverse()
    .flatMap((release) => release.patchChanges.map((change) => ({ release: release.id, change })));

/**
 * A release as a deployment shows it: the changes and lines whose needs it meets, each change
 * with its place among the release's own changes, `n`, which names its permalink.
 */
export interface Shown {
  readonly id: number;
  readonly date: string;
  readonly changes: ReadonlyArray<{ readonly n: number; readonly change: Change }>;
  readonly behindTheScenes: ReadonlyArray<string>;
}

/**
 * `list` as a deployment that answers yes to what `meets` does shows it, newest first: each
 * entry only where it meets the entry's needs, and no release left with nothing to show. A change
 * keeps its place, so its permalink is the same on every instance.
 */
export const shownBy = (
  list: ReadonlyArray<Release>,
  meets: (need: Need) => boolean
): ReadonlyArray<Shown> =>
  list.flatMap(({ id, date, changes, behindTheScenes }) => {
    const met = (needs: ReadonlyArray<Need> = []) => needs.every(meets);
    const shown: Shown = {
      id,
      date,
      changes: changes.flatMap((change, n) => (met(change.needs) ? [{ n, change }] : [])),
      behindTheScenes: behindTheScenes.flatMap((line) =>
        typeof line === "string" ? [line] : met(line.needs) ? [line.text] : []
      )
    };
    return shown.changes.length + shown.behindTheScenes.length > 0 ? [shown] : [];
  });

/** Every release whole, as a deployment that meets every need shows it. */
export const everything = shownBy(releases, () => true);

/** Every change of `shown` released after `seen`, newest first. */
export const changesSince = (shown: ReadonlyArray<Shown>, seen: number): ReadonlyArray<Change> =>
  shown
    .filter((release) => release.id > seen)
    .flatMap((release) => release.changes.map(({ change }) => change));

/** "1 new · 2 improved · 7 fixed", leaving out kinds with none. */
export const tally = (changes: ReadonlyArray<Change>): string =>
  (["New", "Improved", "Fixed"] as const)
    .map((kind) => [kind, changes.filter((change) => change.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${kind.toLowerCase()}`)
    .join(" · ");
