import { useEffect, useState } from "patchy/preact";
import { patchy } from "../patchy/_generated/client.js";

type Ticket = Awaited<ReturnType<typeof patchy.server.tickets.open>>[number];

export function App() {
  const [tickets, setTickets] = useState<ReadonlyArray<Ticket> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    patchy.server.tickets
      .open({})
      .then(setTickets)
      .catch((caught: unknown) =>
        setError(caught instanceof Error ? caught.message : String(caught))
      );
  }, []);

  return (
    <main class="desk">
      <h1>Open tickets</h1>
      {error !== null && <p class="error">{error}</p>}
      {tickets === null && error === null && <p class="muted">Reading the ops desk…</p>}
      {tickets !== null && tickets.length === 0 && <p class="muted">Nothing open.</p>}
      {tickets !== null && tickets.length > 0 && (
        <table>
          <tbody>
            {tickets.map((ticket) => (
              <tr key={ticket.id}>
                <td class="num">P{ticket.priority}</td>
                <td>{ticket.title}</td>
                <td class="muted">{ticket.assignee ?? "Unassigned"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
