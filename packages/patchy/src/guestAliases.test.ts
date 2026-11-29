import { assert, it } from "@effect/vitest";
import { decodeGuestAliases, encodeGuestAliases } from "./guestAliases.js";

it("reads an older release's builder aliases without losing Models role kinds", () => {
  assert.deepEqual(
    decodeGuestAliases(
      JSON.stringify({
        sharedStores: ["assets"],
        pidgeon: ["support"],
        attio: ["crm"],
        imap: [],
        github: [],
        notion: ["tasks"],
        models: { triage: "decision" }
      })
    ),
    {
      sharedStores: ["assets"],
      integrations: { support: "pidgeon", crm: "attio", tasks: "notion" },
      models: { triage: "decision" }
    }
  );
});

it("sends aliases both a current and an older release's builder can read", () => {
  const aliases = {
    sharedStores: ["assets"],
    integrations: { support: "pidgeon", tasks: "notion" },
    models: { triage: "decision" }
  } as const;
  const encoded = encodeGuestAliases(aliases);
  assert.deepEqual(decodeGuestAliases(encoded), aliases);
  const legacy = JSON.parse(encoded);
  assert.deepEqual(legacy.pidgeon, ["support"]);
  assert.deepEqual(legacy.notion, ["tasks"]);
  assert.deepEqual(legacy.models, { triage: "decision" });
});
