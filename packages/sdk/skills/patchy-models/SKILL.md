---
name: patchy-models
description: "Add a company's model role to a tier 2 patch and call it from actions: decide's fixed questions answered with probabilities, generate's text or typed value, each refusal and whether a request was sent, the per-action bounds, patchy dev's real calls, and what an answer carries from its input."
---

# Model roles

Read `../patchy-loop/SKILL.md` first. A model role is a company's named way to call a model: an admin makes it, maps it to one of the company's model providers and a model, and its calls are paid for on the company's key. A role is `decision` or `text`, and its kind gives its client one call. Patch code names a role by its alias and never sees or chooses the provider, the model or the key. An admin can remap a role, change its model or replace its provider's key at any time: new calls resolve the current mapping, and a call already past its final check may still go to the previous one. Each call sends what the handler passes to that provider.

Roles are tier 2's, and only actions reach them, through `ctx.connections.<alias>`: queries and mutations have no `connections`, a page's call to a model operation is refused `server_required`, and declaring a role on a tier 1 repo is refused `tier_mismatch`. An action declared `readOnly: true` is a read and may call a model role; every other action is a change, even if all it returns is model output, as `../patchy-server/SKILL.md` says.

## Declare a role

1. Run `pnpm patchy list connections`. While the instance's Models switch is on, it lists each role you may build with as `models/<handle>` with its `kind`; a paused role, or one whose provider is paused or isn't available on this server, is disconnected, with a hint saying which. Admins make roles at `/settings/integrations/models`.
2. Run `pnpm patchy add models/<handle> --as <alias>`. It inserts `<alias>: { kind: "models", handle }` into `uses` and generates the client, the context and this skill. There is no fixture. `pnpm patchy add models` alone takes the one connected role you can see, and lists the choices when there are several. A handle that isn't listed, or a disconnected role, is refused `connection_not_connected`, a listed one with its listing's hint, and nothing is written.
3. Read `patchy/_generated/index.json`, whose `modelKind` for the alias is its role's kind, then the alias's context.

## decide

