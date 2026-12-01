import { describe, expect, it } from "vitest";
import { encodeRecent } from "@patchy/api";
import type { Patches } from "@patchy/patches";
import type { InvocationLog } from "@patchy/runtime";
import { renderLog } from "./log.js";

const at = new Date("2026-11-28T00:00:00Z");
const patch: Patches.Patch = {
  id: "pat_1",
  companyId: "cmp_1",
  companyHandle: "acme",
  name: "support",
  ownerUserId: "usr_1",
  audience: { kind: "company" },
  title: "Support",
  currentVersionId: "ver_1",
  repoOrg: null,
  repoName: null,
  createdAt: at.toISOString(),
  updatedAt: at.toISOString(),
  lifecycleRevision: "1",
  state: "live",
  retiredAt: null,
  retiredBy: null,
  deletedAt: null,
  deletedBy: null,
  purgeAt: null,
  reassignedAt: null,
  reassignedBy: null,
  description: "",
  descriptionUpdatedAt: null,
  descriptionUpdatedBy: null,
  lastChangedAt: null,
  lastChangedBy: null,
  disabledAt: null,
  disabledReason: null
};
const invocation: InvocationLog.Invocation = {
  id: "inv_1",
  companyId: "cmp_1",
  patchId: "pat_1",
  versionId: "ver_1",
  handler: "email.send",
  kind: "action",
  initiatingViewerId: "usr_1",
  agent: null,
  effectivePrincipal: "usr_1",
  parentId: null,
  outcome: "failure",
  outcomeCode: "source_unavailable",
  correlationId: "cor_1",
  startedAt: at,
  deadline: at,
  settledAt: at,
  durationMs: 1,
  guestMs: 1,
  dbMs: 0,
  callbacks: 1,
  argsBytes: 0,
  resultBytes: 0,
  attempts: 1,
  logLines: [],
  replyDelivered: true
};
const render = (name: string, resource: string | null) =>
  renderLog({
    patch,
    title: "Support",
    now: at.getTime(),
    names: {
      people: new Map(),
      versions: new Map(),
      connections: new Map([["conn_1", "pidgeon/support"]])
    },
    entries: [
      {
        invocation,
        truncated: false,
        tree: [
          {
            type: "call",
            id: "call_1",
            parentId: "inv_1",
            at,
            name,
            kind: null,
            resource,
            effectivePrincipal: "usr_1",
            outcome: "success",
            outcomeCode: null,
            durationMs: 1,
            attempts: 1,
            rowCount: null,
            connectionId: "conn_1",
            logLines: []
          }
        ]
      }
    ],
    next: null,
    windowEnded: false,
    before: undefined,
    filter: {},
    choices: { handlers: [], viewerIds: [] }
  });

describe("invocation log connection text", () => {
  it("keeps legacy text for all existing providers", () => {
    for (const [op, resource, expected] of [
      ["postgres.list", '"public"."customers"', "customers.list"],
      ["posthog.query", "daily", "query daily"],
      ["pidgeon.write", "messages.send Order", "messages.send Order"],
      ["attio.listRecords", "deals", "deals.listRecords"],
      ["imap.scanMessages", null, "scanMessages"],
      ["github.listRuns", "platform.api", "platform.api.listRuns"]
    ] as const)
      expect(render(op, resource)).toContain(`pidgeon/support.${expected}`);
  });

  it("uses the marked line without adding provider formatting and escapes once", () => {
    const html = render("pidgeon.write", encodeRecent(["messages.send", "<Order & receipt>"]));
    expect(html).toContain("pidgeon/support.messages.send &lt;Order &amp; receipt&gt;");
    expect(html).not.toContain("&amp;lt;");
    expect(html).not.toContain("@patchy/recent/1:");
  });
});
