import { defineConfig } from "@playwright/test";

const url = "http://127.0.0.1:5188";

export default defineConfig({
  testMatch: "demo.spec.ts",
  outputDir: "node_modules/.cache/demo-results",
  webServer: {
    command: "vite build && vite preview --host 127.0.0.1 --port 5188 --strictPort",
    url
  },
  use: { baseURL: url },
  projects: [
    { name: "desktop" },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, reducedMotion: "reduce" } }
  ]
});
