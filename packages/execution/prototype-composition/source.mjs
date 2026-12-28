// THROWAWAY #1689: owned and bundled independently of the caller.
import { query, t } from "../../patchy/src/server.ts";
export const exposure = {
  name: "shipping.quote",
  description: "Quote synthetic shipping in cents."
};
export function modules(version) {
  return {
    shipping: {
      quote: query({
        description: exposure.description,
        args: { zone: t.enum(["local", "national"]), items: t.integer() },
        result: t.object({
          cents: t.integer(),
          service: t.text(),
          revision: t.integer(),
          viewer: t.text()
        }),
        handler: async (ctx, { zone, items }) => {
          if (items < 1 || items > 100) throw new Error("Unsupported parcel size");
          const rates =
            version === 1 ? { local: 400, national: 900 } : { local: 600, national: 1200 };
          return {
            cents: rates[zone] + items * 75,
            service: "Synthetic ground",
            revision: version,
            viewer: ctx.viewer.user.id
          };
        }
      })
    }
  };
}
