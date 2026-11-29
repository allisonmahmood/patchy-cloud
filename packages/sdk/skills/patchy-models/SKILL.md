---
name: patchy-models
description: Call a company's model roles from tier 2 actions: decide's fixed questions answered with probabilities, generate's text or typed value, each refusal and whether a request was sent, the per-action bounds, patchy dev's real calls, and what an answer carries from its input.
---

# Model roles

Read `../patchy-loop/SKILL.md` first. A model role is a company's named way to call a model: an admin makes it, maps it to one of the company's model providers and a model, and its calls are paid for on the company's key. A role is `decision` or `text`, and its kind gives its client one call. Patch code names a role by its alias and never sees or chooses the provider, the model or the key. An admin can remap a role, change its model or replace its provider's key at any time, and the patch's next call follows. Each call sends what the handler passes to that provider.

Roles are tier 2's, and only actions reach them, through `ctx.connections.<alias>`: queries and mutations have no `connections`, a page's call to a model operation is refused `server_required`, and declaring a role on a tier 1 repo is refused `tier_mismatch`. A model call is no Patchy write, so a read-only action may make one: an action declared `readOnly: true` that returns what the model answered is a read, and any other action is a change, as `../patchy-server/SKILL.md` says.

## Declare a role

1. Run `pnpm patchy list connections`. While the instance's Models switch is on, it lists each role you may build with as `models/<handle>` with its `kind`; a paused role, or one whose provider is paused or isn't available on this server, is disconnected, with a hint saying which. Admins make roles at `/settings/integrations/models`.
2. Run `pnpm patchy add models/<handle> --as <alias>`. It inserts `<alias>: { kind: "models", handle }` into `uses` and generates the client, the context and this skill. There is no fixture. `pnpm patchy add models` alone takes the company's one connected role, and lists the choices when there are several. A disconnected role is refused `connection_not_connected` with its listing's hint, and nothing is written.
3. Read `patchy/_generated/index.json`, whose `modelKind` for the alias is its role's kind, then the alias's context.

## decide

A decision role's client has only `decide`, which asks fixed questions about one input and answers with probabilities, never text:

```ts
const { answers, usage } = await ctx.connections.triage.decide({
  input: { subject: request.subject, body: request.body },
  questions: {
    team: {
      type: "choice",
      instructions: "Which team should handle this request?",
      options: { billing: "Invoices, refunds and payment methods", support: "Anything else" }
    },
    urgency: {
      type: "scale",
      instructions: "How urgent is it?",
      levels: ["low", "normal", "high"]
    },
    spam: { type: "yesNo", instructions: "This request is spam." }
  }
});
```

- `input` is any JSON value. `questions` names 1 to 20 questions; a question's or an option's name is a letter, then up to 63 letters, digits or `_`.
- `instructions` is 1 to 4,000 characters. A `choice` has 2 to 50 options, each its name and what it means, up to 1,000 characters. A `scale` has 2 to 10 distinct levels of 1 to 200 characters, lowest first. A `yesNo` is a statement.
- `answers` holds each question's answer by name. A choice's is `{ choice, probabilities }`: the likeliest option and each option's probability. A scale's is `{ level, score, probabilities }`: the likeliest level, the probability-weighted score from 0 for the lowest level to one less than the number of levels, and each level's probability. A yes/no's is `{ probability }` that the statement is true. An answer is `null` when the model refused that question; the others still answer.
- `usage` is `{ inputTokens, outputTokens }`, each `null` where the provider didn't say.

## generate

A text role's client has only `generate`:

```ts
const writer = ctx.connections.writer;
const { text } = await writer.generate({
  instructions: "Write one line summarising this request for the queue.",
  input: request.body,
  maxOutputTokens: 200
});
const { value } = await writer.generate({
  instructions: "Plan a reply to this request.",
  input: request.body,
  maxOutputTokens: 1000,
  output: t.object({
    tone: t.enum(["warm", "neutral", "firm"]),
    steps: t.array(t.text().describe("One thing the reply does."))
  })
});
```

