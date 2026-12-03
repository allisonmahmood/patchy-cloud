/**
 * Models: a patch's action asks a company's model role, and the role is mapped by an admin to a
 * provider, the company's key for one model provider, and a model id there. Roles are connections
 * of the public `models` integration. Providers are connections the store keeps under their own
 * integrations, never offered to a builder, declared by a patch or read as a `Connection`.
 */
import { type Integration, integrations, type ModelRoleKind } from "@patchy/api";
import { DNS_NAME } from "@patchy/core";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/**
 * The host's Models switch, `PATCHY_MODELS`: `true` is on; `false`, unset or empty is off, as a
 * host secret holds an unused setting; anything else stops the launch. Off, the store reads and
 * makes no role or provider, as a release before Models, and discovery offers and answers none.
 */
export const enabled = Config.Literals(["true", "false", ""], "PATCHY_MODELS").pipe(
  Config.withDefault(""),
  Config.map((value) => value === "true")
);

/** Every model provider this release can keep a key for; one integration literal each. */
export const providers = [
  "openai",
  "anthropic",
  "azure-openai",
  "bedrock",
  "openrouter",
  "openai-compatible"
] as const;
export const Provider = Schema.Literals(providers);
export type Provider = typeof Provider.Type;
/** Each provider by the name an admin knows it by, for what Patchy says of it. */
export const labels: { readonly [P in Provider]: string } = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  "azure-openai": "Azure OpenAI",
  bedrock: "Amazon Bedrock",
  openrouter: "OpenRouter",
  "openai-compatible": "OpenAI-compatible"
};

/** One provider's way to serve one role kind, as its documentation gives it. */
interface Capability {
  readonly endpoint: string;
  readonly credentials: string;
  /** The model ids that can serve it, or `any` the provider serves there. */
  readonly models: "any" | ReadonlyArray<string>;
  /** Which models a typed output is sent to natively, where the provider says. */
  readonly typed?: string | ReadonlyArray<string>;
  /**
   * Where the provider lists the models that can serve it, a read of its catalog and no model
   * call: what the admin page suggests a role's model from and checks it against when the role is
   * saved.
   */
  readonly listing?: string;
  readonly documentation: string;
  readonly typedDocumentation?: string;
}

/**
 * What each provider can serve, by role kind, from its own documentation: the endpoint a call
 * goes to, the credentials it takes and the models that can serve it. A provider and kind missing
 * here can't serve a role: no role of that kind is made or remapped onto it, and a decision call
 * is sent only to a listed model. Each row names the page it was read from.
 */
