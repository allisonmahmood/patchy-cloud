import { useEffect, useReducer, useRef, useState } from "react";
import {
  canOpen,
  colleagues,
  company,
  owner,
  people,
  reduce,
  start,
  tools,
  type Audience,
  type Person,
  type State,
  type Tool
} from "./brightline";
import { Expenses, Pipeline, Kudos } from "./Tools";

export function Faces({ members }: { members: readonly Person[] }) {
  return (
    <span className="faces" aria-hidden="true">
      {members.map((person) => (
        <span key={person.name} className={"face " + person.color}>
          {person.name
            .split(" ")
            .map((part) => part[0])
            .join("")}
        </span>
      ))}
    </span>
  );
}

function Share({
  audience,
  save,
  reset
}: {
  audience: Audience;
  save: (a: Audience) => void;
  reset: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState(audience);
  const options: Audience[] = [company, ...colleagues.map((p) => p.team)];
  return (
    <>
      <button
        autoFocus
        className="secondary"
        onClick={() => {
          setChoice(audience);
          dialog.current?.showModal();
        }}
      >
        Share
      </button>
      <dialog ref={dialog} aria-labelledby="share-title">
        <form method="dialog" onSubmit={() => save(choice)}>
          <h2 id="share-title">Who can open this tool?</h2>
          <label>
            Share with
            <select value={choice} onChange={(e) => setChoice(e.target.value as Audience)}>
              {options.map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
          </label>
          <div aria-live="polite">
            {people
              .filter((p) => canOpen(p, choice))
              .map((p) => (
                <div className="member" key={p.name}>
                  <Faces members={[p]} />
                  {p.name} <small>{p.team}</small>
                </div>
              ))}
          </div>
          <div className="actions">
            <button type="button" className="plain" onClick={reset}>
              Start over
            </button>
            <button type="button" className="plain" onClick={() => dialog.current?.close()}>
              Cancel
            </button>
            <button className="primary">Save access</button>
          </div>
        </form>
      </dialog>
    </>
  );
}

const progress = {
  preparing: "Preparing your tool…",
  publishing: "Publishing to Brightline’s private cloud…",
  securing: "Checking who can open it…"
};

function Agent({ state, deploy, reset }: { state: State; deploy: () => void; reset: () => void }) {
  const { tool, phase, viewer } = state;
  const preview = phase === "preview";
  const message = preview
    ? "Your tool is running on this laptop. Ready to share it?"
    : phase === "live"
      ? viewer === owner
        ? "Your tool is live. Choose who can open it, then try a teammate’s view."
        : "Switch back to You to change who has access."
      : progress[phase];
  return (
    <div className="agent">
      <span aria-hidden="true" className="star">
        ✦
      </span>
      <div role="status" aria-atomic="true">
        <small>{preview ? tools[tool].prompt : "Deploy this to Patchy"}</small>
        <div>
          <b>Agent</b> {message}
        </div>
      </div>
      {phase === "live" && (
        <button className="secondary" onClick={reset}>
          Try another
        </button>
      )}
      {preview && (
        <button className="primary" onClick={deploy}>
          Deploy this to Patchy <span aria-hidden="true">↑</span>
        </button>
      )}
    </div>
  );
}

function Run({ selection, reset }: { selection: Tool; reset: () => void }) {
  const [state, dispatch] = useReducer(reduce, selection, start);
  const { tool, phase, viewer, audience } = state;
  const live = phase === "live";
  const allowed = canOpen(viewer, audience);
  const members = people.filter((p) => canOpen(p, audience));
  useEffect(() => {
    if (phase === "preview" || phase === "live") return;
    const timer = window.setTimeout(() => dispatch({ type: "advance", from: phase }), 750);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const Sample = { expenses: Expenses, pipeline: Pipeline, kudos: Kudos }[tool];
  return (
    <div className="window">
      <div className="bar">
        <i className="lights" aria-hidden="true" />
        <code>{live ? "cloud.patchyhq.com/brightline/" + tool : "localhost:3000"}</code>
        <span className={live ? "tag ok" : "tag"}>{live ? "● Live" : "Only you"}</span>
      </div>
      {live && (
        <div className="access">
          <div className="audience">
            <Faces members={members} />
            <strong>{audience}</strong>
          </div>
          {viewer === owner && (
            <Share
              reset={reset}
              audience={audience}
              save={(a) => dispatch({ type: "share", audience: a })}
            />
          )}
          <label>
            View as
            <select
              value={viewer.name}
              onChange={(e) =>
                dispatch({ type: "view", person: people.find((p) => p.name === e.target.value)! })
              }
            >
              {people.map((p) => (
                <option value={p.name} key={p.name}>
                  {p.name} · {p.team}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <div className="canvas">
        <div hidden={!allowed}>
          <h2>{tools[tool].name}</h2>
          <Sample viewer={viewer} />
        </div>
        {!allowed && (
          <div className="denied" role="status">
            <h2>Access denied</h2>
            <p>
              {viewer.name} isn’t on the {audience} team. A link alone doesn’t give access.
            </p>
            <button className="secondary" onClick={() => dispatch({ type: "view", person: owner })}>
              Back to your view
            </button>
          </div>
        )}
      </div>
      <Agent reset={reset} state={state} deploy={() => dispatch({ type: "deploy" })} />
    </div>
  );
}

export function Demo({
  selection,
  choose,
  reset
}: {
  selection: Tool | "choose";
  choose: (tool: Tool) => void;
  reset: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const choosing = selection === "choose";
  useEffect(() => {
    heading.current?.focus();
  }, [choosing]);
  return (
    <section className="demo">
      <div className="intro">
        <h1 ref={heading} tabIndex={-1}>
          {choosing ? "Choose a prompt" : "Try Patchy at Brightline"}
        </h1>
        <small>Simulation · Sample data stays in this tab</small>
      </div>
      {choosing && <p>Pick a tool to start fresh with Brightline’s sample data.</p>}
      <div className={choosing ? "choices" : "prompts"} role="group" aria-label="Choose a prompt">
        {(Object.keys(tools) as Tool[]).map((id) => (
          <button
            key={id}
            aria-label={tools[id].prompt}
            aria-pressed={choosing ? undefined : id === selection}
            onClick={() => choose(id)}
          >
            {choosing ? (
              <>
                {tools[id].prompt}
                <span aria-hidden="true">→</span>
              </>
            ) : (
              <>
                <span className="long">{tools[id].prompt}</span>
                <span className="short">{tools[id].short}</span>
              </>
            )}
          </button>
        ))}
      </div>
      {selection !== "choose" && <Run key={selection} selection={selection} reset={reset} />}
    </section>
  );
}
