// PROTOTYPE: independent pricing patch; this is the only owner of pricing rules.
import { query, createGuest, t } from "../../patchy/src/server.ts";
const quote = query({
  args: { seats: t.integer() },
  result: t.json(),
  handler: async (ctx, { seats }) => {
    if (seats < 1 || seats > 1000) throw new Error("Choose 1–1000 seats");
    const unitPrice = seats >= 10 ? 18 : 24;
    return {
      seats,
      unitPrice,
      monthly: seats * unitPrice,
      currency: "USD",
      source: "pricing",
      revision: "synthetic-v1",
      viewer: ctx.viewer.user.id
    };
  }
});
export default createGuest({ pricing: { quote } });
