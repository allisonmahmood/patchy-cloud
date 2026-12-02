import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about OpenRouter, from #1603's reading of its pages and the owner's
 * choices on #1606: an API key, since a management key can't call models; spend bounded by the
 * limits set in OpenRouter on the key and its workspace, which count the account's own provider
 * keys only when switched on; and what the account's own settings decide, since Patchy sends no
 * data-policy field and switches web search off in each text call: a call may go to more than one
 * upstream provider, a workspace that locks search on or a model built to search still searches,
 * and keeping prompts and training on them are separate settings there. Replace key says a key
 * from another workspace brings that workspace's settings and billing, and Add role's Kind that
 * decisions run on an endpoint OpenRouter marks alpha.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "openrouter", label: "OpenRouter", mark: "OR" },
  connect: {
    getIt: {
      title: "Make an API key",
      steps: [
        "In OpenRouter, make an API key for Patchy. A management key can't call models.",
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
      also: [
        "A call may go to more than one upstream provider",
        "Calls search the web where the workspace locks search on, or the model is built to search"
      ],
      cannot: [
        "Nothing sent to a model, or answered, is kept by Patchy",
        "Patchy sends no data-policy field"
      ],
      caveat: "Keeping prompts and training on them are separate settings in OpenRouter."
    }
  },
  credentials: (form) => Redacted.make((form.key ?? "").trim()),
  model: { label: "Model" },
  kind: { decision: "OpenRouter marks decisions alpha." },
  replaceKey: {
    notice: "A key from another workspace brings that workspace's privacy settings and billing."
  }
};
