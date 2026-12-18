# Throwaway composition demo · #1689

Question: can a sales patch call an independently running pricing patch and use
its answer, without a source browser tab?

From the repository root, after `pnpm install`:

```sh
pnpm exec bun --conditions=development packages/execution/prototype-composition/run.mjs
```

Open the printed loopback URL. Click Small team, Volume discount, Disable pricing
calls, Restore calls. Small team returns $72/month and $864/year; volume returns
$216/month and $2592/year. Disable refuses the dependent operation; restore
recovers without resetting the seat input. Ctrl-C stops both workerd processes.
No external services, production credentials, database or source tab are needed.

The page shows the complete result, source/caller bindings, hashes, process IDs
and fixed initiating viewer. `source.mjs` owns pricing; `caller.mjs` imports no
source code and multiplies the returned monthly price to produce its annual
proposal. Both use actual tier 2 SDK handlers, bundled separately and bound to
separate instances of the existing execution loader. The source receives a real
invoke over the existing engine protocol. The broker never computes pricing.

Verdict: the execution boundary supports this small direct call. This is **not a
published Patchy feature**: the local host binds synthetic patch/version IDs;
there are no portal patches, CLI discovery or publish path. The throwaway esbuild
plugin adds `ctx.prototypeCall` to bundled SDK code only. Its custom callback
operation is handled exclusively by this demo host. Source exposure is a host
allowlist for one query. The supplied viewer is fixed synthetic data, not an
authenticated session. Disable/restore illustrates a control, not authorization.

Production work remains: source-owned exposure and schema contracts, generated
client/declarations, current access to both patches, live-version admission,
deadline and concurrency accounting, direct-call guard, dependency/lifecycle
warnings, discovery and the real-source developer workflow. The source here is
a pure query; this says nothing about mutation transactions, integration actions,
effect uncertainty or transferable file handles. Error detail collapses through
the existing SDK action failure, so it is not the proposed stable failure contract.
The trace is in memory and shared by page requests; use one demo viewer at a time.
No tests or production wiring were added. Do not merge or deploy this branch.
