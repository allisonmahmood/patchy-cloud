import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about Anthropic, from #1575's reading of its pages: a key scoped to
 * one workspace, since Patchy names none; spend caps and limits that stop calls; and its default
 * retention, which no request field changes.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "anthropic", label: "Anthropic", mark: "A" },
  connect: {
    getIt: {
      title: "Make an API key in a workspace",
      steps: [
        "In Anthropic's Console, make an API key for Patchy in the workspace its calls should use. Patchy names no workspace, so calls with a key outside one are refused.",
        "Calls spend on this key, and Patchy sets no spend ceiling. Anthropic stops them at the organization's monthly spend cap for its tier, or at a spend limit set on the organization or the workspace in its Console."
      ]
    },
    paste: {
      title: "Paste the key",
      fields: [
        {
          kind: "secret",
          name: "key",
          field: "key",
          label: "API key",
          hint: "Encrypted, and never shown again.",
          autocomplete: "new-password"
        }
      ]
    },
    once: {
      reads: "its models' answers",
      devReads: true,
      cannot: ["Nothing sent to a model, or answered, is kept by Patchy"],
      caveat:
        "The key's own data policy applies: Anthropic deletes API inputs and outputs within 30 days by default, and may keep what its safety systems flag for up to 2 years."
    },
    checks: false
  },
  credentials: (form) => Redacted.make((form.key ?? "").trim()),
  refusedAt: "key",
  model: { label: "Model" }
};
