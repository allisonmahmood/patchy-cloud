import { midnightStyle } from "../../../test/workspace-styles.js";
// The bundled CLI over a real HTTP socket: exact workspace envelopes and proposal recovery.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cutInstance, runCli, stubInstance, tempDir } from "./test/cli.js";

const design = {
  version: 1,
  style: midnightStyle,
  navigation: "right",
  search: "main",
  settings: "header",
  navigationOrder: ["tools", "home"],
  catalog: {
    presentation: "grid",
    priority: ["aaaaaaaaaaaa"],
    sort: "updated",
    direction: "ascending",
    layout: [
      {
        sections: [
          {
            id: "daily",
            title: "Daily work",
            membership: { patchIds: ["aaaaaaaaaaaa"], rules: [{ kind: "tools", owner: "viewer" }] },
            view: { presentation: "compact", priority: [], sort: "opened", direction: "descending" }
          }
        ]
      }
    ]
  }
};
const envelope = {
  requestId: "959953a1-29fd-436c-a88b-8d4e1c7cbb44",
  baseRevision: 4,
  design
};
const proposal = {
  id: "proposal-one",
  baseRevision: 4,
  design,
  status: "open",
  appliedRevision: null
};
const context = {
  saved: { revision: 4, design: { version: 99, retained: "for repair" } },
  proposal,
  interface: {
    version: 1,
    schema: { type: "object" },
    destinations: [{ id: "home", label: "Home" }]
  },
  problems: [{ source: "saved", message: "Saved design is incompatible; using standard controls." }]
};
const env = (url: string) => ({ PATCHY_API_URL: url, PATCHY_API_TOKEN: "pp_member" });
const fileWith = (document: unknown) => {
  const file = path.join(tempDir(), "workspace.json");
  writeFileSync(file, JSON.stringify(document));
  return file;
};

