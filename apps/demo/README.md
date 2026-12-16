# Brightline demo

Run `pnpm install` at the repository root, then `pnpm --filter @patchy/demo dev`. Open the local URL Vite prints. This is a mock landing page for [#1807](https://github.com/allisonmahmood/patchy-cloud/issues/1807). The agent, deployment, addresses and permissions are simulated. The sample tools run in the browser. Reloading or starting over clears the current example.

Run `pnpm --filter @patchy/demo test:browser` with Playwright Chromium installed to exercise sharing, reset and replay at desktop and phone widths.

## Walkthrough

```mermaid
flowchart TD
  A[Try a demo] -->|Expenses| C[Local preview · Only you]
  B[Choose a prompt] -->|Expenses, pipeline or kudos| C
  C -->|Start over| B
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
  D -->|Start over| B
  E -->|Try another| B
  J -->|Start over| B
```

Submit an expense, send **Deploy this to Patchy**, then use **Share** to choose Operations. View as Sofia to approve the request. Switch to Marcus in Engineering to see the denial. Return to your own view to check the approval and restore company access.

**Start over** returns to the prompts, even mid-deployment, in the Share dialog or from a denied view. **Try another** does the same after deployment. Choose the same tool to replay it or pick another to move deals or post kudos. Each new run starts in the creator’s local preview with fresh sample data.

Switching viewers or browser tabs keeps the current run. Each tab has its own in-memory data. Reloading returns to the intro.
