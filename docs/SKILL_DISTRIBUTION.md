# Skill wiring

How the global `patchy` skill and release-bound project skills reach agents.

`skills/patchy/SKILL.md` and its `references/` directory are the authoritative **global skill** bundle: the entry door for sign-in, single-file publishing and `patchy init`. Inside a patch repo the project skills govern building. The checkout links `.claude/skills/patchy` → `.agents/skills/patchy` → `skills/patchy`, so edits through either agent path reach the same source. Edit that source, not a generated package copy.

The package build (`scripts/build-patchy-package.mjs`) copies `skills/patchy` to `packages/patchy/global-skill/`. The package's `files` list includes that directory; the packed `patchy` package therefore carries the publishing skill and its onboarding, welcome-page and look-capture references beside the executable. The Personal Brain reference and its copyable setup prompt ship in the same global-skill bundle; its initial template sources are bundled into the CLI and use normal release-bound project generation. Both `build` and `prepack` regenerate this copy. Not `skills/`: pnpm 12.11 and later treat a dependency's `skills/<name>/SKILL.md` as agent skills awaiting approval and say so on every install in a patch repo. `patchy setup` installs this skill, so nothing needs approving.

The checked-in root `skills-lock.json` uses the `skills` CLI's lockfile format for the repo's own wiring. Its `patchy` entry names `skills/patchy/SKILL.md`; `computedHash` is the SHA-256 of that file's bytes alone (`sha256sum skills/patchy/SKILL.md`), not a hash of the references or the generated copy. Refresh it by hand after the final `SKILL.md` edit; `packages/patchy/src/skillLock.test.ts` fails while it is stale.

Internal skills stay under `.agents/skills/`, outside the copied `skills/` tree, and carry `metadata.internal`: the local-instance loop `patchy-dev-loop`, the ways to show a change in a PR `pr-evidence`, the independent check that posts a PR's verdict `acceptance`, and the `/code-review` review specs `effect-service-conventions` and `ui-consistency`.

The package is private and not published to a registry. `pnpm --filter patchy build`
packs `packages/patchy/artifacts/patchy-<release>-<digest>.tgz`, where `digest` is
the lowercase SHA-256 of the archive bytes. The SDK build copies only the current
archive into `packages/sdk/artifacts/`. After a successful build or copy, each
output directory retains only its current digest archive and `release.json`;
obsolete generated archives are pruned without removing unrelated files.
Each build task owns its cached outputs. `release.json` identifies the current
archive, its SHA-512 integrity, and its tested and accepted toolchain versions.
`GET /api/release` reports that archive's exact URL and integrity; the
unauthenticated tarball route is immutable. A same-version rebuild with different
bytes gets a different URL, which `refresh` writes into the managed `patchy` pin.
After installation, the global skill ships at `node_modules/patchy/global-skill/SKILL.md`
in the installer's `~/.patchy/cli`. `patchy setup` copies that whole directory,
references included, to `~/.patchy/skills/patchy` and links the copy as
`~/.agents/skills/patchy` and `~/.claude/skills/patchy`; the instance's
`/install.mjs` runs it after installing the release, so an agent can read the
skill straight away and later sessions discover it. Like the CLI, the copy is
outside every Node's npm prefix, so switching Node keeps both. Each setup
replaces the copy whole with the running release's skill.

`patchy setup` replaces the copy, and the installer runs setup. So the copy
moves when someone runs setup directly, as after a contributor's rebuild, or the
installer reruns: by hand from the install line, or from `refresh` in a patch
repo on this machine's own instance (no `PATCHY_STATE_DIR`, no worktree dev env,
the instance saved in `~/.patchy`), which runs the instance's `/install.mjs` when
`~/.patchy/cli` holds an older release. That starts with the first refresh run
by a pinned CLI that has the check. A machine whose global skill predates
`~/.patchy/cli` gets a refresh warning naming the install line; after it runs
once, refresh keeps the CLI and skill current.

Before serving discovery, the server validates the current archive's SHA-256 and
SHA-512 against the metadata and writes those verified bytes under `sdk/` in its
ContentStore. This also repairs a damaged stored copy of the current archive.
Startup does not read historical local archives or stored objects. Downloads
read the store and verify the filename's digest before returning bytes; a corrupt
historical archive fails its own download, not current startup.

Historical downloads do not depend on archives remaining in a later deployment
image. All replicas must share the durable store; filesystem deployments must
retain `PATCHY_STORAGE_DIR` across restarts and upgrades. Back up and migrate its
`sdk/` objects along with patch content, and do not apply expiry or deletion rules
to them. Losing that store loses the retention guarantee. Local build outputs and
caches contain only the current release and do not replace durable storage.

Bundling a skill and wiring it into this checkout do not start onboarding;
onboarding runs only when the user asks. Only `patchy setup` puts the global
skill in a machine's agent skill directories, and it replaces only the copy and
links it owns: see the package README.