export const capabilities = {
  openai: {
    decision: {
      endpoint: "POST https://api.openai.com/v1/decisions",
      credentials: "API key, as a bearer token",
      /** "gpt-6-luna is the only currently supported model." */
      models: ["gpt-6-luna"],
      documentation: "https://developers.openai.com/api/docs/guides/decisions"
    },
    text: {
      endpoint: "POST https://api.openai.com/v1/responses",
      credentials: "API key, as a bearer token",
      /** Any model the Responses API serves; `max_output_tokens` is at least 16. */
      models: "any",
      /**
       * A typed output (strict `json_schema`) is documented for "gpt-4o-mini, gpt-4o-2024-08-06
       * and later", a lower bound rather than a list, so it isn't checked before sending: a
       * model that refuses it answers 400, which reaches the handler as `invalid_request`. Within
       * the guide's limits on a schema's strings and nesting a typed output goes as structured
       * output, and past any of them as JSON asked for in the instructions, as on Azure; either way
       * it is checked on the host. The limits are 120,000 characters across every property name,
       * definition name, enum value and const value, 15,000 across one enum's values when it has
       * more than 250, and 10 levels of nesting, counted on the JSON Schema structured output would
       * send, a character as a UTF-8 byte and a level as each object, array or `anyOf` layer, since
       * the guide defines neither. Its limits on object properties and enum values are past what
       * Patchy's own bounds on an output allow. A schema within them can still be one a model
       * refuses: the guide lists `minimum` and `maximum`, which a whole number carries, among the
       * keywords fine-tuned models don't support.
       */
      typed: "gpt-4o-mini, gpt-4o-2024-08-06 and later",
      documentation:
        "https://developers.openai.com/api/reference/resources/responses/methods/create/",
      typedDocumentation: "https://developers.openai.com/api/docs/guides/structured-outputs"
    }
  },
  /** Anthropic has no decision endpoint, so it serves text roles alone. */
  anthropic: {
    text: {
      endpoint: "POST https://api.anthropic.com/v1/messages",
      /**
       * Sent as `Authorization: Bearer`, the one credential. A key not scoped to a workspace
       * must also name one in `anthropic-workspace-id`, which Patchy doesn't send, so the key
       * an admin connects is one scoped to a workspace.
       */
      credentials: "API key scoped to one workspace, as a bearer token",
      /**
       * Any model the Messages API serves. `max_tokens` is required and counts the model's
       * thinking as well as its answer; thinking is on by default on Claude 5 models.
       */
      models: "any",
      /**
       * The models documented for structured outputs (`output_config.format`, no beta header);
       * a typed output to any other model asks for JSON in the instructions instead, and both
       * are checked on the host. Never a tool. To a listed model it goes natively only when its
       * JSON Schema is an object at its root with every node typed, within the documentation's
       * schema complexity limits: at most 24 parameters outside `required`, and 16 that use
       * `anyOf` or a list of types. Otherwise it asks for JSON too. Patchy makes every field
       * required, so it is the 16 that can bind: a nullable field is one node that counts, and an
       * enum of a single value, which converts to an `anyOf`, is another.
       */
      typed: [
        "claude-fable-5-2",
        "claude-mythos-5-2",
        "claude-fable-5-1",
        "claude-mythos-5-1",
        "claude-fable-5",
        "claude-mythos-5",
        "claude-mythos-preview",
        "claude-opus-5-5",
        "claude-opus-5",
        "claude-sonnet-5-5",
        "claude-sonnet-5",
        "claude-haiku-5-5",
        "claude-haiku-4-5-20251001",
        "claude-opus-4-8",
        "claude-opus-4-7",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-opus-4-5-20251101",
        "claude-sonnet-4-5-20250929"
      ],
      documentation: "https://platform.claude.com/docs/en/api/messages/create",
      typedDocumentation: "https://platform.claude.com/docs/en/build-with-claude/structured-outputs"
    }
  },
  /**
   * Azure OpenAI serves both kinds at the company's own resource, whose name makes the address.
   * Its generated v1 OpenAPI document leaves the decisions path out; the Decisions guide shows it.
   */
  "azure-openai": {
    decision: {
      endpoint: "POST https://{resource}.openai.azure.com/openai/v1/decisions",
      credentials: "The resource's name and one of its keys, the key in the api-key header",
      /**
       * A deployment's name. The guide supports `gpt-6-luna` deployments alone, in the regions
       * where it is available save East US 2, and a deployment's name doesn't say which model it
       * serves, so a decision is sent to any: one that can't decide, or a region without the
       * endpoint, is Azure's to refuse. Microsoft gives no decisions-specific status for either,
       * so its answer reads as any refusal does: a key, filter or rate refusal by its own code,
       * and an otherwise unclassified 4xx, such as a 400 or 404, as `invalid_request`.
       */
      models: "any",
      documentation: "https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/decisions"
    },
    text: {
      endpoint: "POST https://{resource}.openai.azure.com/openai/v1/responses",
      credentials: "The resource's name and one of its keys, the key in the api-key header",
      /**
       * A deployment's name, which the admin chose in Azure, stands in for the model. The v1 API
       * lists no deployments, and Azure Resource Manager's listing is addressed by subscription
       * and resource group, which the resource's name and key don't give, so no name is suggested
       * or checked when a role is saved.
       */
      models: "any",
      /**
       * Structured outputs are documented for listed models and versions, and a deployment's name
       * doesn't say which model it serves, so a typed output within the documented limits always
       * goes as structured output (`text.format`, strict `json_schema`); past them it asks for
       * JSON in the instructions, as on Bedrock. Either way it is checked on the host. The page's
       * limits are "up to 100 object properties total, with up to five levels of nesting", and it
       * defines neither count, so they are read the careful way, on the JSON Schema structured
       * output would send: every object's properties at any depth, at most 100; and at most five
       * levels, each object, array or `anyOf` layer one, the root's own object included, so a
       * nullable, an `anyOf` around its value, is a level of its own. A shape that asks for JSON
       * still answers; one sent natively past the real limit wouldn't. The page lists `minimum` and
       * `maximum` among the keywords it doesn't support, so a whole number goes as
       * `type: "integer"` alone, without the safe-integer range Effect's schema adds, which the
       * host's check enforces; no other keyword it lists is sent. As on OpenAI, a deployment
       * that refuses the format is the provider's to refuse, and a 4xx reaches the handler as
       * `invalid_request`: a role has no setting for it, and one request per call leaves no second
       * try another way.
       */
      typed: "the models and versions listed for structured outputs",
      documentation: "https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/responses",
      typedDocumentation:
        "https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/structured-outputs"
    }
  },
  /** Amazon Bedrock has no decision endpoint, so it serves text roles alone. */
  bedrock: {
    text: {
      /** Converse, at the Bedrock Runtime endpoint of the region an admin chose. */
      endpoint: "POST https://bedrock-runtime.{region}.amazonaws.com/model/{modelId}/converse",
      /**
       * Each request signed with Signature Version 4 for service `bedrock` in that region, by an
       * IAM user's long-term access key. Converse needs `bedrock:InvokeModel` on the model or
       * inference profile and on the project; Patchy names none, so that is the account's
       * default project. The check on connect needs `bedrock:ListFoundationModels` alone, so a
       * key can pass it and still be refused a call.
       */
      credentials: "Region, an IAM user's access key id and secret access key, signed (SigV4)",
      /**
       * A base model's id, an inference profile's id, or either's ARN, as Converse takes them.
       * `inferenceConfig.maxTokens` caps the answer.
       */
      models: "any",
      /**
       * No model gets a typed output natively: the documentation gives structured outputs'
       * support on each model's own card, by model and endpoint, and some families need request
       * fields of their own. A typed output asks for JSON in the instructions on every model and
       * is checked on the host. Never a tool.
       */
      documentation:
        "https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html",
      typedDocumentation:
        "https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html"
    }
  },
  /**
   * OpenRouter serves both kinds at its one address, a model named by its author and slug
   * (`ModelId` and `names`), each request sent on to one of the providers that host the model.
   */
  openrouter: {
    decision: {
      endpoint: "POST https://openrouter.ai/api/alpha/decisions",
      credentials: "API key, as a bearer token",
      /**
       * The models its list gives for `output_modalities=decisions`, such as
       * `typesafe/jev-1.14`. A slug doesn't say whether it decides, so a decision is sent to any:
       * one whose endpoints can't serve the questions answers 400 before anything goes upstream,
       * which reaches the handler as `invalid_request`.
       */
      models: "any",
      listing: "GET https://openrouter.ai/api/v1/models?output_modalities=decisions",
      documentation: "https://openrouter.ai/docs/guides/features/decisions"
    },
    text: {
      endpoint: "POST https://openrouter.ai/api/v1/chat/completions",
      credentials: "API key, as a bearer token",
      /**
       * Any model its list gives, text models by default. `max_tokens` caps it, and
       * `provider.require_parameters` routes it only to an endpoint that takes every parameter
       * sent, since under default routing an endpoint ignores one it doesn't take; most endpoints
       * the pages show advertise `max_tokens`, some `max_completion_tokens` alone. A model none of
       * whose endpoints takes them answers 503, the errors page's status for no provider meeting a
       * request's routing, `source_unavailable`; or 404, as routing the account's own provider
       * rules leave nothing to answers, `invalid_request`.
       */
      models: "any",
      /**
       * Structured outputs are supported per endpoint, so a typed output always goes as structured
       * output (`response_format`, strict `json_schema`), sent only to an endpoint that takes it,
       * and is checked on the host. OpenRouter documents no schema limits of its own; an
       * upstream's 4xx reaches the handler as `invalid_request`.
       */
      typed: "the endpoints whose supported parameters list structured_outputs",
      /**
       * Text models that serve Chat Completions: `endpoints` alone considers every output modality,
       * so the list asks for text too.
       */
      listing:
        "GET https://openrouter.ai/api/v1/models?output_modalities=text&endpoints=/api/v1/chat/completions",
      documentation: "https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion",
      typedDocumentation: "https://openrouter.ai/docs/guides/features/structured-outputs"
    }
  },
  /**
   * A company's own gateway or hosted models at the address its admin typed, speaking OpenAI's
   * Chat Completions protocol, which its reference defines: the address is the API's base, such as
   * `https://llm.example.com/v1`, reached only through the pinned dial (`Network.ts`). A gateway is
   * the company's own software, so nothing past the protocol's documented shape is assumed of it.
   * Text roles alone: its free check lists models, which can't show that it answers a decision.
   */
  "openai-compatible": {
    text: {
      endpoint: "POST {address}/chat/completions",
      credentials: "Its https address on port 443 and an API key, as a bearer token",
      /**
       * Any model the gateway serves. `max_tokens` caps it: the reference deprecates it for
       * `max_completion_tokens`, which OpenAI's own reasoning models need, but it is the cap the
       * protocol's other servers take, and OpenAI is its own provider here.
       */
      models: "any",
      /**
       * No endpoint is assumed to take structured outputs (`response_format`), which one that lists
       * models and answers text may still refuse: a typed output asks for JSON in the instructions
       * and is checked on the host, as on Bedrock. Never a tool.
       */
      listing: "GET {address}/models",
      documentation:
        "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create"
    }
  }
} as const satisfies {
  readonly [P in Provider]: { readonly [K in ModelRoleKind]?: Capability };
};

