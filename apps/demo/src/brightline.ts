export const owner = { name: "You", team: "Creator", color: "green" };
export const colleagues = [
  { name: "Sofia Alvarez", team: "Operations", color: "yellow" },
  { name: "Marcus Chen", team: "Engineering", color: "blue" },
  { name: "Priya Shah", team: "Design", color: "pink" },
  { name: "Jordan Lee", team: "Sales", color: "purple" }
] as const;
export const people = [owner, ...colleagues];
export type Person = (typeof people)[number];
export const company = "Everyone at Brightline";
export type Audience = typeof company | (typeof colleagues)[number]["team"];
export const canOpen = (person: Person, audience: Audience) =>
  person === owner || audience === company || person.team === audience;

export const tools = {
  expenses: {
    short: "Expenses",
    name: "Expense approvals",
    prompt: "Build me an expense approval tool."
  },
  pipeline: { short: "Pipeline", name: "Sales pipeline", prompt: "Build me a sales pipeline." },
  kudos: { short: "Kudos", name: "Team kudos", prompt: "Build me a team kudos wall." }
};
export type Tool = keyof typeof tools;
const next = {
  preview: "preparing",
  preparing: "publishing",
  publishing: "securing",
  securing: "live"
} as const;
type Phase = keyof typeof next | "live";
export interface State {
  tool: Tool;
  phase: Phase;
  viewer: Person;
  audience: Audience;
}
export function start(tool: Tool): State {
  return { tool, phase: "preview", viewer: owner, audience: company };
}

type Action =
  | { type: "choose"; tool: Tool }
  | { type: "deploy" }
  | { type: "advance"; from: Phase }
  | { type: "view"; person: Person }
  | { type: "share"; audience: Audience };

export function reduce(state: State, action: Action): State {
  const { phase, viewer } = state;
  switch (action.type) {
    case "choose":
      return start(action.tool);
    case "deploy":
      return phase === "preview" ? { ...state, phase: next.preview } : state;
    case "advance":
      return phase === action.from && phase !== "preview" && phase !== "live"
        ? { ...state, phase: next[phase] }
        : state;
    case "view":
      return phase === "live" ? { ...state, viewer: action.person } : state;
    case "share":
      return phase === "live" && viewer === owner ? { ...state, audience: action.audience } : state;
  }
}
