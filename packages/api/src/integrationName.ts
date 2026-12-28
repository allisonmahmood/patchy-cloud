import { integrationsCalled } from "./integrationSchemas.generated.js";

/**
 * An integration's stored name is for good: sealed credentials are bound to it, published versions
 * declare it and their code calls operations under it, none of which can change. Where people know
 * it by another, as they know IMAP as `email`, that is only what pages, the CLI and messages show
 * and take. These are the one place the two meet.
 */

/** What people and agents call an integration: `email` for `imap`, else its own name. */
export const integrationCalled = (name: string): string => integrationsCalled[name] ?? name;

const stored = new Map(Object.entries(integrationsCalled).map(([name, called]) => [called, name]));
/** The stored name of the integration someone named, whichever name they typed. */
export const integrationNamed = (typed: string): string => stored.get(typed) ?? typed;

/** A connection as people name it: `email/invoices`. */
export const connectionName = (connection: {
  readonly integration: string;
  readonly handle: string;
}): string => `${integrationCalled(connection.integration)}/${connection.handle}`;