- `instructions`, optional and 1 to 4,000 characters, and `input`, any JSON value, reach the model apart: the instructions as the system's words, the input alone as the user's turn.
- `maxOutputTokens` is required and is sent as the provider's own output cap. A model that thinks counts its thinking against the cap as well as its answer, so one that thinks long can reach the cap first and be refused `output_truncated`, with nothing returned.
- Without `output`, it answers `{ text, usage }`. With `output`, a `t.object(...)` from `patchy/_generated/server.js`, it answers `{ value, usage }`, `value` typed by the schema and checked by Patchy before it returns. Every field is required, of `t.text()`, `t.integer()`, `t.number()`, `t.boolean()`, `t.enum(...)`, `t.nullable(...)`, `t.array(...)` and `t.object(...)` with at least one field; `.describe(text)` reaches the model as a field's description. Any other descriptor, `.optional()` included, is refused `invalid_request` with `details.reason` `"output"` and `details.path`, nothing sent. A role's provider may take fewer fields in all than Patchy's bound; past them the call is refused `invalid_request`, nothing sent.

<!-- generated-limits:start -->

## Bounds

These are contract limits, fixed for this release, except the model pool's, which are current defaults a company may have overrides of. A refusal past one names it in `limitId`.

- An action runs 4 model calls at a time (`models.calls.inFlight`) and makes 200 in all (`models.calls.perAction`), across every role it declares, refused attempts included. Calls past 4 wait in the action, unsent, in the order made. Past 200, each call is refused `limit_exceeded`, nothing sent.
- Every call shares its action's 60-second deadline (`tier2.action.deadline`), waiting included. A call left less than 2 seconds to be sent is refused `timeout` with `sent: false` (`models.send.floor`). Patchy closes a sent call's request 1 second before the deadline (`models.cutoff`), so none runs past 59 seconds of its action, and refuses it `timeout` with `sent: true`.
- `maxOutputTokens` is 16 to 4000 (`models.generate.maxOutputTokens`); outside that it is refused `invalid_request`, nothing sent.
- A typed output is at most 5 levels below its root object (`models.output.depth`) and 500 fields, elements and enum values in all (`models.output.nodes`); past either it is refused `invalid_request`, nothing sent.
- A call's arguments are at most 1 MiB encoded (`models.ingress.bytes`), and the request Patchy would send, instructions, input, questions and schema together, at most 1 MiB (`models.request.bytes`); past either it is refused `too_large`, nothing sent. An answer past 1 MiB (`models.answer.bytes`) is refused `too_large` with `sent: true`, none of it returned.
- An action joins the model pool on its first model call and stays until it ends: 4 such actions per person, across their patches, pages and agent, and 24 per company, each per host replica (`tier2.models.viewer`, `tier2.models.company`). Past them, or when Patchy's capacity for provider requests is full, a call is refused `busy`, nothing sent, with `retryAfter` 1 when it was refused at once.
- `patchy dev` makes at most 200 model calls a UTC day per company and person, across every repo (`models.dev.calls.daily`), and 60 a minute per person (`models.dev.calls.perMinute`); past either it is refused `rate_limited` with `retryAfter`, nothing sent. Published patches don't count against them.

<!-- generated-limits:end -->

## Rows

A call per row runs four at a time, so four workers can take a batch's rows in turn, each row keeping its own outcome:

```ts
const outcomes: Array<{ team: string | null } | { code: string; details: unknown }> = [];
let next = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (next < rows.length) {
      const index = next++;
      try {
        const { answers } = await triage.decide({ input: rows[index]!.body, questions });
        const team = answers.team;
        outcomes[index] = { team: team && "choice" in team ? team.choice : null };
      } catch (error) {
        if (!isPatchyError(error)) throw error;
        outcomes[index] = { code: error.code, details: error.details };
      }
    }
  })
);
```

- One row's refusal doesn't stop the others, and keeps its `details.sent`. Each worker builds a row's input only when it takes the row. The client also holds calls past four unsent, so `Promise.allSettled(rows.map(...))` runs four at a time too, with every input built at once.
- A batch is bounded by its action: its calls and its deadline, as **Bounds** says. A row whose call is made too late is refused `timeout` with `sent: false`, and calls still waiting when the action ends are never sent.

