import { useState } from "react";
import { createRoot } from "react-dom/client";
import mark from "../../../favicon.svg";
import { Demo, Faces } from "./Demo";
import { people, type Tool } from "./brightline";
import "./style.css";

function LandingPage() {
  const [screen, setScreen] = useState<"home" | "choose" | Tool>("home");
  const reset = () => setScreen("choose");
  return (
    <main>
      <header className="mast">
        <div className="brand">
          <img src={mark} alt="" />
          Patchy <span>Cloud</span>
        </div>
        {screen === "choose" ? (
          <button className="plain" onClick={() => setScreen("home")}>
            Back to intro
          </button>
        ) : screen !== "home" ? (
          <button className="plain" onClick={reset}>
            <span aria-hidden="true">↺</span> Start over
          </button>
        ) : (
          <span className="note">Interactive demo</span>
        )}
      </header>
      {screen !== "home" ? (
        <Demo selection={screen} choose={setScreen} reset={reset} />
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
            <button className="primary" onClick={() => setScreen("expenses")}>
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