/** Whether a provider can serve roles of a kind at all. */
export const serves = (provider: Provider, kind: ModelRoleKind): boolean =>
  Object.hasOwn(capabilities[provider], kind);

const table: {
  readonly [P in Provider]: { readonly [K in ModelRoleKind]?: Pick<Capability, "models"> };
} = capabilities;
/**
 * The models a provider documents for a kind of role, where it lists them, as OpenAI does for
 * decisions; undefined where any model it serves will do, or where a model's name can't say,
 * as an Azure deployment's can't.
 */
export const listedModels = (
  provider: Provider,
  kind: ModelRoleKind
): ReadonlyArray<string> | undefined => {
  const models = table[provider][kind]?.models;
  return models === undefined || models === "any" ? undefined : models;
};

/** Every kind of connection the store keeps: the public integrations and the providers. */
export type Kind = Integration | Provider;

/** What this release's store knows, by its Models switch. */
export const known = (on: boolean): ReadonlyArray<Kind> =>
  on ? [...integrations, ...providers] : integrations.filter((kind) => kind !== "models");

/**
 * A model id as its provider names it, such as `gpt-5-mini`, `claude-haiku-5-5`,
 * `openai/gpt-5-mini` on a router or an inference profile's ARN: no spaces, at most 200
 * characters.
 */
