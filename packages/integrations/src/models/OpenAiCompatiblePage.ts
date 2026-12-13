import * as Models from "./Models.js";
import type * as ProviderPage from "./ProviderPage.js";

/**
 * What the Models page says about an OpenAI-compatible provider: a company's own gateway or hosted
 * models at an address its admin types, with a key, sealed together. What Patchy will and won't
 * dial is said as the pinned dial does it (`Network.ts`), for whoever reviews where a company's
 * input can go.
 */
export const page: ProviderPage.ProviderPage = {
  integration: { key: "openai-compatible", label: "OpenAI-compatible", mark: "API" },
  connect: {
    getIt: {
      title: "Find its address and a key",
      steps: [
        "Your gateway's or hosted models' address for OpenAI's Chat Completions protocol, as its documentation gives it, such as https://llm.example.com/v1, and an API key for it. Patchy calls it for text roles only: its model list can't show that it answers a decision.",
        "Patchy dials it only over https, on port 443, by its name, and only while that name resolves to addresses this Patchy allows. Private networks require a self-hosted instance with private connections enabled. Its certificate must be valid for the name. Patchy never follows a redirect from it, never reaches it through a proxy, and never sends its key to another address.",
        "Calls spend on this endpoint's account, and Patchy sets no spend ceiling: any limit is the endpoint's own."
      ]
    },
    paste: {
      title: "Paste its address and key",
      fields: [
        {
          kind: "text",
          name: "address",
          field: "address",
          label: "Address",
          placeholder: "https://llm.example.com/v1",
          maxlength: 2048,
          mono: true,
          exact: true
        },
        {
          kind: "secret",
          name: "key",
          field: "key",
          label: "API key",
          hint: "Encrypted with the address, and never sent anywhere else.",
          autocomplete: "new-password"
        }
      ]
    },
    once: {
      reads: "its models' answers",
      devReads: true,
      cannot: ["Nothing sent to a model, or answered, is kept by Patchy"],
      caveat:
        "The endpoint's own data policy applies: what it keeps, and where it sends a request on, is its own."
    }
  },
  // Sealed as typed, the address as Patchy keeps one where it can: the store refuses one Patchy
  // won't dial, naming the address.
  credentials: (form) =>
    Models.openAiCompatibleCredentials({
      address: form.address ?? "",
      key: (form.key ?? "").trim()
    }),
  model: { label: "Model", hint: "The model's name, as the endpoint takes it." }
};
