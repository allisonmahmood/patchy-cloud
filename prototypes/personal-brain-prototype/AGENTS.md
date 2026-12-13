# Purpose

PROTOTYPE: private personal memory for Srikar’s agents. Record scoped lessons, inspect evidence, correct and forget. Invented evidence only until verified.

The purpose above is independent of the published description in `patchy.json`.

# Working here

Installation already ran. Do not reinstall to start building. Run `pnpm patchy --help` for commands. Read the release-bound `.agents/skills/patchy-loop/SKILL.md` for how to exercise the tier configured in `patchy.config.ts`.

- `patchy.json`: instance, optional patch id and the version this copy was last published as or pulled from, published description and its sync stamp. Edit the description here; cloud edits pull down at refresh, dev start and publish.
- `patchy.config.ts`: the tier, owned tables and file stores with their descriptions, and on tier 2 the declared connections, shared tables, shared stores and member directory.
- `src/`, `index.html`: the page UI. Browser code runs at tier 1 or above; `vite.config.ts` builds one HTML file. Tier 1 calls its own tables and files directly; tier 2 calls generated `patchy.server.*` handlers, which also reach declarations. Every page runs in a sandboxed frame that drops form submissions: a `<form>`'s `submit` event never fires there, from a submit button or Enter, so an `onSubmit` handler never runs; a `type="button"` button's click handler does.
- `server/`: hosted handlers when tier 2 is declared. Import bound builders from `patchy/_generated/server.ts`. Keep server implementation out of the page; page imports from here must be type-only. A business refusal reaches the page and agents only as a `HandlerError` whose code the handler declares in `errors`; its `message` is that code, not a sentence, and `details` is the JSON the handler passed. Patchy's own refusals that a handler lets through keep their codes; anything else it throws, a plain `Error` included, arrives as `handler_failed` with its message left in the patch's log. Every export is callable from the page, by any colleague who can open the patch and with any arguments that fit its schema.
- `agent/`: tools for people's agents, used through Patchy MCP (tier 2). A tool's description and argument schema are all an agent knows of what it accepts: `t.enum(values)` lists the values in the schema, and a `t.text()` argument names none. Agents call only these exports, so `ctx.agent` is null in a `server/` handler unless a tool re-exports it, as `export { create as createNote } from "../server/notes.js"`, or runs it through `ctx.run`.
- `helpers/`: company-owned code shared by the page or server. Keep each helper's imports compatible with where it runs.
- `fixtures/`: invented local rows and files, never production data.
- `patchy/_generated/index.json`: generated index linking every declaration, revision, context and skill. Never edit generated files.
- `.agents/skills/patchy-loop/SKILL.md`: the local build loop and moving tiers.
- On tiers 1 and 2, read `.agents/skills/patchy-preact/SKILL.md` before building a Preact page. `useQuery(query, args)` has no option to skip: it runs the query whenever its component is mounted, so one that can't run yet belongs in a component rendered only once it can. A tier 2 mutation whose reply is lost rejects with `unknown_outcome` and a `retry()` that resends the same key; calling the handler again can write twice.
- Read `.agents/skills/patchy-look/SKILL.md` before styling a page: the company look the page starts in, and the order to style by. A property `look.css` sets on an element holds until your CSS sets it on that element. In the Patchy look, `button` and `h1` to `h4` set a text colour, so a button your CSS gives a light or transparent background, or a heading on a ground your CSS makes dark, keeps that colour unless your CSS sets `color` too; and `p` sets `max-width: 70ch`, so in a wider column a paragraph sits at the left whatever its `text-align`.
- On tier 2, read `.agents/skills/patchy-server/SKILL.md` before writing handlers.
- `.agents/skills/patchy-tables/SKILL.md`: owned tables. `list` returns one page, `{ rows, cursor }`, of at most 1,000 rows; later rows come only through the cursor. A declared index lists ascending by its columns, then by id, which is time order, unless `order: "desc"`: with `eq` on every column, the oldest matches come first.
- `.agents/skills/patchy-files/SKILL.md`: owned files. On tier 2, `useFileUrl(handle)` downloads the whole file as soon as it mounts.
- `pnpm patchy add members` (tier 2) declares the company's member directory and installs `.agents/skills/patchy-members/SKILL.md`: `t.member()` columns hold user ids, and `ctx.members` resolves them to current names.
- `.agents/skills/patchy-hotkeys/SKILL.md`: keyboard shortcuts for tier 1 and 2 pages.
- Read declaration skills when using their resources: `.agents/skills/patchy-postgres/SKILL.md`, `.agents/skills/patchy-posthog/SKILL.md`, `.agents/skills/patchy-shared-tables/SKILL.md`, or `.agents/skills/patchy-shared-stores/SKILL.md`.

Run `pnpm typecheck` and, when `package.json` declares it, `pnpm lint` before publishing. Run `pnpm patchy refresh` after editing declarations, changing tier or adding, removing or renaming server modules. Refresh never edits `src/`, `server/`, `agent/` or `helpers/`. Deleting `.patchy/` destroys local rows and files.

Each publish keeps this repo with the version, except what `.gitignore` excludes and `.env` files. Anyone in the company who can open the patch can copy it with `patchy pull`, so keep secrets out of it.
