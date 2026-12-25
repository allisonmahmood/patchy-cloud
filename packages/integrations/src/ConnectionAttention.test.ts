import { idFor } from "@patchy/core";
import { describe, expect, it } from "vitest";
import { attention } from "./ConnectionAttention.js";
import * as ConnectionStore from "./ConnectionStore.js";

const shared = {
  companyId: "cmp_attention",
  description: "",
  mode: "company" as const,
  blockGuests: false,
  credentialRevision: 1,
  metadataRevision: 1,
  lastTestedAt: null,
  lastDiscoveredAt: null,
  createdBy: "usr_admin"
};
const postgres = (
  id: string,
  status: "connected" | "disconnected"
): ConnectionStore.Connection => ({
  ...shared,
  id,
  handle: id,
  status,
  integration: "postgres",
  display: { host: "db.example.com", port: 5432, database: "sales", role: "reader" }
});
const imap = (
  id: string,
  paused: boolean,
  host = "imap.example.com"
): ConnectionStore.Connection => ({
  ...shared,
  id,
  handle: id,
  status: "connected",
  integration: "imap",
  display: {
    host,
    port: 993,
    security: "tls",
    username: "invoices@example.com",
    ...(paused
      ? {
          paused: { at: "2026-11-07T10:00:00.000Z", reply: "AUTHENTICATIONFAILED", during: "call" }
        }
      : {})
  },
  sending: null
});
const used = (count: number): ConnectionStore.Usage => ({
  ...ConnectionStore.unused,
  usedBy: Array.from({ length: count }, (_, index) => `patch-${index}`),
  declared: count > 0
});

const attio = (id: string): ConnectionStore.Connection => ({
  ...shared,
  id,
  handle: id,
  status: "disconnected",
  integration: "attio",
  display: {
    workspace: { id: "ws_1", name: "Brightline", slug: "brightline" },
    keyHint: "a1b2",
    scopes: [],
    writable: {
      scopes: ["record_permission:read-write"],
      by: "usr_admin",
      at: "2026-11-06T10:00:00.000Z",
      during: "test"
    }
  }
});

const pidgeon = (id: string, display: { readonly test: boolean }): ConnectionStore.Connection => ({
  ...shared,
  id,
  handle: id,
  status: "connected",
  integration: "pidgeon",
  display: { email: `${id}@example.com`, inboxId: `inb_${id}`, access: "send", test: display.test }
});

/** A model role on a provider in `provider` state, or on one this release doesn't know. */
const role = (
  id: string,
  status: "connected" | "disconnected",
  provider: "connected" | "disconnected" | null
): ConnectionStore.Connection => ({
  ...shared,
  id,
  handle: id,
  status,
  integration: "models",
  display: {},
  role: {
    kind: "decision",
    model: "gpt-5-mini",
    providerId: "conn_openai",
    provider: provider === null ? null : { integration: "openai", handle: "main", status: provider }
  }
});

