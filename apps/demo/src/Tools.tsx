import { useState } from "react";
import { colleagues, type Person } from "./brightline";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger"
});

export function Expenses({ viewer }: { viewer: Person }) {
  const [items, setItems] = useState([
    { name: "Studio lights", by: "Priya Shah", amount: 240, status: "Pending" },
    { name: "Team lunch", by: "Jordan Lee", amount: 86, status: "Pending" },
    { name: "Train tickets", by: "Marcus Chen", amount: 120, status: "Approved" }
  ]);
  return (
    <>
      <form
        className="entry"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const name = String(fields.get("name")).trim();
          const amount = Number(fields.get("amount"));
          setItems([{ name, amount, by: viewer.name, status: "Pending" }, ...items]);
          form.reset();
        }}
      >
        <input
          name="name"
          aria-label="Expense"
          placeholder="What did you buy?"
          required
          pattern=".*\S.*"
          maxLength={60}
        />
        <input
          name="amount"
          aria-label="Amount in dollars"
          placeholder="USD"
          type="number"
          step="0.01"
          min="0.01"
          max="999999"
          required
        />
        <button className="secondary">Submit expense</button>
      </form>
      <div aria-live="polite">
        {items.map((item, i) => (
          <div className="line expense" key={items.length - i}>
            <div>
              <strong>{item.name}</strong>
              <small>{item.by}</small>
            </div>
            <strong>{usd.format(item.amount)}</strong>
            {item.status === "Pending" ? (
              <div className="actions">
                {["Approve", "Reject"].map((action) => (
                  <button
                    key={action}
                    className={action === "Approve" ? "secondary" : "plain"}
                    aria-label={action + " " + item.name}
                    onClick={() =>
                      setItems(
                        items.map((row) =>
                          row === item
                            ? { ...row, status: action === "Approve" ? "Approved" : "Rejected" }
                            : row
                        )
                      )
                    }
                  >
                    {action}
                  </button>
                ))}
              </div>
            ) : (
              <span className={item.status === "Approved" ? "tag ok" : "tag"}>{item.status}</span>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

const stages = ["Lead", "Proposal", "Won"];
export function Pipeline() {
  const [deals, setDeals] = useState([
    { name: "Harbor & Pine", value: 12000, stage: "Lead" },
    { name: "Oak Studio", value: 8500, stage: "Lead" },
    { name: "Northwind", value: 24000, stage: "Proposal" },
    { name: "Cedar Works", value: 16000, stage: "Won" }
  ]);
  return (
    <div className="board">
      {stages.map((stage) => {
        const cards = deals.filter((deal) => deal.stage === stage);
        return (
          <section key={stage}>
            <div className="row" aria-live="polite">
              <b>{stage}</b>
              <small>{usd.format(cards.reduce((sum, deal) => sum + deal.value, 0))}</small>
            </div>
            {cards.map((deal) => (
              <div className="deal" key={deal.name}>
                <strong>{deal.name}</strong> {usd.format(deal.value)}
                <select
                  aria-label={"Stage for " + deal.name}
                  value={stage}
                  onChange={(e) => {
                    const next = e.target.value;
                    setDeals(
                      deals.map((card) => (card === deal ? { ...card, stage: next } : card))
                    );
                  }}
                >
                  {stages.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

interface Post {
  from: string;
  to: string;
  text: string;
  likes: string[];
}
export function Kudos({ viewer }: { viewer: Person }) {
  const [posts, setPosts] = useState<Post[]>([
    {
      from: "Priya Shah",
      to: "Marcus Chen",
      text: "That launch went so smoothly. Thanks for jumping in!",
      likes: ["Jordan Lee"]
    },
    {
      from: "Sofia Alvarez",
      to: "Priya Shah",
      text: "Loved the new Brightline pitch deck!",
      likes: []
    }
  ]);
  return (
    <>
      <form
        className="entry"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const fields = new FormData(form);
          setPosts([
            {
              from: viewer.name,
              to: String(fields.get("to")),
              text: String(fields.get("message")).trim(),
              likes: []
            },
            ...posts
          ]);
          form.reset();
        }}
      >
        <select aria-label="Give kudos to" name="to">
          {colleagues
            .filter((p) => p !== viewer)
            .map((p) => (
              <option key={p.name}>{p.name}</option>
            ))}
        </select>
        <input
          aria-label="Message"
          name="message"
          required
          pattern=".*\S.*"
          maxLength={180}
          placeholder="What made your day?"
        />
        <button className="secondary">Post kudos</button>
      </form>
      <div aria-live="polite">
        {posts.map((post, i) => {
          const liked = post.likes.includes(viewer.name);
          return (
            <div className="line post" key={posts.length - i}>
              <div>
                <small>
                  {post.from} → {post.to}
                </small>
                {post.text}
              </div>
              <button
                className="secondary"
                aria-label={"Like kudos for " + post.to}
                aria-pressed={liked}
                onClick={() => {
                  const likes = liked
                    ? post.likes.filter((p) => p !== viewer.name)
                    : [...post.likes, viewer.name];
                  setPosts(posts.map((p) => (p === post ? { ...p, likes } : p)));
                }}
              >
                ♥ {post.likes.length}
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}
