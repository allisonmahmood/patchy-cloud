import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about OpenRouter, from #1603's reading of its pages and #1606 as it
 * stands: an API key, since a management key can't call models; spend bounded by the key's own
 * credit limit or its workspace's budget; and a data policy that is the account's, since Patchy
 * sends no data-policy field, so its privacy settings come first.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "openrouter", label: "OpenRouter", mark: "OR" },
  connect: {
    getIt: {
      title: "Make an API key",
      steps: [
        "In OpenRouter, set the account's privacy settings first, then make an API key for Patchy. A management key can't call models.",
        "Calls spend on this key, and Patchy sets no spend ceiling. OpenRouter stops them at the key's own credit limit, or at a budget set on its workspace."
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
        "The account's own privacy settings apply: Patchy sends no data-policy field, so they decide which upstream providers see a prompt and whether those may keep it."
    },
    checks: false
  },
  credentials: (form) => Redacted.make((form.key ?? "").trim()),
  model: { label: "Model" }
};