export const ModelId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/)
);
export const isModelId = Schema.is(ModelId);
/**
 * An OpenRouter model's id, its author and its slug, as its models API addresses one
 * (`/api/v1/model/{author}/{slug}`): `openai/gpt-5-mini`, or a variant such as
 * `liquid/lfm-2.5-2.6b:free`.
 */
const authorAndSlug = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:@+-]*$/;
/** The routers others built that OpenRouter documents or lists, by author and slug. */
const routers = new Set(["nvidia/switchyard", "typesafe/jev-router", "switchpoint/router"]);
/**
 * Why a model can't be a role's: an id its provider doesn't name a model by (`form`), on
 * OpenRouter not its author and slug; the variant that adds a web search to every call (`search`,
 * `:online`, alone or among others); a name in OpenRouter's own `openrouter/` namespace, which
 * holds its routers, tools and previews rather than a provider's model (`openrouter`); or a router,
 * which picks a different model for each call while a role maps to one (`router`): any author's
 * `auto`, which Jev routes among that author's models, and `nvidia/switchyard`,
 * `typesafe/jev-router` and `switchpoint/router`.
 */
export type Ineligible = "form" | "search" | "openrouter" | "router";
/**
 * Why `model` can't be a role's model on `provider`, or undefined when it can; OpenRouter's ids
 * are compared lowercased. The one rule, checked when the store makes or moves a role, when the
 * dev runner seeds one, and by the adapter before any call is sent, so no mapping kept from before
 * a rule reaches the provider.
 */
