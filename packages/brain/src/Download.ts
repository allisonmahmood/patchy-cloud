/**
 * `GET /settings/agent-access/notes.md`: every note the signed-in person can read, as one Markdown
 * file to keep or take elsewhere. The page that links it is Companies' Agent access. While the
 * Brain or agent access is off it leads back there, since the page then offers no download.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as SqlClient from "effect/sql/SqlClient";
import { RequireSession, Session, unavailableDoor } from "@patchy/auth";
import { Companies, type Users } from "@patchy/companies";
import * as Brain from "./Brain.js";

const PATH = "/settings/agent-access/notes.md";
const day = (at: Date) => at.toISOString().slice(0, 10);

/** The notes as Markdown: one heading for each audience, then each note under its own. */
export const markdown = (input: {
  readonly company: string;
  readonly person: string;
  /** The day it was made. */
  readonly on: string;
  readonly notes: ReadonlyArray<Brain.Note>;
}) => {
  const heading = (audience: Brain.Audience) =>
    audience.kind === "company"
      ? `Everyone at ${input.company}`
      : audience.kind === "team"
        ? audience.name
        : `Only ${input.person}`;
  const lines = [
    `# What ${input.company} knows`,
    `Everything ${input.person} can read, ${input.on}.`
  ];
  let last = "";
  for (const { title, body, audience, changed } of input.notes) {
    const under = heading(audience);
    if (under !== last) lines.push(`## ${under}`);
    last = under;
    lines.push(`### ${title}`, body, `_Changed ${day(changed.at)} by ${changed.by}_`);
  }
  return `${lines.join("\n\n")}\n`;
};

const download = Effect.gen(function* () {
  const viewer = yield* RequireSession.Viewer;
  const companies = yield* Companies.Companies;
  const { access, brain } = yield* Effect.all({
    access: companies.agentAccess(viewer.company.id),
    brain: companies.brain(viewer.company.id)
  }).pipe(Effect.catchTags({ CompanyNotFound: Effect.die }));
  if (!access.on || !brain.on)
    return HttpServerResponse.redirect("/settings/agent-access", {
      status: 303,
      headers: { "cache-control": "private, no-store" }
    });
  const notes = yield* (yield* Brain.Brain).all({
    companyId: viewer.company.id,
    userId: viewer.user.id
  });
  return HttpServerResponse.text(
    markdown({
      company: viewer.company.name,
      person: viewer.user.name.trim() || viewer.user.email,
      on: DateTime.formatIsoDateUtc(yield* DateTime.now),
      notes
    }),
    {
      contentType: "text/markdown; charset=utf-8",
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": `attachment; filename="${viewer.company.handle}-notes.md"`
      }
    }
  );
});

export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request.From<
      "Requires",
      Session.Session | Users.Users | Companies.Companies | Brain.Brain | SqlClient.SqlClient
    >
> = HttpRouter.use((router) =>
  router.add(
    "GET",
    PATH,
    Effect.gen(function* () {
      const session = yield* Session.Session;
      const unavailable = () =>
        Effect.succeed(unavailableDoor("patchy", { signOut: true }, session));
      return yield* RequireSession.withViewer(download).pipe(
        Effect.catchTags({
          SessionError: () =>
            Effect.succeed(unavailableDoor("sign-in", { signOut: true }, session)),
          BrainBusy: unavailable,
          SqlError: unavailable
        })
      );
    })
  )
);
