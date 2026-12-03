import type { ModelRoleKind } from "@patchy/api";
import type * as Redacted from "effect/Redacted";
import type * as ConnectFrame from "../ConnectFrame.js";
import * as View from "../ConnectionsView.js";
import type * as Fields from "../Fields.js";
import * as AnthropicPage from "./AnthropicPage.js";
import * as AzureOpenAiPage from "./AzureOpenAiPage.js";
import * as BedrockPage from "./BedrockPage.js";
import * as Models from "./Models.js";
import * as OpenAiCompatiblePage from "./OpenAiCompatiblePage.js";
import * as OpenAiPage from "./OpenAiPage.js";
import * as OpenRouterPage from "./OpenRouterPage.js";

/**
 * What the Models page says about one model provider; the page around it is the same for every
 * one. A provider that lands adds its definition to `pages` and nothing to the page: its connect
 * page in the shared frame, how its fields become what the store seals, its word for a role's
 * model, and anything more its role dialogs and Replace key say. The kinds it serves are the
 * capability matrix's (`Models.serves`), never restated here.
 */
export interface ProviderPage {
  readonly integration: View.Integration;
  /**
   * Its connect page, without Name it: the first of its type is `main`, so a name is asked for,
   * beside its credentials, only once the company has one.
   */
  readonly connect: ConnectFrame.ConnectSpec;
  /**
   * Its connect fields as the credentials the store seals, whatever was typed: the store is what
   * refuses ones the provider doesn't take, naming the value at fault, which is a field's name, so
   * a typo reads under its field, never as a failure.
   */
  readonly credentials: (form: Fields.Submitted) => Redacted.Redacted<string>;
  /**
   * What a role's model is called on it, what it is, and what a decision role there takes, which
   * a form shows only where the role is, or may be, a decision role.
   */
  readonly model: { readonly label: string; readonly hint?: string; readonly decision?: string };
  /**
   * What it says of a decision role there: under Add role's Kind where one may be chosen, and
   * under a decision role's Provider in Edit role where it is among the choices.
   */
  readonly kind?: { readonly decision: string };
  /**
   * An info notice in its Replace key dialog, under what its roles do with the new key: what a new
   * key brings besides itself. A refusal in the dialog takes its place, at most one notice a page.
   */
  readonly replaceKey?: { readonly notice: string };
}

export const pages: { readonly [P in Models.Provider]: ProviderPage } = {
  openai: OpenAiPage.page,
  anthropic: AnthropicPage.page,
  "azure-openai": AzureOpenAiPage.page,
  bedrock: BedrockPage.page,
  openrouter: OpenRouterPage.page,
  "openai-compatible": OpenAiCompatiblePage.page
};

/** Models as the Integrations catalogue offers it to admins: Connect opens its own page. */
export const offer: View.Offer = {
  integration: { key: "models", label: "Models", mark: "AI" },
  line: "AI model calls on the company's own keys",
  href: View.modelsPath
};

const words: { readonly [K in ModelRoleKind]: string } = { decision: "Decision", text: "Text" };
/** A role's kind as the page names it. */
export const kindLabel = (kind: ModelRoleKind) => words[kind];

/** The kinds of role a provider serves, in the order the page offers them. */
export const kindsOf = (provider: Models.Provider): ReadonlyArray<ModelRoleKind> =>
  (["decision", "text"] as const).filter((kind) => Models.serves(provider, kind));

/** A provider as the Models page's list of providers to connect offers it: what roles it takes. */
export const providerOffer = (provider: Models.Provider): View.Offer => ({
  integration: pages[provider].integration,
  line: `${kindsOf(provider)
    .map((kind, index) => (index === 0 ? words[kind] : words[kind].toLowerCase()))
    .join(" and ")} roles`
});