export const ineligible = (provider: Provider, model: string): Ineligible | undefined => {
  if (!isModelId(model)) return "form";
  if (provider !== "openrouter") return undefined;
  if (!authorAndSlug.test(model)) return "form";
  const [base = "", ...variants] = model.toLowerCase().split(":");
  if (variants.includes("online")) return "search";
  const [author, slug] = base.split("/");
  if (author === "openrouter") return "openrouter";
  return slug === "auto" || routers.has(base) ? "router" : undefined;
};

/**
 * An Azure OpenAI resource's name, which Azure makes the subdomain of its address,
 * `https://<name>.openai.azure.com`: 2 to 64 letters, digits and hyphens, starting and ending with
 * a letter or a digit. An admin names the resource, never a host.
 */
export const AzureResource = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])$/)
);
/** Azure OpenAI's credentials, sealed together: the resource's name and one of its keys. */
export const AzureCredentials = Schema.Struct({
  resource: AzureResource,
  key: Schema.NonEmptyString
});
export type AzureCredentials = typeof AzureCredentials.Type;
const azureJson = Schema.fromJsonString(AzureCredentials);
const decodeAzure = Schema.decodeUnknownOption(azureJson, { onExcessProperty: "error" });
/** The two fields as given, unchecked, so an admin's typo reaches the store's refusal. */
const encodeAzure = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ resource: Schema.String, key: Schema.String }))
);
/**
 * Azure OpenAI's credentials sealed as the store keeps them, from whatever name and key an admin
 * gave: it never throws, and the store refuses them (`credentialsProblem`) unless they name a
 * resource as Azure does.
 */
export const azureCredentials = (value: {
  readonly resource: string;
  readonly key: string;
}): Redacted.Redacted<string> => Redacted.make(encodeAzure(value));
/** Sealed Azure OpenAI credentials as they read, or none when they aren't. */
export const readAzureCredentials = (sealed: Redacted.Redacted<string>) =>
  decodeAzure(Redacted.value(sealed));

/**
 * An AWS region code, such as `us-east-1` or `us-gov-west-1`: the form of every region Bedrock's
 * endpoints page lists, each served at `bedrock-runtime.<region>.amazonaws.com`. An admin picks
 * a region, never a host. China's `cn-` regions are served at `amazonaws.com.cn`, so they aren't
 * one; the European Sovereign Cloud's and the ISO partitions' codes aren't in this form at all.
 */
export const Region = Schema.String.check(Schema.isPattern(/^(?!cn-)[a-z]{2}(-gov)?-[a-z]+-\d+$/));

/**
 * What an admin connects Amazon Bedrock with, sealed together as one provider's credentials: the
 * region its calls go to, and an IAM user's long-term access key: its id (word characters, 16 to
 * 128 of them, as IAM documents it, and never `ASIA`, the prefix of a temporary key from AWS STS,
 * which needs a session token Patchy doesn't take) and a secret access key that isn't blank.
 */
export const BedrockCredentials = Schema.Struct({
  region: Region,
  accessKeyId: Schema.String.check(Schema.isPattern(/^(?!ASIA)\w{16,128}$/)),
  secretAccessKey: Schema.String.check(Schema.isPattern(/\S/))
});
export type BedrockCredentials = typeof BedrockCredentials.Type;
const decodeBedrock = Schema.decodeUnknownOption(Schema.fromJsonString(BedrockCredentials), {
  onExcessProperty: "error"
});
/** The three values as typed, before anything checks them. */
const BedrockFields = Schema.Struct({
  region: Schema.String,
  accessKeyId: Schema.String,
  secretAccessKey: Schema.String
});
const encodeFields = Schema.encodeSync(Schema.fromJsonString(BedrockFields));

/**
 * Bedrock's three values as the one sealed string a provider keeps, as an admin typed them:
 * nothing is checked here, so the store and the check on connect, which read them back, refuse
 * any that aren't in AWS's form.
 */
export const bedrockCredentials = (fields: typeof BedrockFields.Type): Redacted.Redacted<string> =>
  Redacted.make(encodeFields(fields));