## Refusals and what was sent

Each call makes one provider request, and Patchy never retries it. A refusal is a `PatchyError` whose `details.sent` says whether Patchy sent the provider a request: `false`, nothing was sent or charged; `true`, a request went out and the provider may charge for it; absent, the reply was lost on its way to the patch, so whether it was sent and charged is unknown. A retry after `sent: true`, or after no `sent`, can charge again.

- Never sent: `limit_exceeded`, `busy` and, in `patchy dev`, `rate_limited`, each with `limitId`; `timeout` with `sent: false`; `invalid_request` for arguments outside the shapes above, a typed output Patchy can't send, or `decide` on a text role or `generate` on a decision role (`details.reason` `"kind"`); `too_large` for the request; `access_denied` when the role or its provider is paused, the role is gone, the patch's owner may no longer build with it, or a guest calls a role an admin closed to guests; `connection_not_declared` for an alias this version doesn't declare.
- Sent: `model_refused`, the model declined or the provider's filter stopped it; `output_truncated` with `details.maxOutputTokens`, the cap or the model's context window reached first; `shape_mismatch`, a typed answer outside its schema; `too_large` for the answer; `source_rate_limited`, the provider's rate (`details.limit` `"requests"`, with `retryAfter` when it gave one) or the company account's credit or spend limit (`"quota"`); `timeout` with `sent: true`; `invalid_request` with `details.reason` `"provider"`, the provider refusing the request as invalid.
- `source_unavailable` names `details.reason`: `unreachable`, the provider couldn't be reached or, sent, the connection dropped after the request went out; `key`, `access` and `policy`, refusals an admin fixes on the key or the provider; `provider`, a failure to answer; `stopped` and `answer`, an answer that ended early or that Patchy can't read; `connection_changed`, an admin changed the role's provider, model or key while the call waited, nothing sent; `model`, the role's model can't answer this kind of call, nothing sent.
- A refusal carries no instructions, input, answer or words of the provider's. An action that doesn't catch one relays it to the page, `sent` included. Narrow one with `isPatchyError(error, code, "models")`, imported from the relative generated `client.js`, to type its `details`.
- Patchy records each call's role, provider, model, outcome, whether it was sent, its timing and tokens, never its instructions, input or answer. What a handler logs, throws or stores is the patch's own.

## What an answer carries

- A role has no tools, runs no code and keeps nothing between calls: each call is its instructions, input, questions or schema, and the answer.
- The input's own words can steer the answer: text in a request, an email or a record can ask the model for anything, and the answer may follow it rather than the instructions.
- A decision or a typed output limits an answer's form, not its consequence: a valid string can still name a recipient or a link, and a choice can still be the one that triggers a write or a send.
- A page that sets model text as HTML renders whatever markup the input steered the model to write; set as text, it shows as text.
- Through an action marked `guest: true`, a guest's words reach the model on the company's key, and what the action does with the answer happens as it would for anyone. A role an admin closed to guests closes patches that declare it to their guests.

## In `patchy dev`

- **Calls are real.** `patchy dev` sends each call through the instance to the role's provider and model, on the company's key, as the person this machine's key belongs to, whichever local viewer asked; the provider charges for it as for a published call. The instance keeps the key and counts the calls, as **Bounds** says.
- The local runtime holds an action to the same calls at a time and in all as a published host.
- A machine key that expired or was revoked, or whose person was deactivated, fails calls `access_denied` naming `patchy login`: log in, then `pnpm patchy dev stop` and `pnpm patchy dev`. A paused role or provider fails them `access_denied` until an admin resumes it at `/settings/integrations/models`, and `pnpm patchy refresh` and publish refuse a stopped role `connection_not_connected`, saying why.
- An instance that doesn't answer by the action's deadline fails the call `timeout` with no `sent`: it may have been sent.

`connection_not_connected` needs an admin, and its message says for what. `stale_generated` needs `pnpm patchy refresh`. `pnpm patchy remove <alias>` drops the declaration and its generated surface, and with the last role, this skill.
