# Brightline demo

Run `pnpm install` at the repository root, then `pnpm --filter @patchy/demo dev`. Open the local URL Vite prints. This is a mock landing page for [#1807](https://github.com/allisonmahmood/patchy-cloud/issues/1807). The agent, deployment, addresses and permissions are simulated. The sample tools run in the browser. Reloading or starting over clears the current example.

Run `pnpm --filter @patchy/demo test:browser` with Playwright Chromium installed to exercise the sharing flow at desktop and phone widths.

## Walkthrough

```mermaid
flowchart TD
  A[Try a demo] --> B[Choose expenses, pipeline or kudos]
  B --> C[Local preview · Only you]
  C -->|Send Deploy this to Patchy| D[Prepare and publish in the simulation]
  D --> E[Live at Brightline · Company access]
  E --> F[Share with a team or everyone]
  F --> G[View as a colleague]
  E --> G
  G --> H{In the audience?}
  H -->|Yes| I[Use the same tool and data]
  H -->|No| J[Access denied]
  I --> K[Return to creator]
  J --> K
  K --> F
```

Submit an expense, send **Deploy this to Patchy**, then use **Share** to choose Operations. View as Sofia to approve the request. Switch to Marcus in Engineering to see the denial. Return to your own view to check the approval and restore company access.

The other prompts start fresh. Move a deal to update stage totals or post kudos and react as a teammate. No data leaves the page through these interactions.