/** A provider's credentials as Bedrock's three values, or none when they aren't. */
export const readBedrockCredentials = (credentials: Redacted.Redacted<string>) =>
  decodeBedrock(Redacted.value(credentials));

/**
 * An OpenAI-compatible provider's address as Patchy keeps it, from what an admin typed, or none
 * when Patchy won't dial it: `https` alone, on port 443, by a DNS name as IMAP's mail servers are
 * named (`DNS_NAME`), never an IP address, with no user, password, query or fragment, not even an
 * empty one, at most 2,048 characters. It is read from the string as typed, since the URL parser
 * quietly drops an empty query or user and rewrites a name: what Patchy keeps is what was typed,
 * but for the name in lower case, `:443` and trailing slashes. The path, such as `/v1`, is the
 * API's base. Whether the name resolves to a public address is the dial's to check, every time.
 */
export const canonicalAddress = (value: string): string | undefined => {
  const typed = value.trim();
  if (typed.length > 2048) return undefined;
  const parts = /^https:\/\/([^/?#@:\\]+)(?::443)?(\/[^?#\\]*)?$/i.exec(typed);
  if (parts === null || !URL.canParse(typed)) return undefined;
  const host = parts[1]!.toLowerCase();
  const path = (parts[2] ?? "").replace(/\/+$/, "");
  const url = new URL(typed);
  // Anything the parser would rewrite, such as a Unicode name, a dot segment or an escape, isn't kept.
  if (!DNS_NAME.test(host) || url.hostname !== host || url.pathname.replace(/\/+$/, "") !== path)
    return undefined;
  return `https://${host}${path}`;
};
/** An OpenAI-compatible provider's credentials, sealed together: its address and its key. */
export const OpenAiCompatibleCredentials = Schema.Struct({
  address: Schema.String.check(
    Schema.makeFilter(
      (value: string) => canonicalAddress(value) === value || "Not an address Patchy keeps."
    )
  ),
  key: Schema.NonEmptyString
});
export type OpenAiCompatibleCredentials = typeof OpenAiCompatibleCredentials.Type;
const decodeOpenAiCompatible = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpenAiCompatibleCredentials),
  { onExcessProperty: "error" }
);
const OpenAiCompatibleFields = Schema.Struct({ address: Schema.String, key: Schema.String });
const encodeOpenAiCompatible = Schema.encodeSync(Schema.fromJsonString(OpenAiCompatibleFields));
const decodeOpenAiCompatibleFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpenAiCompatibleFields)
);
/**
 * An OpenAI-compatible provider's credentials sealed as the store keeps them: the address as
 * `canonicalAddress` writes it where it can, else as typed, so the store refuses it naming the
 * address; the key as typed. It never throws.
 */
export const openAiCompatibleCredentials = (value: {
  readonly address: string;
  readonly key: string;
}): Redacted.Redacted<string> =>
  Redacted.make(
    encodeOpenAiCompatible({
      address: canonicalAddress(value.address) ?? value.address,
      key: value.key
    })
  );
/** Sealed OpenAI-compatible credentials as they read, or none when they aren't. */
export const readOpenAiCompatibleCredentials = (sealed: Redacted.Redacted<string>) =>
  decodeOpenAiCompatible(Redacted.value(sealed));

/** A key as a request header carries it: 1 to 512 printable characters, no spaces or breaks. */
const isKey = (value: string) => /^[\x21-\x7e]{1,512}$/.test(value);
const isRegion = Schema.is(Region);
const isResource = Schema.is(AzureResource);
const decodeAzureFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ resource: Schema.String, key: Schema.String }))
);
const decodeBedrockFields = Schema.decodeUnknownOption(Schema.fromJsonString(BedrockFields));

/**
 * Where a provider's calls go besides its key: an Azure OpenAI resource, a Bedrock region, or an
 * OpenAI-compatible provider's address.
 */
export interface Destination {
  readonly value: "resource" | "region" | "address";
  /** Its name; undefined where the stored credentials don't say, which Replace key refuses. */
  readonly name: string | undefined;
  /**
   * Whether today's rules take that name, so a new key can be sealed with it: an older release
   * took names this one refuses, such as a China region.
   */
  readonly supported: boolean;
}

