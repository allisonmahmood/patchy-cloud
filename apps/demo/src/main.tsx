import { useState } from "react";
import { createRoot } from "react-dom/client";
import mark from "../../../favicon.svg";
import { Demo, Faces } from "./Demo";
import { people } from "./brightline";
import "./style.css";

function LandingPage() {
  const [open, setOpen] = useState(false);
  return (
    <main>
      <header className="mast">
        <div className="brand">
          <img src={mark} alt="" />
          Patchy <span>Cloud</span>
        </div>
        {open ? (
          <button className="plain" onClick={() => setOpen(false)}>
            <span aria-hidden="true">↺</span> Start over
          </button>
        ) : (
          <span className="note">Interactive demo</span>
        )}
      </header>
      {open ? (
        <Demo />
      ) : (
        <section className="hero">
          <div>
            <h1>
              From your laptop
              <br />
              to <em>your team.</em>
            </h1>
            <p>
              Built a tool with your AI agent? Ask it to put it on Patchy. Your team gets a private
              link, ready to use.
            </p>
            <button className="primary" onClick={() => setOpen(true)}>
              Try a demo <span aria-hidden="true">→</span>
            </button>
            <small>No sign-in needed</small>
          </div>
          <div className="art" aria-hidden="true">
            <div className="mini">
              <div className="bar">
                <i className="lights" />
                brightline / expenses
              </div>
              <div className="sketch">
                <b>Expense approvals</b>
                {["Studio lights", "Team lunch", "Train tickets"].map((item, i) => (
                  <div className="line" key={item}>
                    <span>{item}</span>
                    <strong>{["$240", "$86", "$120"][i]}</strong>
                    <span className={i === 1 ? "tag" : "tag ok"}>
                      {i === 1 ? "Pending" : "Approved"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div className="stamp">✓ Live on Patchy</div>
            <div className="crew">
              <Faces members={people.slice(1)} /> Brightline
            </div>
          </div>
        </section>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<LandingPage />);
