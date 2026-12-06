#!/usr/bin/env node
// Invented external-process fixture. Never reads the developer's Codex home or history.
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
const trace = (kind) => {
  let rows = [];
  try {
    rows = JSON.parse(readFileSync(process.env.PATCHY_TEST_TRACE, "utf8"));
  } catch {}
  rows.push(kind);
  writeFileSync(process.env.PATCHY_TEST_TRACE, JSON.stringify(rows));
};
const lines = createInterface({ input: process.stdin });
if (process.argv[2] === "exec") {
  let text = "";
  for await (const line of lines) text += line;
  trace("analysis");
  if (!process.argv.includes("mcp_servers.patchy.enabled=false")) process.exit(2);
  if (!process.argv.includes("--ephemeral") || !process.argv.includes("read-only")) process.exit(2);
  const lesson = {
    correction: "An invented authored preference.",
    context: "An invented triage task.",
    guidance: "Keep actionable rows visible.",
    appliesWhen: "Dense operational triage.",
    basis: "stated"
  };
  console.log(
    JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        text: JSON.stringify({
          lesson:
            process.env.PATCHY_TEST_OMIT === "true" && text.includes("keep triage rows visible")
              ? null
              : lesson
        })
      }
    })
  );
  process.exit(0);
}
const turn = "018f0300-0000-7000-8000-000000000001";
const client = (n) => `018f0300-0000-7000-8000-${String(n).padStart(12, "0")}`;
const entry = (n, text, clientId = client(n)) => ({
  turnId: turn,
  item: { type: "userMessage", id: `item-${n}`, clientId, content: [{ type: "text", text }] }
});
let state = {};
try {
  state = JSON.parse(readFileSync(process.env.PATCHY_TEST_MEMORY, "utf8"));
} catch {}
const save = () => writeFileSync(process.env.PATCHY_TEST_MEMORY, JSON.stringify(state));
for await (const line of lines) {
  const frame = JSON.parse(line);
  if (!frame.id) continue;
  trace(frame.method);
  const p = frame.params;
  let result = {};
  if (frame.method === "config/read")
    result = {
      config: { mcp_servers: { patchy: { url: `${process.env.PATCHY_TEST_API_URL}/mcp` } } }
    };
  if (frame.method === "thread/start") result = { thread: { id: "ephemeral-transport" } };
  if (frame.method === "thread/list")
    result = {
      data: p.archived
        ? []
        : (process.env.PATCHY_TEST_OVERLAP === "true"
            ? ["invented-fork", "invented-thread"]
            : ["invented-thread"]
          ).map((id) => ({ id, cwd: process.env.PATCHY_TEST_REPO, source: "cli" })),
      nextCursor: null
    };
  if (frame.method === "thread/items/list")
    result = {
      data: p.cursor
        ? [entry(3, "PRIVATE SOURCE: a second useful preference.")]
        : [
            entry(0, "Unsupported legacy message", null),
            entry(1, "PRIVATE SOURCE: keep triage rows visible."),
            entry(4, "x".repeat(60001)),
            entry(2, "Forgotten evidence must stay forgotten.")
          ],
      nextCursor: p.cursor ? null : "next-page"
    };
  if (frame.method === "mcpServer/tool/call") {
    const a = p.arguments;
    let value = {};
    if (p.tool === "open_patch")
      value = {
        tools: [
          "agent.resolveEvent",
          "agent.remember",
          "agent.edit",
          "agent.forget",
          "agent.inspect"
        ]
      };
    if (p.tool === "read_patch") {
      if (a.tool === "agent.status")
        value = {
          result: {
            writeFence: "invented-fence",
            historyImport: process.env.PATCHY_TEST_UNSUPPORTED !== "true",
            unresolvedHistorySuppression: process.env.PATCHY_TEST_UNRESOLVED === "true"
          }
        };
      if (a.tool === "agent.importSources")
        value = {
          result: {
            observations:
              process.env.PATCHY_TEST_OVERLAP === "true"
                ? [
                    {
                      eventKey: "manual:known",
                      sourceReference:
                        process.env.PATCHY_TEST_LEGACY_ALIAS === "true"
                          ? "codex://threads/invented-thread/items/item-1"
                          : `codex://threads/invented-thread/turns/${turn}/messages/${client(1)}`
                    }
                  ]
                : [],
            cursor: null
          }
        };
    }
    if (p.tool === "change_patch") {
      trace(a.tool);
      const key = a.args.eventKey;
      if (a.tool === "agent.resolveEvent")
        value = {
          result: {
            outcome: key.endsWith(client(2))
              ? "forgotten"
              : state[key] ||
                  (process.env.PATCHY_TEST_OVERLAP === "true" &&
                    key.endsWith(client(1)) &&
                    a.args.aliases.includes("manual:known"))
                ? "active"
                : "new",
            lessonId: null,
            revision: null
          }
        };
      if (a.tool === "agent.remember") {
        state[key] ??= {
          lessonId: `lesson${Object.keys(state).length + 1}`,
          observationId: `observation${Object.keys(state).length + 1}`,
          revision: 1,
          outcome: "created"
        };
        save();
        value = { result: state[key] };
      }
    }
    result = { structuredContent: value };
  }
  console.log(JSON.stringify({ id: frame.id, result }));
}