// Read as stored, by no rule of today's form: a name an older release took is still the one kept.
const readResource = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ resource: Schema.NonEmptyString }))
);
const readRegion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ region: Schema.NonEmptyString }))
);
const readAddress = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ address: Schema.NonEmptyString }))
);

/**
 * Where a provider's credentials send its roles' input, which Replace key keeps: a new key would
 * otherwise move it to another resource or region without anyone choosing that. None for a
 * provider whose key alone decides; for one whose credentials don't say, a destination without
 * a name, never none.
 */
export const destinationOf = (
  provider: Provider,
  credentials: Redacted.Redacted<string>
): Destination | undefined => {
  const stored = Redacted.value(credentials);
  switch (provider) {
    case "azure-openai": {
      const name = Option.getOrUndefined(Option.map(readResource(stored), (read) => read.resource));
      return { value: "resource", name, supported: name !== undefined && isResource(name) };
    }
    case "bedrock": {
      const name = Option.getOrUndefined(Option.map(readRegion(stored), (read) => read.region));
      return { value: "region", name, supported: name !== undefined && isRegion(name) };
    }
    // The key is bound to the address it was checked at, so a new key keeps it, and moving it is
    // its own change.
    case "openai-compatible": {
      const name = Option.getOrUndefined(Option.map(readAddress(stored), (read) => read.address));
      return {
        value: "address",
        name,
        supported: name !== undefined && canonicalAddress(name) === name
      };
    }
    default:
      return undefined;
  }
};

/** Which of a provider's values a refusal is about, so the form says it under that field. */
export type CredentialsValue =
  "key" | "resource" | "region" | "address" | "accessKeyId" | "secretAccessKey";
/** Why credentials aren't ones their provider takes, and which value it is about. */
export interface CredentialsProblem {
  readonly reason: "form" | "temporary";
  readonly value: CredentialsValue;
}

/**
 * Why credentials aren't ones their provider takes, or undefined when they are, before they are
 * kept and as the check on connect reads them. OpenAI's, Anthropic's and OpenRouter's are a key a
 * request header can carry, read only by the provider. Azure OpenAI's name a resource as Azure
 * does, with such a key. Bedrock's are its three values, `temporary` for an access key from AWS
 * STS and `form` for anything else. An OpenAI-compatible provider's are an address Patchy will dial
 * (`canonicalAddress`) with such a key. Each names the first value at fault.
 */
export const credentialsProblem = (
  provider: Provider,
  credentials: Redacted.Redacted<string>
): CredentialsProblem | undefined => {
  const form = (value: CredentialsValue): CredentialsProblem => ({ reason: "form", value });
  switch (provider) {
    case "openai":
    case "anthropic":
    case "openrouter":
      return isKey(Redacted.value(credentials)) ? undefined : form("key");
    case "azure-openai": {
      const typed = Option.getOrUndefined(decodeAzureFields(Redacted.value(credentials)));
      if (typed === undefined || !isResource(typed.resource)) return form("resource");
      if (!isKey(typed.key)) return form("key");
      return Option.isSome(readAzureCredentials(credentials)) ? undefined : form("resource");
    }
    case "bedrock": {
      if (Option.isSome(readBedrockCredentials(credentials))) return undefined;
      const typed = Option.getOrUndefined(decodeBedrockFields(Redacted.value(credentials)));
      if (typed === undefined) return form("region");
      // A temporary key is named as one first: no other value would make it work.
      if (typed.accessKeyId.startsWith("ASIA"))
        return { reason: "temporary", value: "accessKeyId" };
      if (!isRegion(typed.region)) return form("region");
      if (!/^\w{16,128}$/.test(typed.accessKeyId)) return form("accessKeyId");
      // Each value in form, the three together aren't: something beside them, read with the region.
      return /\S/.test(typed.secretAccessKey) ? form("region") : form("secretAccessKey");
    }
    case "openai-compatible": {
      const typed = Option.getOrUndefined(
        decodeOpenAiCompatibleFields(Redacted.value(credentials))
      );
      if (typed === undefined || canonicalAddress(typed.address) !== typed.address)
        return form("address");
      if (!isKey(typed.key)) return form("key");
      return Option.isSome(readOpenAiCompatibleCredentials(credentials))
        ? undefined
        : form("address");
    }
  }
};
