import * as Models from "./Models.js";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about Azure OpenAI, from #1593's reading of Microsoft's pages: the
 * company's own resource, by its name and one of its keys, sealed together as typed; quotas that
 * are rate limits and budgets that only alert; and a role's model as a deployment's name.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "azure-openai", label: "Azure OpenAI", mark: "Az" },
  connect: {
    getIt: {
      title: "Find your resource and a key",
      steps: [
        "In the Azure portal, open your Azure OpenAI resource and copy one of its keys. Its name is the first part of its address, https://<name>.openai.azure.com. Azure Government resources aren't supported.",
        "Calls spend on this resource, and Patchy sets no spend ceiling. Azure's quotas limit each deployment's tokens and requests per minute, and its budgets only alert: they don't stop calls."
      ]
    },
    paste: {
      title: "Paste its name and key",
      fields: [
        {
          kind: "text",
          name: "resource",
          field: "resource",
          label: "Resource name",
          maxlength: 64,
          mono: true,
          exact: true,
          width: "md"
        },
        {
          kind: "secret",
          name: "key",
          field: "key",
          label: "Key",
          hint: "Encrypted with the name, and never shown again.",
          autocomplete: "new-password"
        }
      ]
    },
    once: {
      reads: "its deployments' answers",
      devReads: true,
      cannot: ["Nothing sent to a model, or answered, is kept by Patchy"],
      caveat:
        "The resource's own data policy applies: Azure keeps response data for 30 days by default, doesn't use prompts or completions to train foundation models without permission, and its abuse monitoring may keep flagged prompts and completions for human review."
    },
    checks: false
  },
  // Sealed as typed, whatever it holds: the store refuses a name Azure wouldn't give a resource.
  credentials: (form) =>
    Models.azureCredentials({
      resource: (form.resource ?? "").trim(),
      key: (form.key ?? "").trim()
    }),
  // Its decisions guide supports gpt-6-luna deployments only, which a deployment's name can't show.
  model: {
    label: "Deployment",
    hint: "The deployment's name in Azure.",
    decision:
      "A decision role takes a gpt-6-luna deployment, in a region Azure's decisions guide lists, which East US 2 isn't."
  }
};
