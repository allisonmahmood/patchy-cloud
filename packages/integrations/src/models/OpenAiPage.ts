import * as Redacted from "effect/Redacted";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about OpenAI. The spend and data words follow OpenAI's own pages, as
 * #1493 and #1510 read them: Patchy sends no storage setting, so the key's own policy applies.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "openai", label: "OpenAI", mark: { logo: "openai" } },
  connect: {
    getIt: {
      title: "Make an API key",
      steps: [
        "In OpenAI's platform, make an API key for Patchy.",
        "Calls spend on this key, and Patchy sets no spend ceiling."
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
        "The key's own data policy applies: OpenAI keeps text response application state for at least 30 days by default, unless the organization or project has zero data retention."
    },
    checks: false
  },
  credentials: (form) => Redacted.make((form.key ?? "").trim()),
  // OpenAI's Decisions guide: "gpt-6-luna is the only currently supported model."
  model: { label: "Model", decision: "A decision role takes gpt-6-luna." }
};
