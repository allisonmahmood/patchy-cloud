// THROWAWAY #1689: the caller owns the order, never the shipping calculation.
import { action, t } from "../../patchy/src/server.ts";
export function modules(callPatch) {
  return {
    order: {
      total: action({
        args: { zone: t.enum(["local", "national"]), items: t.integer() },
        result: t.json(),
        handler: async (_ctx, args) => {
          const subtotal = args.items * 2500;
          const shipping = await callPatch("pat_shipping", "shipping.quote", args);
          if (!shipping.ok) return { subtotal, dependency: shipping };
          return { subtotal, shipping: shipping.value, total: subtotal + shipping.value.cents };
        }
      })
    }
  };
}
