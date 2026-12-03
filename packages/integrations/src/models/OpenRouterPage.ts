import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about OpenRouter, from #1603's reading of its pages and the owner's
 * choices on #1606: an API key, since a management key can't call models; spend bounded by the
 * limits set in OpenRouter on the key and its workspace, which count the account's own provider
 * keys only when switched on; and what the account's own settings decide, since Patchy sends no
 * data-policy field: a call may go to more than one upstream provider, and keeping prompts and
 * training on them are separate settings there. Of web search, only this is known: a text request
 * asks for the web plugin off, which a workspace default with "Prevent overrides" on beats; a
 * decision request has no field to ask with; and a model built to search searches. So calls may
 * search where the workspace turns search on. Replace key says a key from another workspace or
 * account brings its own privacy settings, limits and billing; and Add role's Kind, and Edit role's
 * Provider for a decision role it is among the choices for, that decisions run on an endpoint
 * OpenRouter marks alpha.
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
        "Calls may search the web where the workspace turns search on, or the model is built to search"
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
  // OpenRouter bills and sets the data policy per account; each workspace has its own guardrails,
  // which may only be stricter, its plugin and routing defaults and its budgets. So a key from
  // another workspace brings its guardrails and limits, and one from another account its billing.
  replaceKey: {
    notice:
      "A key from another workspace or account brings its own privacy settings, limits and billing."
  }
};
