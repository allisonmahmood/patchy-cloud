# PROTOTYPE: patch composition (#1689)

Throwaway branch only. Do not merge or deploy. This answers: can a caller use an
independent source's real tier 2 execution without a source browser tab?

From the repository root, with Node 22.22.0+ and the pinned pnpm:

```sh
pnpm install --frozen-lockfile
pnpm prototype:composition
```

Open the loopback URL printed in the terminal. Only open this one page. Ctrl-C
stops both workerd children and removes their temporary directories. No account,
credentials, database, Docker, build step or production instance is needed.
State is in memory and resets on restart.

For a finite repeatable walkthrough using the same HTTP path as the page:

```sh
pnpm prototype:composition --smoke
```

It exits nonzero on an unexpected answer, prints the actual runtime replies, and
cleans up. This is a demo walkthrough, not a new test framework.

## What is real

```text
Orders page -> local demo host -> Orders action (workerd process A)
  -> prototype.patches.call callback -> local demo host admission
    -> Shipping query (workerd process B) -> SDK-validated quote
  -> Orders adds shipping to its subtotal -> page renders total
```

`caller.mjs` and `source.mjs` are separate tier 2 handler modules, built into
independent bundles with distinct stable patch IDs, served-version bindings,
and workerd processes. They use the existing SDK's action/query declarations,
argument/result validation, guest dispatcher, engine, loader and callback
transport. The caller bundle never imports the source or its rates. No source
browser session or source iframe exists. A request-local guest adapter adds the
prototype callback; production SDK files are unchanged.

The page shows both PIDs, bindings, initiating viewer, inputs, runtime replies
and call order. Rates and identities are synthetic. The source returns the
viewer ID it actually received. Source errors are real SDK handler failures.

## Exercised result

- Two local items: source v1 returns 550 cents; caller adds it to 5000 cents and
  returns 5550. Source v2 returns 750; the same caller returns 5750.
- Switching back to v1 restores 5550. Each invocation captures a binding once.
- Turning calls off, removing source access, or unexposing the function returns
  a dependency failure without invoking the source. Restoring each recovers.
- Zero items fails inside the source handler. Notes in the caller page remain
  editable through failure and source version changes.

**Verdict:** the real execution/return path works through the existing private
callback transport. The missing piece is authoritative runtime admission and
lifecycle integration, rather than requiring an open source page. This proves
that narrow path; it does not validate the entire proposed V1 contract.

## What needs changing before implementation

- These are real tier 2 bundles, not published patch repos. The page is a local
  harness, not the production sandbox shell or CLI dev workflow. There is no
  discovery, generated calling client, declaration, manifest or publish path.
- The host hardcodes one active member, company and caller dependency. Access,
  exposure and callability switches simulate admission; they do not call the
  production authority services. The source cannot receive a builder/owner's
  credentials. Production must recheck both patches' current access and all
  supported capabilities as the initiating member.
- Source versions are prebuilt and bound at startup. The served pointer is in
  memory. Real publishing, identity across rename/delete, dependency tracking,
  incompatible-contract warnings and filtered Uses/Used by are unimplemented.
- Only a source query is exercised. This is not a proposal to limit exposed
  functions to read-only work. Actions/integrations and mutations need an
  explicit execution contract preserving transaction, retry and effect rules;
  current same-patch `ctx.run` is not that contract.
- The callback admission carries a depth and shared deadline, but nested-call
  rejection and an update during an in-flight call are not exercised here.
  There is no fleet scheduling, cancellation propagation, composed concurrency
  or usage accounting. Engine-local protections still apply; this runner does
  not prove aggregate production limits.
- Inputs/results are JSON. Patch-bound file/upload capabilities are not
  transferable and not exercised. No cross-patch writes, transactions, automatic
  retries or exactly-once guarantees are introduced.
- The small failure envelope inside a callback success is prototype-only.
  Production needs a stable validated contract and source error shaping. The
  demo exposes full bindings and traces deliberately, not access-filtered UI.
- Loopback controls are unauthenticated and the local server is a development
  tool. Do not expose it on a network or load real data into it. One person and
  one call at a time; simultaneous UI calls may interleave the displayed trace.

## Surface audit

Only the new prototype folder and root run command apply. Production wire/API,
CLI, dev runner/seed, product vocabulary, migrations, company resources,
first-party served pages, and package layout are unchanged. The new page is
throwaway patch content, not a new portal page. Calls/access/exposure each have
a reverse control and version selection includes rollback.

The issue and prototype PR record the exercised commit and execution evidence;
this README is the repeatable run contract, not a production implementation plan.
