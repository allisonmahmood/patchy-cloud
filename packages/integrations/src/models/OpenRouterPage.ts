import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about OpenRouter, from #1603's reading of its pages and #1606 as it
 * stands: an API key, since a management key can't call models; spend bounded by the limits set
 * in OpenRouter on the key and its workspace, which count the account's own provider keys only
 * when switched on; and a data policy that is the account's, since Patchy sends no data-policy
 * field, so its privacy settings come first.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "openrouter", label: "OpenRouter", mark: "OR" },
  connect: {
    getIt: {
      title: "Make an API key",
      steps: [
        "In OpenRouter, set the account's privacy settings first, then make an API key for Patchy. A management key can't call models.",
        "Patchy calls OpenRouter's global address only, so a key whose guardrails allow only a regional one can't be used.",
        "Calls spend on this key, and Patchy sets no spend ceiling. The limits are the ones set in OpenRouter on the key and its workspace, and charges on the account's own provider keys count toward them only when that is switched on."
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
        "The account's own privacy settings apply: Patchy sends no data-policy field, so they decide which upstream providers see a prompt and whether those may keep or train on it."
    }
  },
  credentials: (form) => Redacted.make((form.key ?? "").trim()),
  model: { label: "Model" }
};