describe("what needs an admin among a company's connections", () => {
  it("names a stopped connection with what it stops and its fix, and leaves choices alone", () => {
    const found = attention(
      [
        postgres("warehouse", "connected"),
        postgres("orders", "disconnected"),
        postgres("legacy", "disconnected"),
        imap("support", false),
        imap("invoices", true),
        attio("partners")
      ],
      new Map([
        ["orders", used(2)],
        ["invoices", used(1)],
        ["warehouse", used(3)]
      ])
    );
    expect(found).toEqual([
      {
        id: "partners",
        name: "attio/partners",
        mark: { logo: "attio" },
        problem: "Disconnected: this key can now write",
        fix: { label: "Reconnect…", href: "/settings/integrations/partners" }
      },
      {
        id: "invoices",
        name: "email/invoices",
        mark: { icon: "mail" },
        problem: "Paused: the mail server refused the password",
        detail: "1 patch can't read it",
        fix: { label: "Replace password…", href: "/settings/integrations/invoices/rotate" }
      },
      {
        id: "orders",
        name: "postgres/orders",
        mark: { logo: "postgres" },
        problem: "Disconnected",
        detail: "2 patches can't read it",
        fix: { label: "Reconnect…", href: "/settings/integrations/orders" }
      }
    ]);
  });

  it("marks a mailbox on Gmail's server with Gmail's logo, and any other with the envelope", () => {
    expect(
      attention([imap("studio", true, "imap.gmail.com"), imap("support", true)], new Map()).map(
        ({ name, mark }) => [name, mark]
      )
    ).toEqual([
      ["email/studio", { logo: "gmail" }],
      ["email/support", { icon: "mail" }]
    ]);
  });

  it("names a Pidgeon test key only while live patches use it", () => {
    expect(
      attention(
        [
          pidgeon("billing", { test: false }),
          pidgeon("hello", { test: true }),
          pidgeon("sandbox", { test: true })
        ],
        new Map([["hello", used(2)]])
      )
    ).toEqual([
      {
        id: "hello",
        name: "pidgeon/hello",
        mark: { logo: "pidgeon" },
        problem: "Test key: mail stays in Pidgeon",
        detail: "2 patches use it",
        fix: { label: "Replace key…", href: "/settings/integrations/hello/rotate" }
      }
    ]);
  });

  it("names a paused role and a paused provider while live patches call them, each resumed on the Models page", () => {
    const models = "/settings/integrations/models";
    expect(
      attention(
        [
          role("triage", "connected", "disconnected"),
          role("routing", "connected", "disconnected"),
          role("waiting", "disconnected", "disconnected"),
          role("summaries", "disconnected", "connected"),
          role("resting", "disconnected", "connected"),
          role("drafts", "connected", null)
        ],
        new Map([
          // Two roles on the paused provider, one patch calling both: named once.
          ["triage", used(2)],
          ["routing", used(1)],
          // Paused itself, it is named on its own, its provider's pause aside.
          ["waiting", used(3)],
          ["summaries", used(1)],
          ["drafts", used(1)]
        ])
      )
    ).toEqual([
      {
        id: "summaries",
        name: "models/summaries",
        mark: "AI",
        problem: "Paused",
        detail: "1 patch can't call it",
        fix: { label: "Resume…", href: `${models}#${idFor("role", "summaries")}` }
      },
      {
        id: "waiting",
        name: "models/waiting",
        mark: "AI",
        problem: "Paused",
        detail: "3 patches can't call it",
        fix: { label: "Resume…", href: `${models}#${idFor("role", "waiting")}` }
      },
      {
        id: "conn_openai",
        // By its type, as the Models page names it, never its integration and hidden handle.
        name: "OpenAI",
        mark: { logo: "openai" },
        problem: "Paused: its roles have stopped",
        detail: "2 patches can't call its roles",
        fix: { label: "Resume…", href: `${models}#${idFor("provider", "conn_openai")}` }
      }
    ]);
  });

  it("names sending that stopped, without saying patches can't read the mailbox", () => {
    const halted = imap("orders", false);
    if (halted.integration !== "imap") throw new Error("not a mailbox");
    const found = attention(
      [
        {
          ...halted,
          sending: {
            host: "smtp.example.com",
            port: 465,
            username: "orders@example.com",
            address: "orders@example.com",
            name: null,
            saveCopy: true,
            revision: "snd_1",
            paused: { at: "2026-11-07T10:00:00.000Z", reply: "535 5.7.8 Bad credentials" }
          }
        }
      ],
      new Map([["orders", used(2)]])
    );
    expect(found).toEqual([
      {
        id: "orders",
        name: "email/orders",
        mark: { icon: "mail" },
        problem: "Sending stopped: the SMTP server refused the login",
        fix: { label: "Change sending…", href: "/settings/integrations/orders/access" }
      }
    ]);
  });
});
