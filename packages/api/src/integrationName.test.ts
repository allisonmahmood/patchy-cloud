import { expect, it } from "@effect/vitest";
import { connectionName, integrationCalled, integrationNamed } from "./integrationName.js";
import { integrationKinds, integrationsCalled } from "./integrationSchemas.generated.js";

it("calls each integration by one name, and knows it by either", () => {
  expect(connectionName({ integration: "imap", handle: "invoices" })).toBe("email/invoices");
  expect(connectionName({ integration: "attio", handle: "crm" })).toBe("attio/crm");
  for (const name of integrationKinds) {
    expect(integrationNamed(name)).toBe(name);
    expect(integrationNamed(integrationCalled(name))).toBe(name);
  }
  // A public name that was another integration's would send what's typed to the wrong one.
  const called = integrationKinds.map(integrationCalled);
  expect(new Set(called).size).toBe(called.length);
  for (const name of Object.values(integrationsCalled))
    expect(integrationKinds).not.toContain(name);
});
