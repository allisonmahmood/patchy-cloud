// PROTOTYPE: independent sales patch. No pricing rules or source imports.
import { action, createGuest, t } from "../../patchy/src/server.ts";
const proposal = action({
  args: { seats: t.integer() },
  result: t.json(),
  handler: async (ctx, { seats }) => {
    const quote = await ctx.prototypeCall("pat_pricing", "pricing.quote", { seats });
    return {
      heading: `Proposal for ${seats} seats`,
      summary: `$${quote.monthly}/month; $${quote.monthly * 12}/year`,
      quote
    };
  }
});
export default createGuest({ sales: { proposal } });
