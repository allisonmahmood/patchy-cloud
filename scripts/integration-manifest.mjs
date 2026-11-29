/**
 * @typedef {{ name:string, symbol:string, schemaOrder?:number, kindOrder?:number,
 * client?:false|string, apiExports?:ReadonlyArray<string>, cli?:string, guest?:string,
 * dev?:string, testing?:string, details?:false|string, fallback?:true }} IntegrationRegistration
 */
/** Membership lives here. Ranks retain the order of released wire schemas. */
/** @type {ReadonlyArray<IntegrationRegistration>} */
export const integrations = [
  {
    name: "postgres",
    symbol: "Postgres",
    client: false,
    // Its refusals' details are what code narrowing on a code alone gets, as they were first.
    fallback: true,
    apiExports: ["postgres"],
    schemaOrder: 0,
    kindOrder: 0
  },
  { name: "posthog", symbol: "PostHog", client: false, schemaOrder: 1, kindOrder: 1 },
  // Only Pidgeon refuses idempotency_conflict, so code narrowing on that code alone gets its reasons.
  { name: "pidgeon", symbol: "Pidgeon", fallback: true, schemaOrder: 2, kindOrder: 2 },
  {
    name: "attio",
    symbol: "Attio",
    apiExports: ["attio", "attioSnapshot", "attioTypes"],
    schemaOrder: 3,
    kindOrder: 3
  },
  { name: "imap", symbol: "Imap", schemaOrder: 5, kindOrder: 4 },
  { name: "github", symbol: "Github", schemaOrder: 6, kindOrder: 5 },
  { name: "notion", symbol: "Notion", schemaOrder: 4, kindOrder: 7 }
];
