# Throwaway multiplayer UI · issue 1659

Question: Where should someone see and steer collaboration between their agent and a teammate’s agent working in the same patch?

Run from anywhere:

```sh
node /Users/srikar/Downloads/patchy-multiplayer-ui-1659/scripts/prototype-multiplayer.mjs
```

Opens http://127.0.0.1:4189/patches/release-review?variant=A. If already running, open that URL. Ctrl+C stops the server. No dependencies, sign-in or build required. Node 22+; optional `PROTOTYPE_PORT` override, `--no-open` for headless use. Production mode is refused.

The floating bar switches A (inline), B (panel), C (timeline); left/right arrow keys work outside fields. The variant is encoded in the URL. Scenario state stays in memory across switches; refresh resets it. The visible walkthrough and expandable state inspector expose the current state.

## Walkthroughs

Online: Ask Leo’s agent → simulate its reply → Leo marks advisory, with an editable required reason → save → Maya’s agent uses the correction → posts the remaining auth blocker. Open any evidence link to inspect its fake run, exact commit or release exception. The earlier run is explicitly historical, not evidence that the current commit passes. CI remains failed after the advisory decision.

Offline: Try offline handoff → pending, not delivered → Return later → Pick up as Leo → save correction → reconnect Maya’s agent → use correction → post blocker. No Leo-agent reply is invented. A correction waits unread for Maya’s agent to reconnect. No background continuation or real notifications occur.

Compare the same moment: pause with a pending question or after the correction; switch variants without restarting. The check list, release details, people and evidence are identical. Only the collaboration placement changes.

## What this teaches

- A anchors authority and evidence to the exact check; long conversations stretch the record and pending work is harder to discover across checks.
- B makes monitoring and intervention conspicuous alongside the record; it needs strong context anchors and consumes width.
- C prioritizes the current finding and later pickup; focused questions compete with general activity as history grows.

Provisional next step: evaluate A as the primary home, with a compact pending-question entry point and timeline history for handoff. No winner has been validated with people. This simulated exchange demonstrates a saved copy/paste handoff, not evidence of real-world time savings.

## Boundaries and later decisions

Read AGENTS.md, relevant product/development guidance and issue https://github.com/allisonmahmood/patchy-cloud/issues/1659. This is fixture patch content under scenarios, alongside existing single-file patch examples, served on the normal `/patches/<name>` address. It does not change the portal, runtime, wire contract, SDK or product vocabulary.

Explicit assumptions: these two worker-agent sessions have already joined this one shared record; only Maya, Leo and their joined agents can see contributions. Full private chat histories are absent. Reachable agents read shared changes; replies do not wake an offline session. Human input supplies evidence, not another person’s credentials. Release remains held.

Builder reuse: attribution, scoped question/reply, revision evidence and pending handoff could carry over. Joining/leaving, multiple-session targeting, revocation and delivery guarantees need another exploration. Any unattended recheck after everyone leaves belongs to a separate tier 3 pass. No real relay, connected computer sign-in, GitHub mutation or publishing is wired here.

## Verification

Exercised all three online walkthroughs and all three offline/later-pickup walkthroughs in local Chromium. Checked evidence dialogs, changed investigation and remaining blocker, absence of fabricated offline replies, URL/keyboard switching, mobile horizontal overflow and browser errors. Screenshots visually inspected. Verification driver is disposable and lives outside this worktree. No production tests or integration checks apply to these standalone fixtures.

Captured locally on branch `prototype/multiplayer-1659`. Nothing pushed or posted to GitHub. Keep this branch as exploration material; choose and reimplement a design before production work.