## Project skills

`packages/sdk/skills/<name>/SKILL.md` is the sole source for project
skills. The SDK's authenticated `POST /api/sdk/generate` serves installed skills' contents
with the requested current release, alongside the generated client and declaration
context. They are not hand-copied into patch projects or sourced from the global
skill's package copy.

- Core, installed by `init`: `patchy-loop`, `patchy-look`, `patchy-tables`, `patchy-files`.
- `patchy-look` is the one project skill written per company. Its template is
  release-bound like the rest; generation fills its marked sections with the
  company's current look revision and its `LOOK.md` brief, or with the Patchy
  look (`packages/companies/looks/patchy/`, which `GET /api/look` also hands
  out) when the company has none. Every
  generation rewrites it, so refresh and a new dev start bring in a new revision;
  a running dev session takes it with refresh. A missing marker fails
  generation, as `patchy-loop`'s does.
- Page skills, generated automatically on tiers 1 and 2: `patchy-preact` and `patchy-hotkeys`.
- Declaration-driven: `patchy-postgres`, `patchy-posthog`, `patchy-pidgeon`, `patchy-attio`, `patchy-imap`, `patchy-github`, `patchy-notion`, `patchy-models`, `patchy-shared-tables`, `patchy-shared-stores`, `patchy-members`.
  `patchy-models`' marked bounds section is generated by the same
  `render-docs` as `patchy-server`'s limits, and checked against the registry.
- `patchy-models` follows a model role that resolves, as `patchy-members`
  follows its declaration: add or refresh installs it while one does, and once
  none does, by `remove` or by editing `uses`, refresh leaves it out and removes
  it. A request that names it without a role never keeps it.
- Tier-driven: `patchy-server`, installed by init and refresh on tier 2, removed
  below tier 2. Its marked limits section is generated by
  `pnpm --filter @patchy/limits render-docs` and checked against the registry.
- `patchy-members` follows the fixed `uses.members` declaration. It installs on
  add or refresh and disappears when the declaration is removed. The directory
  needs no generated identity stamp, metadata snapshot or fixture file.

The CLI writes them under `.agents/skills/patchy-*/` in the patch repo and lists
their paths in `patchy/_generated/index.json`. `AGENTS.md` points agents at those
skills and the index; `CLAUDE.md` imports `AGENTS.md`.

`packages/sdk/src/sdkCapabilities.ts` owns the release capability catalogue.
Generation renders its Core, Primitives, Integrations and Helpers groups into
`patchy-loop` at the `sdk-capabilities` marker and writes the same available
entries to `index.json.capabilities`. A missing marker fails generation instead
of serving a loop skill without its catalogue.
Unavailable features are stated separately and do not produce announcements.
The catalogue describes built APIs and distinguishes ECS fleet execution from
the local executor. Built fleet code is not a claim that production deployment
is complete. Keep the catalogue's prose
current alongside the skill templates; generation replaces the marker with
that prose, not with a hand-edited project copy.
The catalogue's owned-row, batch, file and Postgres-result byte figures use
`runtimeByteLimits` from `@patchy/api`, which reads the Limits registry. These
figures are generated from the enforced constants, not maintained as prose literals.

Each capability has a stable `id`, `group`, `name`, `entrypoints`, `runs` and
`limits`. Keep its id when wording changes. Refresh compares the old managed
index with the newly generated one inside its transaction, then reports newly
added ids after activation. Human output includes where each runs and its limits;
the `refresh`, `add` and `remove` JSON results include `addedCapabilities` with
the complete entries. A repo without capability metadata records and announces
the current catalogue once. An unchanged refresh returns an empty list. A failed
refresh retains the old metadata and makes no successful addition announcement.

Skill presence is sticky: `refresh` re-fetches every present skill and adds any
implied by the config. The sole tier-keyed exception is `patchy-server`: changing
`tier` and running refresh adds it on tier 2 or removes it below tier 2, alongside
the `workerd` pin and generated `patchy/_generated/server.ts`. The declaration-keyed
`patchy-members` skill follows `uses.members`, and `patchy-models` a role that
resolves; other skills, including
`patchy-preact`, stay sticky. Generation leaves out a present skill the release
doesn't ship, as after a rollback past the release that added it, and never
reads its name as a path. Refresh and a new dev start remove every present
skill generation left out and name each one in `warnings`, so no stale
instructions remain and the repo still refreshes. Only `patchy-[a-z0-9-]+`
folders are present skills; others under `.agents/skills/` are the builder's.
`remove` may remove a declaration's skill when no declaration of that kind remains.
Edit canonical SDK sources here; in a patch repo change definitions or declarations
and run `pnpm patchy refresh`, never edit managed skill copies.
