// The desk reads its tickets from the ops database on the server. It writes nothing yet: the
// connection allows writes, and the next step is to add them.
import { action, t } from "../patchy/_generated/server.js";

/** The open tickets, highest priority first. */
export const open = action({
  readOnly: true,
  args: {},
  result: t.array(
    t.object({
      id: t.text(),
      title: t.text(),
      priority: t.integer(),
      assignee: t.nullable(t.text()),
      openedAt: t.text()
    })
  ),
  handler: async (ctx) => {
    const page = await ctx.connections.ops.tickets.list({
      eq: { status: "open" },
      orderBy: { column: "priority", direction: "asc" },
      limit: 100
    });
    return page.rows.map((ticket) => ({
      id: ticket.id,
      title: ticket.title,
      priority: ticket.priority,
      assignee: ticket.assignee,
      openedAt: ticket.opened_at
    }));
  }
});
