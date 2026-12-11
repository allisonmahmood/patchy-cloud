/** Shared authored designs for contract, rendering and real browser compatibility checks. */
export const editorialStyle = {
  colors: {
    background: "#fffdf4",
    surface: "#fffefa",
    recessed: "#f6f4eb",
    heading: "#12110f",
    text: "#36332d",
    muted: "#5e5950",
    border: "#d9d7cf",
    controlBorder: "#77736b",
    accent: "#1263e6",
    accentText: "#ffffff",
    link: "#093b92",
    selection: "#ffeec4",
    selectionText: "#12110f",
    focus: "#12110f"
  },
  typography: { bodySize: 16, headingSize: 34, headingWeight: 800, lineHeight: 1.6 },
  spacing: 1.25,
  density: "comfortable"
} as const;

export const midnightStyle = {
  colors: {
    background: "#101820",
    surface: "#17232f",
    recessed: "#202e3c",
    heading: "#ffffff",
    text: "#edf4fa",
    muted: "#becfdd",
    border: "#40566a",
    controlBorder: "#8fa9bd",
    accent: "#a9d5ff",
    accentText: "#101820",
    link: "#b9deff",
    selection: "#2a4054",
    selectionText: "#ffffff",
    focus: "#ffffff"
  },
  typography: { bodySize: 14, headingSize: 24, headingWeight: 600, lineHeight: 1.4 },
  spacing: 0.8,
  density: "compact"
} as const;
