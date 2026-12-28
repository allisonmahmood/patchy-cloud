/**
 * @typedef {object} IntegrationRegistration
 * @property {string} name Its kind, and its folder's and modules' name.
 * @property {string} [called] What people and agents call it and type, `email/invoices`, when not `name`.
 *   Its `name` stays what connections, sealed credentials, published manifests and wire operations
 *   keep, none of which can be renamed; typed, both work.
 * @property {string} symbol Its name in identifiers, such as `NotionDeclaration`.
 * @property {number} [schemaOrder] Its place in the released schema unions.
 * @property {number} [kindOrder] Its place in the released list of connection kinds.
 * @property {false} [client] Patches call it through the shared connection client, not its own `<name>.ts`.
 * @property {ReadonlyArray<string>} [apiExports] Its `@patchy/api` modules, when not `<name>` and `<name>Snapshot`.
 * @property {true} [fallback] Code narrowing on a refusal's code alone gets its `Fallback` details.
 * @property {true} [requiredMetadata] Stored declaration metadata always has its key, as it did first.
 * @property {true} [paused] Its connection detail says since when its server refused the credentials.
 * @property {string} [label] What people and the CLI call it, when not its wire table's label.
 * @property {true} [testing] Shared test fixtures start from its own `Testing.ts` layer, not its Source's.
 * @property {true} [simple] It connects through `SimpleLifecycle` with its Source, not its own `Lifecycle.ts`.
 */
/** Membership lives here. Ranks retain the order of released wire schemas. */
/** @type {ReadonlyArray<IntegrationRegistration>} */
export const integrations = [
  {
    name: "postgres",
    symbol: "Postgres",
    client: false,
    simple: true,
    // Its refusals' details are what code narrowing on a code alone gets, as they were first.
    fallback: true,
    apiExports: ["postgres"],
    requiredMetadata: true,
    schemaOrder: 0,
    kindOrder: 0
  },
  {
    name: "posthog",
    symbol: "PostHog",
    client: false,
    simple: true,
    requiredMetadata: true,
    schemaOrder: 1,
    kindOrder: 1
  },
  // Only Pidgeon and IMAP refuse idempotency_conflict, for the same three reasons, so code narrowing
  // on that code alone gets Pidgeon's.
  { name: "pidgeon", symbol: "Pidgeon", fallback: true, schemaOrder: 2, kindOrder: 2 },
  {
    name: "attio",
    symbol: "Attio",
    apiExports: ["attio", "attioSnapshot", "attioTypes"],
    schemaOrder: 3,
    kindOrder: 3
  },
  {
    name: "imap",
    called: "email",
    symbol: "Imap",
    paused: true,
    testing: true,
    schemaOrder: 5,
    kindOrder: 4
  },
  { name: "github", symbol: "Github", testing: true, schemaOrder: 6, kindOrder: 5 },
  { name: "notion", symbol: "Notion", schemaOrder: 4, kindOrder: 7 }
];