A decision role's client has only `decide`, which asks fixed questions about one input and answers with probabilities, never free text:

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
const team = answers.team;
const routedTo = team && "choice" in team ? team.choice : null;
```

- `input` is any JSON value. `questions` names 1 to 20 questions; a question's or an option's name is an ASCII letter, then up to 63 ASCII letters, digits or `_`.
- `instructions` is 1 to 4,000 characters. A `choice` has 2 to 50 options, each its name and what it means, up to 1,000 characters. A `scale` has 2 to 10 distinct levels of 1 to 200 characters, lowest first. A `yesNo` is a statement.
- `answers` holds each question's answer by name. A choice's is `{ choice, probabilities }`: the likeliest option and each option's probability. A scale's is `{ level, score, probabilities }`: the likeliest level, the probability-weighted score from 0 for the lowest level to one less than the number of levels, and each level's probability. A yes/no's is `{ probability }` that the statement is true. Each answer is typed as any of the three, so narrow it by property after the `null` check: `"choice" in answer`, `"level" in answer` or `"probability" in answer`. An answer is `null` when the model refused that question, in an otherwise successful answer; one missing or malformed fails the whole call.
- `usage` is `{ inputTokens, outputTokens }`, each `null` where no readable count came back.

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
- `maxOutputTokens` is a required integer, sent as the provider's own output cap. A provider can count a model's thinking toward it, so a model that thinks can reach the cap before it answers, refused `output_truncated` with nothing returned.
- Without `output`, it answers `{ text, usage }`. With `output`, a `t.object(...)` from `patchy/_generated/server.js`, it answers `{ value, usage }`, `value` typed by the schema and checked by Patchy before it returns. Every field is required, named, and of `t.text()`, `t.integer()`, `t.number()`, `t.boolean()`, `t.enum(...)` of one or more distinct values, `t.nullable(...)`, `t.array(...)` or `t.object(...)` with at least one field; `.describe(text)` reaches the model as a field's description. Any other descriptor, `.optional()` included, is refused `invalid_request` with `details.reason` `"output"`, nothing sent, and `details.path` can say where. A role's provider may take fewer fields in all than Patchy's bound; past them the call is refused `invalid_request`, nothing sent.

<!-- generated-limits:start -->

## Bounds

These are contract limits, fixed for this release, except the action slots' and the model pool's, which are current defaults; a company may have overrides of each of those but `tier2.models.replica`. A refusal past one names it in `limitId`, except `maxOutputTokens` and the typed-output bounds, refused `invalid_request` without one.

- An action runs 4 model calls at a time (`models.calls.inFlight`) and makes 200 in all (`models.calls.perAction`), across every role it declares, refused attempts included. Calls past 4 wait in the action, unsent, in the order made. Past 200, each call is refused `limit_exceeded`, nothing sent.
- Each model call also spends one of its invocation's 1000 callbacks (`tier2.callbacks.count`), and its request and answer count toward its call tree's 64 MiB of callback bytes (`tier2.callbacks.bytes`), so a batch of large calls can be refused `limit_exceeded`, nothing sent, well before 200. `../patchy-server/SKILL.md` describes both.
- Every call shares its action's 60-second deadline (`tier2.action.deadline`), waiting included. A call left less than 2 seconds to be sent is refused `timeout` with `sent: false` (`models.send.floor`). A sent call's provider request is cut off 1 second before the deadline (`models.cutoff`) and refused `timeout` with `sent: true`.
- `maxOutputTokens` is an integer from 16 to 4000 (`models.generate.maxOutputTokens`).
- A typed output is at most 5 levels below its root object (`models.output.depth`) and 500 parts in all (`models.output.nodes`), counting the root, every field, element and nullable, and each enum value.
- A call's arguments are at most 1 MiB encoded (`models.ingress.bytes`), and the request Patchy would send, instructions, input, questions and schema together, at most 1 MiB (`models.request.bytes`); past either it is refused `too_large`, nothing sent. An answer past 1 MiB (`models.answer.bytes`) is refused `too_large` with `sent: true`, none of it returned.
- On a published host each action starts in an action slot and holds it until it ends or joins the model pool: by default 2 in flight per viewer per patch, a person's pages together and their agent apart, and 8 per company, on each host replica (`tier2.actions.viewer`, `tier2.actions.company`). An action that finds either full is refused `busy` without waiting for a slot, before its handler runs, naming the limit in `limitId`, with `retryAfter` 1. `../patchy-server/SKILL.md` describes both.
- An action joins the model pool with its first model call that passes its checks and is admitted, and stays until it ends: 4 such actions per person, across their patches, pages and agent, and 24 per company, on each host replica (`tier2.models.viewer`, `tier2.models.company`), within one across companies (`tier2.models.replica`). A call can wait for capacity before it is sent; `busy` refuses it for capacity, nothing sent, naming the limit in `limitId`, with `retryAfter` 1 when it was refused without waiting. For a model call, only a draining host in `patchy dev` gives `busy` with `retryAfter` and no `limitId`.
- `patchy dev` makes at most 200 model calls a UTC day per company and person, across every repo (`models.dev.calls.daily`), counting each that passes its first checks, so one can count without reaching the provider; and 60 a minute per person on each host replica (`models.dev.calls.perMinute`), counted before the request is checked. Past either it is refused `rate_limited` with `retryAfter`, nothing sent. Published patches don't count against them.

<!-- generated-limits:end -->

## Rows

Inside one action, a call per row runs four at a time, so four workers in that action can take a batch's rows in turn, each row keeping its own outcome:

```ts
/** A refusal Patchy sent back, read without the page's client; undefined for anything else. */
const refusalOf = (error: unknown) =>
  typeof error === "object" && error !== null && "source" in error && error.source === "patchy"
    ? {
        code: "code" in error ? String(error.code) : "",
        details: "details" in error ? error.details : null
      }
    : undefined;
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
        const refused = refusalOf(error);
        if (refused === undefined) throw error;
        outcomes[index] = refused;
      }
    }
  })
);
```

- One row's refusal doesn't stop the others, and keeps its `details.sent`. Each worker builds a row's input only when it takes the row. The client also holds calls past four unsent, so `Promise.allSettled(rows.map(...))` runs four at a time too, with every input built at once.
- A batch is bounded by its action: its calls, its callback budgets and its deadline, as **Bounds** says. While the action runs, a row whose call is made too late is refused `timeout` with `sent: false`; if the action reaches its own deadline, its caller gets no row outcomes but `handler_timeout` or `unknown_outcome`, as `../patchy-server/SKILL.md` says; calls still queued are never sent, and earlier ones may already have been charged.
- The four are one action's model calls, not four actions. Each action a page starts is admitted on its own, against the actions in flight **Bounds** gives (`tier2.actions.viewer`, `tier2.actions.company`); one refused there is `busy` before its handler runs, so its row makes no call and has no outcome but that refusal.

## Refusals and what was sent

Each call makes at most one provider request, and Patchy never retries it. A refusal is a `PatchyError` whose `details.sent` says what became of that request: `false`, Patchy withheld it, so nothing was charged; `true`, it reached the transport and may be charged; absent, the outcome is unknown, as with `unknown_outcome`, when Patchy couldn't record the call's outcome. A retry after `sent: true` or an unknown outcome can charge again. `retryAfter`, when given, is in seconds.

- Never sent, among others: `limit_exceeded`, `busy` and, in `patchy dev`, `rate_limited`, each naming its `limitId`, though for a model call only a draining host in `patchy dev` gives `busy` with `retryAfter` and no `limitId`, as **Bounds** says; `timeout` with `sent: false`; `invalid_request` for arguments outside the shapes above, a typed output Patchy can't send, or `decide` on a text role or `generate` on a decision role (`details.reason` `"kind"`), though with `details.reason` `"provider"` it can be sent or not, so read `sent`; `too_large` for the request; `access_denied` when the role or its provider is paused, the role is gone, the patch's owner may no longer build with it, or a guest calls a role an admin closed to guests; `session_expired`, `session_refresh_required` and `principal_changed`, when the viewer's session can't be confirmed before sending; `connection_not_declared` for an alias this version doesn't declare.
- Sent, among others: `model_refused`, the model declined or the provider's filter stopped it; `output_truncated`, generation stopped at the requested cap or at the model's context window, with no partial answer; `details.maxOutputTokens` is the cap asked for, not the cause, and an input too long for the model can come back this way or as `invalid_request`; `shape_mismatch`, a typed answer outside its schema; `too_large` for the answer; `source_rate_limited`, where `details.limit` `"requests"` is a temporary limit at the provider, such as its rate, its capacity or a spending budget in flight, and can carry `retryAfter`, and `"quota"` is an account limit an admin should check, with none; `timeout` with `sent: true`.
- `source_unavailable` names a `details.reason`, or none when the instance or the store couldn't finish the call, and then `sent` can be `false`, `true` or absent. Sent: `access` and `policy`, refusals an admin fixes on the provider; `stopped`, an answer that ended early; `answer`, one Patchy can't read. Not sent: `connection_changed`, the role's provider, model or key changed while the call waited; `model`, the role's model can't answer this kind of call; `execution`, the patch's runtime can't call models yet. Either, and only `details.sent === false` means nothing was sent: `unreachable`, the provider couldn't be reached or the connection dropped after sending; `key`, a key the provider refused or Patchy couldn't use; `provider`, no usable provider or a failure to answer.
- A refusal carries no instructions, input, answer or words of the provider's. One from Patchy's side, uncaught, can reach the page with its details; the client's own `limit_exceeded` past 200 keeps them only when the action catches it, and otherwise reaches the page as `handler_failed`. In an action, read a caught refusal's `source`, `code`, `details`, `limitId` and `retryAfter` directly, as Rows does: server code can't import the generated client. On the page, narrow one with `isPatchyError(error, code, "models")` when it names its model operation, and `isPatchyError(error)` when it names none, such as a refusal of the shared callback limits, both from the relative generated `client.js`.
- Patchy records each attempt that reaches it, with its role, provider, model, outcome, whether it was sent, timing, and tokens where known, never its instructions, input or answer; a call the client refuses past 200 never reaches it. What a handler logs, throws or stores is the patch's own.

## What an answer carries

- A role has no tools, runs no code and keeps nothing between calls: each call is its instructions, input, questions or schema, and the answer.
- The input's own words can steer the answer: text in a request, an email or a record can ask the model for anything, and the answer may follow it rather than the instructions.
- A decision or a typed output limits an answer's form, not its consequence: a valid string can still name a recipient or a link, and a choice can still be the one that triggers a write or a send.
- A page that sets model text as HTML renders whatever markup the input steered the model to write; set as text, it shows as text.
- Through an action marked `guest: true`, what reaches the provider is what the handler passes, a guest's words included, on the company's key, and what the action does with the answer happens as it would for anyone. A role an admin closed to guests keeps them from opening a version that declares it.

## In `patchy dev`

- **Calls are real.** `patchy dev` sends each call through the instance to the role's provider and model, on the company's key, as the person this machine's key belongs to, whichever local viewer asked; the provider charges for it as for a published call. The instance keeps the key and counts the calls, as **Bounds** says.
- The local runtime holds an action to the same calls at a time and in all as a published host. It holds actions to neither action slots nor the model pool, so what a published host would refuse `busy` for either runs locally; model calls can still be refused `busy` for capacity, by the instance or the local runtime.
- A machine key that expired or was revoked, or whose person was deactivated, fails calls `access_denied` naming `patchy login`: log in, then `pnpm patchy dev stop` and `pnpm patchy dev`. A paused role or provider fails them `access_denied`; an admin resumes either at `/settings/integrations/models`, and a resumed provider brings back those of its roles that aren't paused themselves. `pnpm patchy refresh` and publish refuse a stopped role `connection_not_connected`, saying why.
- A call the instance doesn't answer by the action's deadline fails `timeout`, and one the instance can't finish can fail `source_unavailable`, each with no `sent`: it may have been sent.

`connection_not_connected` says what to fix: a handle to correct, or something an admin resumes. `stale_generated` needs `pnpm patchy refresh`. `pnpm patchy remove <alias>` drops the declaration and its generated surface, and with the last role, this skill.