describe("patchy workspace", () => {
  it("reads saved state, the selected proposal and repair guidance without inventing an ok envelope", async () => {
    const instance = await stubInstance((_request, respond) => respond(200, context));
    const result = await runCli(["workspace", "context", "--proposal", "proposal-one", "--json"], {
      env: env(instance.url)
    });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual(context);
    expect(instance.requests).toContainEqual(
      expect.objectContaining({
        method: "GET",
        url: "/api/workspace/context?proposal=proposal-one",
        authorization: "Bearer pp_member",
        patchyCli: expect.stringMatching(/^\S+ workspace \S+$/)
      })
    );
    const text = await runCli(["workspace", "context"], { env: env(instance.url) });
    expect(text.stdout).toContain("Saved workspace revision: 4");
    expect(text.stdout).toContain(context.problems[0]!.message);
    expect(instance.requests.at(-1)?.url).toBe("/api/workspace/context");
  });

  it("sends the complete immutable envelope and prints the exact review link", async () => {
    const body = {
      ok: true,
      proposal,
      reviewUrl: "https://patchy.example/workspace/proposals/proposal-one"
    };
    const instance = await stubInstance((_request, respond) => respond(200, body));
    const file = fileWith(envelope);
    const before = readFileSync(file, "utf8");
    const result = await runCli(["workspace", "propose", file, "--json"], {
      env: env(instance.url)
    });
    expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual(body);
    expect(instance.requests).toContainEqual(
      expect.objectContaining({
        method: "POST",
        url: "/api/workspace/proposals",
        body: envelope,
        authorization: "Bearer pp_member"
      })
    );
    expect(readFileSync(file, "utf8")).toBe(before);
    const text = await runCli(["workspace", "propose", file], { env: env(instance.url) });
    expect(text.stdout).toContain(body.reviewUrl);
    expect(text.stdout).toContain("Apply or Discard there");
  });

  it("rejects malformed JSON, extra authority fields, unsafe revisions and unsupported designs before sending", async () => {
    const instance = await stubInstance((_request, respond) => respond(201, {}));
    for (const document of [
      { ...envelope, userId: "other-person" },
      { ...envelope, baseRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...envelope, requestId: "short" },
      { ...envelope, design: { ...design, code: "replacement" } },
      { ...envelope, design: { ...design, navigationOrder: ["home", "home"] } },
      design
    ]) {
      const result = await runCli(["workspace", "propose", fileWith(document), "--json"], {
        env: env(instance.url)
      });
      expect(result.status, JSON.stringify(document)).toBe(1);
      expect(JSON.parse(result.stderr)).toMatchObject({
        kind: "local",
        error: expect.stringContaining("Nothing was sent.")
      });
    }
    const invalid = fileWith(null);
    writeFileSync(invalid, "{");
    const bad = await runCli(["workspace", "propose", invalid, "--json"], {
      env: env(instance.url)
    });
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stderr).error).toContain("not valid JSON");
    expect(instance.requests.filter((request) => request.url.startsWith("/api/"))).toHaveLength(0);
  });

  it("uses normal login and instance selection anywhere, without reading a repo binding", async () => {
    const instance = await stubInstance((_request, respond) => respond(200, context));
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "patchy.json"), '{"instance":"https://other.example"}');
    const result = await runCli(["workspace", "context", "--json"], {
      cwd,
      env: env(instance.url)
    });
    expect(result, result.stderr).toMatchObject({ status: 0 });
    const missing = await runCli(["workspace", "context", "--json"], {
      env: { PATCHY_API_URL: instance.url }
    });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stderr)).toMatchObject({
      kind: "local",
      error: expect.stringContaining("patchy login")
    });
  });

  it.each([
    { status: 200, body: { saved: { revision: 0, design: null } } },
    { status: 400, body: undefined }
  ])(
    "reports an unreadable context response as exit 3 without printing empty state ($status)",
    async ({ status, body }) => {
      const instance = await stubInstance((_request, respond) => respond(status, body));
      const result = await runCli(["workspace", "context", "--json"], { env: env(instance.url) });
      expect(result).toMatchObject({ status: 3, stdout: "" });
      expect(JSON.parse(result.stderr)).toMatchObject({ kind: "unreachable" });
    }
  );

  it("retains refusal codes and never retries a refused submit", async () => {
    const instance = await stubInstance((_request, respond) =>
      respond(409, {
        ok: false,
        code: "workspace_request_conflict",
        error: "Request id already names a different proposal."
      })
    );
    const result = await runCli(["workspace", "propose", fileWith(envelope), "--json"], {
      env: env(instance.url)
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      kind: "rejected",
      code: "workspace_request_conflict"
    });
    expect(instance.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  it.each(["drop", "500", "garbled", "unreadable refusal"])(
    "preserves the request after %s and recovers only on an explicit identical retry",
    async (answer) => {
      let recover = false;
      const body = {
        ok: true,
        proposal,
        reviewUrl: "https://patchy.example/workspace/proposals/proposal-one"
      };
      const instance = await stubInstance((_request, respond, disconnect) => {
        if (recover) return respond(200, body);
        if (answer === "drop") return disconnect();
        if (answer === "500") return respond(500, {});
        if (answer === "garbled") return respond(201, { ok: true });
        respond(409, undefined);
      });
      const file = fileWith(envelope);
      const result = await runCli(["workspace", "propose", file, "--json"], {
        env: env(instance.url)
      });
      expect(result.status).toBe(3);
      expect(JSON.parse(result.stderr)).toMatchObject({
        kind: "unreachable",
        error: expect.stringContaining(`Keep requestId ${envelope.requestId}`)
      });
      expect(result.stderr).toContain("identical file with the same instance and signed-in person");
      expect(instance.requests.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(envelope);
      recover = true;
      const retry = await runCli(["workspace", "propose", file, "--json"], {
        env: env(instance.url)
      });
      expect(retry, retry.stderr).toMatchObject({ status: 0 });
      expect(JSON.parse(retry.stdout)).toEqual(body);
      expect(
        instance.requests
          .filter((request) => request.method === "POST")
          .map((request) => request.body)
      ).toEqual([envelope, envelope]);
    }
  );

  it("treats a truncated refusal body as unknown and retains identical-retry guidance", async () => {
    const url = await cutInstance(409);
    const result = await runCli(["workspace", "propose", fileWith(envelope), "--json"], {
      env: env(url)
    });
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stderr)).toMatchObject({
      kind: "unreachable",
      error: expect.stringContaining(envelope.requestId)
    });
  });
});
