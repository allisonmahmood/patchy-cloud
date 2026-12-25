import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import * as Companies from "@patchy/companies/Companies";
import { Users } from "@patchy/companies";
import * as Testing from "@patchy/sql/testing";
import * as Mailbox from "./mailbox.js";
import { decodeMail } from "./pidgeon.js";
import {
  ids,
  liveConnections,
  loadScenario,
  publisherToken,
  seedScenario,
  sourceOf
} from "./scenario.js";
import { NodeCryptography } from "@patchy/core";

const Platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
const repo = new URL("../../..", import.meta.url).pathname;

it.layer(Platform)("scenarios", (it) => {
  it.effect("loads every committed scenario and finds each repo patch's source and its mail", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const name of [
        "team",
        "brightline",
        "dense",
        "pidgeon",
        "attio",
        "notion",
        "imap",
        "guests",
        "knowledge",
        "kit-room",
        "models",
        "model-roles"
      ]) {
        const { dir, scenario } = yield* loadScenario(repo, name);
        for (const patch of scenario.patches) {
          const source =
            "repo" in patch
              ? path.join(sourceOf(path, dir, patch), "patchy.config.ts")
              : sourceOf(path, dir, patch);
          expect(yield* fs.exists(source), source).toBe(true);
        }
        for (const connection of liveConnections(scenario))
          if (connection.integration === "pidgeon" && connection.mail !== undefined) {
            const mail = yield* decodeMail(
              yield* fs.readFileString(path.join(dir, connection.mail))
            );
            const labels = new Set(mail.labels.map((label) => label.name));
            for (const thread of mail.threads) {
              expect(thread.messages[0].from).not.toBe("me");
              for (const label of thread.labels ?? []) expect(labels.has(label), label).toBe(true);
            }
          } else if (connection.integration === "imap" && connection.mail !== undefined)
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Mailbox.Mail))(
              yield* fs.readFileString(path.join(dir, connection.mail))
            );
      }
      const { scenario } = yield* loadScenario(repo, "brightline");
      expect(publisherToken(scenario)).toBe("patchy-env-brightline-allison");
    })
  );

  it.effect("names the available scenarios when one is missing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(loadScenario(repo, "nope"));
      expect(error._tag).toBe("ScenarioNotFound");
      expect(error.message).toContain(
        "brightline, dense, github, guests, imap, kit-room, knowledge, model-roles, models, notion, pidgeon, team"
      );
    })
  );

  it.effect("refuses a publisher who is not an admin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "scenarios", "bad"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "scenarios", "bad", "scenario.json"),
        `{"company":{"name":"Bad","handle":"bad"},"publisher":"m","patches":[],
          "people":[{"key":"m","name":"M","email":"m@bad.example","role":"member"}]}`
      );
      const error = yield* Effect.flip(loadScenario(root, "bad"));
      expect(error.message).toContain("the publisher must be an admin");
    }).pipe(Effect.scoped)
  );

  for (const team of ["missing", "design"])
    it.effect(`refuses an invalid team audience: ${team}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(root, "scenarios", "teams"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "scenarios", "teams", "scenario.json"),
          `{"company":{"name":"Teams","handle":"teams"},"publisher":"a",
            "people":[{"key":"a","name":"A","email":"a@teams.example","role":"admin"}],
            "teams":[{"key":"design","name":"Design","members":[]}],
            "patches":[{"file":"note.html","name":"note","description":"Note","teams":["${team}"]}]}`
        );
        const error = yield* Effect.flip(loadScenario(root, "teams"));
        expect(error.message).toContain(team === "missing" ? "names a team" : "owner must belong");
      }).pipe(Effect.scoped)
    );
  it.effect("reads a mailbox a patch names by its integration's stored name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "scenarios", "older"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "scenarios", "older", "scenario.json"),
        `{"company":{"name":"Older","handle":"older"},"publisher":"a",
          "people":[{"key":"a","name":"A","email":"a@older.example","role":"admin"}],
          "connections":[{"integration":"imap","handle":"invoices","state":"connected","description":"Invoices"}],
          "patches":[{"repo":"desk","tier":2,"description":"Desk","connections":["imap/invoices"],
            "calls":[{"by":"a","handler":"mail.list","kind":"action","outcome":"succeeded","ago":"1 hour",
              "connection":{"name":"imap/invoices","op":"listMessages"}}]}]}`
      );
      const { scenario } = yield* loadScenario(root, "older");
      expect(scenario.patches).toMatchObject([
        { connections: ["email/invoices"], calls: [{ connection: { name: "email/invoices" } }] }
      ]);
    }).pipe(Effect.scoped)
  );
  it.effect("refuses a patch naming a connection the scenario doesn't make", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "scenarios", "loose"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "scenarios", "loose", "scenario.json"),
        `{"company":{"name":"Loose","handle":"loose"},"publisher":"a",
          "people":[{"key":"a","name":"A","email":"a@loose.example","role":"admin"}],
          "patches":[{"repo":"desk","tier":1,"description":"Desk","connections":["pidgeon/support"]}]}`
      );
      const error = yield* Effect.flip(loadScenario(root, "loose"));
      expect(error.message).toContain("desk names pidgeon/support");
    }).pipe(Effect.scoped)
  );

  it.effect(
    "takes a patch's model roles from its models, and only OpenAI's gpt-6-luna to decide there",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const write = (name: string, model: string, provider = "openai", kind = "decision") =>
          Effect.andThen(
            fs.makeDirectory(path.join(root, "scenarios", name), { recursive: true }),
            fs.writeFileString(
              path.join(root, "scenarios", name, "scenario.json"),
              `{"company":{"name":"Roles","handle":"roles"},"publisher":"a",
              "people":[{"key":"a","name":"A","email":"a@roles.example","role":"admin"}],
              "models":[{"handle":"triage","kind":"${kind}","description":"Routes","provider":"${provider}","model":"${model}"}],
              "patches":[{"repo":"desk","tier":2,"description":"Desk","connections":["models/triage"]}]}`
            )
          );
        yield* write("deciding", "gpt-6-luna");
        expect((yield* loadScenario(root, "deciding")).scenario.models).toHaveLength(1);
        yield* write("writing", "gpt-5-mini");
        const error = yield* Effect.flip(loadScenario(root, "writing"));
        expect(error.message).toContain("only gpt-6-luna decides");
        yield* write("claude", "gpt-6-luna", "anthropic");
        const unserved = yield* Effect.flip(loadScenario(root, "claude"));
        expect(unserved.message).toContain("on anthropic, which has no decision models");
        // On Azure OpenAI a decision role names the admin's own deployment.
        yield* write("azure", "juniper-decider", "azure-openai");
        expect((yield* loadScenario(root, "azure")).scenario.models).toHaveLength(1);
        yield* write("aws", "gpt-6-luna", "bedrock");
        const converse = yield* Effect.flip(loadScenario(root, "aws"));
        expect(converse.message).toContain("on bedrock, which has no decision models");
        // On OpenRouter any decision model by its author and slug, and nothing the store refuses.
        yield* write("router", "typesafe/jev-1.14", "openrouter");
        expect((yield* loadScenario(root, "router")).scenario.models).toHaveLength(1);
        yield* write("unrouted", "jev-1.14", "openrouter");
        const misnamed = yield* Effect.flip(loadScenario(root, "unrouted"));
        expect(misnamed.message).toContain("isn't how openrouter names a model");
        // The store's rule whole: no router and no web search, in any case.
        yield* write("own", "OpenRouter/Auto", "openrouter", "text");
        const own = yield* Effect.flip(loadScenario(root, "own"));
        expect(own.message).toContain("OpenRouter's own routers and tools");
        yield* write("auto", "openai/auto", "openrouter", "text");
        const routed = yield* Effect.flip(loadScenario(root, "auto"));
        expect(routed.message).toContain("a role needs one model, not a router");
        yield* write("online", "openai/gpt-5-mini:ONLINE", "openrouter", "text");
        const searching = yield* Effect.flip(loadScenario(root, "online"));
        expect(searching.message).toContain(":online");
        // The rule is OpenRouter's alone: another provider's id loads as it did before it.
        yield* write("spaced", "claude haiku 5 5", "anthropic", "text");
        expect((yield* loadScenario(root, "spaced")).scenario.models).toHaveLength(1);
      }).pipe(Effect.scoped)
  );

  it.effect(
    "refuses a Postgres connection that needs attention, which Postgres has no reason for",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(root, "scenarios", "worried"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, "scenarios", "worried", "scenario.json"),
          `{"company":{"name":"Worried","handle":"worried"},"publisher":"a","patches":[],
          "people":[{"key":"a","name":"A","email":"a@worried.example","role":"admin"}],
          "connections":[{"integration":"postgres","handle":"warehouse","description":"Data",
            "state":"needs-attention"}]}`
        );
        const error = yield* Effect.flip(loadScenario(root, "worried"));
        expect(error.message).toContain("postgres/warehouse has no reason");
      }).pipe(Effect.scoped)
  );

  it.effect("refuses a guest from the scenario's own company", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "scenarios", "inside"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "scenarios", "inside", "scenario.json"),
        `{"company":{"name":"Inside","handle":"inside"},"publisher":"a",
          "people":[{"key":"a","name":"A","email":"a@inside.example","role":"admin"}],
          "patches":[{"repo":"desk","tier":1,"description":"Desk","guests":["a"]}]}`
      );
      const error = yield* Effect.flip(loadScenario(root, "inside"));
      expect(error.message).toContain("desk names guest a");
    }).pipe(Effect.scoped)
  );
});

const database = Testing.layer().pipe(Layer.provideMerge(NodeCryptography.layer));

it.layer(
  Layer.mergeAll(
    Platform,
    Layer.mergeAll(Companies.layer, Users.layer).pipe(Layer.provideMerge(database))
  )
)("seeding a scenario", (it) => {
  it.effect("turns brightline's agent access on as its publisher, once", () =>
    Effect.gen(function* () {
      const companies = yield* Companies.Companies;
      const { scenario } = yield* loadScenario(repo, "brightline");
      const companyId = `cmp_env_${scenario.company.handle}`;
      const publisher = ids(
        scenario,
        scenario.people.find((p) => p.key === scenario.publisher)!
      );
      yield* seedScenario(scenario);
      const seeded = yield* companies.agentAccess(companyId);
      expect(seeded.on).toBe(true);
      expect(seeded.latest?.by.id).toBe(publisher.userId);

      // Every start seeds again; an admin's switch in Settings stays.
      yield* companies.setAgentAccess({ companyId, on: false, by: publisher.userId });
      yield* seedScenario(scenario);
      expect((yield* companies.agentAccess(companyId)).on).toBe(false);
    })
  );

  it.effect("seeds a person at another company as theirs, not the publisher's", () =>
    Effect.gen(function* () {
      const users = yield* Users.Users;
      const { scenario } = yield* loadScenario(repo, "guests");
      yield* seedScenario(scenario);
      const jo = ids(
        scenario,
        scenario.people.find((p) => p.key === "jo")!
      );
      expect((yield* users.findByClerkId(jo.clerkUserId))?.companyId).toBe("cmp_env_pine");
      expect((yield* users.list("cmp_env_harbor")).map((user) => user.id)).not.toContain(jo.userId);
    })
  );
});
