// `patchy request` and `patchy feedback` through the bundled CLI: what they send, their two
// outputs, what they check before sending, and how each refusal, an instance without them, a
// self-hosted instance and a lost answer exit.
import { spawn } from "node:child_process";
import { cpSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lookFixtureDir } from "../../../test/look-fixtures.js";
import {
  cliChildren,
  cliPath,
  cutInstance,
  exec,
  type Recorded,
  runCli,
  stubInstance,
  tempDir
} from "./test/cli.js";

/** The line a request's unexpected failure offers; `patchy feedback`'s own failures never do. */
const hint = `If Patchy got this wrong, tell Patchy's team: patchy feedback "<what you ran and what happened>"`;
const env = (url: string) => ({ PATCHY_API_URL: url, PATCHY_API_TOKEN: "pp_member" });
/** An id of the shape the store mints: its prefix, then 24 lowercase letters and digits. */
const minted = (prefix: "req" | "fbk", name: string) => `${prefix}_${name.padEnd(24, "0")}`;
const rsa = minted("req", "rsa");
const tls = minted("req", "tls");
const gmail = minted("req", "gmail");
const odd = minted("fbk", "odd");
const slow = minted("fbk", "slow");
const general = {
  id: "gen_encryption",
  title: "Postgres encryption options",
  status: "shipped",
  note: "Every Postgres connection is encrypted with TLS."
} as const;
const sibling = { id: tls, title: "Postgres connection over TLS only", status: "open" };
const filed = { ok: true, id: rsa, similar: [general, sibling] };
/** What an instance without the requests and feedback routes answers on them. */
const unknownRoute = { ok: false, error: "Not found." };
type Log = ReadonlyArray<Recorded>;
/** What the CLI sent the API; a local port probe's stray `GET /` can land in the stub's log too. */
const api = (requests: Log) => requests.filter((request) => request.url.startsWith("/api/"));
const lastSent = (requests: Log) => api(requests).at(-1);
const posts = (requests: Log, url: string) =>
  api(requests).filter((request) => request.method === "POST" && request.url === url);

/**
 * The bundled CLI with a stdin the test writes to and may leave open, and how it exited. A CLI
 * that waits for the end of stdin never exits on its own, so the test times out.
 */
const withStdin = (
  args: ReadonlyArray<string>,
  url: string,
  input: string | Buffer,
  end: boolean
) => {
  const home = tempDir();
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, PATCHY_STATE_DIR: home, ...env(url) }
  });
  cliChildren.add(child);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  // An exit before the CLI read everything closes the pipe under the write; that's the point.
  child.stdin.on("error", () => {});
  if (end) child.stdin.end(input);
  else child.stdin.write(input);
  return new Promise<{ status: number | null; stderr: string }>((resolve) =>
    child.on("close", (status) => {
      cliChildren.delete(child);
      resolve({ status, stderr });
    })
  );
};

describe("patchy request", () => {
  it("stores the request and exits 0 with its matches, each with its link command, and what's next", async () => {
    const instance = await stubInstance((request, respond) =>
      request.method === "POST" && request.url === "/api/requests"
        ? respond(201, filed)
        : respond(404, unknownRoute)
    );
    const args = ["request", "Postgres encrypted with RSA", "--why", "Our auditors require RSA"];
    const json = await runCli([...args, "--json"], { env: env(instance.url) });
    expect(json, json.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      id: rsa,
      similar: [
        { ...general, link: `patchy request link ${rsa} gen_encryption` },
        { ...sibling, link: `patchy request link ${rsa} ${tls}` }
      ],
      next:
        "Nothing else is required. Link a match only when it fully meets the need: run its link " +
        "command, with --why saying why it does. A match has shipped: tell the person, using its note."
    });
    // Outside a patch repo the request names no patch.
    expect(lastSent(instance.requests)).toMatchObject({
      body: { text: "Postgres encrypted with RSA", why: "Our auditors require RSA" },
      patchyCli: expect.stringMatching(/^\S+ request \S+$/)
    });

    const text = await runCli(args, { env: env(instance.url) });
    expect(text, text.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(text.stdout.trim().split("\n")).toEqual([
      `Sent request ${rsa} to Patchy's team.`,
      "Similar requests:",
      "  gen_encryption  shipped  Postgres encryption options",
      "    Every Postgres connection is encrypted with TLS.",
      `    Link: patchy request link ${rsa} gen_encryption`,
      `  ${tls}  open  Postgres connection over TLS only`,
      `    Link: patchy request link ${rsa} ${tls}`,
      expect.stringMatching(/^Nothing else is required\. Link a match only/)
    ]);
  });

  it("quotes a match id the shell would split, so its link command runs as one command", async () => {
    const ids = ["gen_demo; printf injected", "gen_it's $(id)"];
    const instance = await stubInstance((_request, respond) =>
      respond(201, {
        ok: true,
        id: rsa,
        similar: ids.map((id) => ({ id, title: "Postgres encryption", status: "open" }))
      })
    );
    const result = await runCli(["request", "Postgres encrypted with RSA", "--json"], {
      env: env(instance.url)
    });
    const links: ReadonlyArray<string> = JSON.parse(result.stdout).similar.map(
      (match: { link: string }) => match.link
    );
    expect(links).toEqual([
      `patchy request link ${rsa} 'gen_demo; printf injected'`,
      `patchy request link ${rsa} 'gen_it'\\''s $(id)'`
    ]);
    // Followed verbatim, each is one command whose last argument is the id as the instance sent it.
    for (const [index, link] of links.entries()) {
      const { stdout } = await exec("sh", ["-c", `patchy() { printf '%s\\n' "$@"; }; ${link}`]);
      expect(stdout).toBe(`request\nlink\n${rsa}\n${ids[index]}\n`);
    }
  });

  it("says nothing else is required when nothing is similar", async () => {
    const instance = await stubInstance((_request, respond) =>
      respond(201, { ok: true, id: gmail, similar: [] })
    );
    const result = await runCli(["request", "Gmail integration", "--json"], {
      env: env(instance.url)
    });
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      id: gmail,
      similar: [],
      next: "Nothing else is required."
    });
  });

  it("names the patch of the repo it runs in, and none from a patchy.json it can't read", async () => {
    const instance = await stubInstance((request, respond) =>
      request.url === "/api/requests"
        ? respond(201, { ok: true, id: gmail, similar: [] })
        : respond(201, { ok: true, id: odd })
    );
    const repo = tempDir();
    writeFileSync(
      path.join(repo, "patchy.json"),
      JSON.stringify({ instance: instance.url, patch: "abcdefghijkl", version: 3 })
    );
    for (const args of [
      ["request", "Gmail integration"],
      ["feedback", "Publish was slow"]
    ]) {
      const result = await runCli(args, { env: env(instance.url), cwd: repo });
      expect(result, result.stderr).toMatchObject({ status: 0 });
      expect(lastSent(instance.requests)?.body).toEqual({ text: args[1], patch: "abcdefghijkl" });
    }

    writeFileSync(path.join(repo, "patchy.json"), "{ not JSON");
    const broken = await runCli(["request", "Gmail integration"], {
      env: env(instance.url),
      cwd: repo
    });
    expect(broken, broken.stderr).toMatchObject({ status: 0 });
    expect(lastSent(instance.requests)?.body).toEqual({ text: "Gmail integration" });
  });

  it("reads `-` from stdin, for the request or --why, never both", async () => {
    const instance = await stubInstance((_request, respond) =>
      respond(201, { ok: true, id: gmail, similar: [] })
    );
    const why = "Sales reads every reply.\nThey live in Gmail.\n";
    const piped = await runCli(["request", "Gmail integration", "--why", "-"], {
      env: env(instance.url),
      input: why
    });
    expect(piped, piped.stderr).toMatchObject({ status: 0 });
    expect(lastSent(instance.requests)?.body).toEqual({ text: "Gmail integration", why });

    const both = await runCli(["request", "-", "--why", "-", "--json"], {
      env: env(instance.url),
      input: why
    });
    expect(both.status).toBe(1);
    expect(JSON.parse(both.stderr)).toMatchObject({ kind: "local" });
    expect(api(instance.requests)).toHaveLength(1);
  });

  it("links a request to a match, unlinks it and withdraws it", async () => {
    const instance = await stubInstance((request, respond) => {
      if (request.method === "PUT" && request.url === `/api/requests/${rsa}/link`)
        return respond(200, { ok: true, id: rsa, link: general });
      if (request.method === "DELETE" && request.url === `/api/requests/${rsa}/link`)
        return respond(200, { ok: true, id: rsa, link: null });
      if (request.method === "DELETE" && request.url === `/api/submissions/${rsa}`)
        return respond(200, { ok: true, id: rsa });
      respond(404, unknownRoute);
    });
    const link = ["request", "link", rsa, "gen_encryption", "--why", "TLS covers it"];
    const linked = await runCli([...link, "--json"], { env: env(instance.url) });
    expect(linked, linked.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(linked.stdout)).toEqual({ ok: true, id: rsa, link: general });
    expect(lastSent(instance.requests)).toMatchObject({
      body: { to: "gen_encryption", why: "TLS covers it" },
      patchyCli: expect.stringMatching(/^\S+ request \S+$/)
    });
    expect((await runCli(link, { env: env(instance.url) })).stdout.trim().split("\n")).toEqual([
      `Linked ${rsa} to gen_encryption  shipped  Postgres encryption options`,
      "  Every Postgres connection is encrypted with TLS."
    ]);

    const unlinked = await runCli(["request", "unlink", rsa, "--json"], {
      env: env(instance.url)
    });
    expect(JSON.parse(unlinked.stdout)).toEqual({ ok: true, id: rsa, link: null });

    const withdrawn = await runCli(["request", "withdraw", rsa], { env: env(instance.url) });
    expect(withdrawn, withdrawn.stderr).toMatchObject({ status: 0 });
    expect(withdrawn.stdout.trim()).toBe(`Withdrew ${rsa}: it is deleted.`);
    expect(
      JSON.parse(
        (await runCli(["request", "withdraw", rsa, "--json"], { env: env(instance.url) })).stdout
      )
    ).toEqual({ ok: true, id: rsa });
  });
});

describe("patchy feedback", () => {
  it("sends the note and prints its id", async () => {
    const instance = await stubInstance((request, respond) =>
      request.method === "POST" && request.url === "/api/feedback"
        ? respond(201, { ok: true, id: odd })
        : respond(404, unknownRoute)
    );
    const note = "Ran patchy publish; expected a URL; it printed nothing.";
    const json = await runCli(["feedback", note, "--json"], { env: env(instance.url) });
    expect(json, json.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, id: odd });
    expect(lastSent(instance.requests)).toMatchObject({
      body: { text: note },
      patchyCli: expect.stringMatching(/^\S+ feedback \S+$/)
    });

    const piped = await runCli(["feedback", "-"], { env: env(instance.url), input: `${note}\n` });
    expect(piped.stdout.trim()).toBe(`Sent feedback ${odd} to Patchy's team.`);
    expect(lastSent(instance.requests)?.body).toEqual({ text: `${note}\n` });
  });

  it("lists a page of the person's own, then the next by its cursor", async () => {
    const page = {
      submissions: [
        {
          id: odd,
          kind: "feedback",
          createdAt: "2026-11-03T17:50:00.000Z",
          surface: "cli",
          agent: "claude-code"
        },
        {
          id: slow,
          kind: "feedback",
          createdAt: "2026-11-03T17:40:00.000Z",
          surface: "dashboard",
          agent: null
        }
      ],
      nextCursor: "c_2"
    };
    const instance = await stubInstance((request, respond) => {
      const url = new URL(request.url, "http://instance.test");
      if (request.method !== "GET" || url.pathname !== "/api/submissions")
        return respond(404, unknownRoute);
      if (url.searchParams.get("cursor") === "bad")
        return respond(400, { ok: false, error: "Invalid cursor: send a page's `nextCursor`." });
      respond(200, url.searchParams.has("cursor") ? { submissions: [], nextCursor: null } : page);
    });
    const json = await runCli(["feedback", "list", "--json"], { env: env(instance.url) });
    expect(json, json.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toEqual(page);
    expect(lastSent(instance.requests)?.url).toBe("/api/submissions?kind=feedback");

    const text = await runCli(["feedback", "list"], { env: env(instance.url) });
    expect(text.stdout.trim().split("\n")).toEqual([
      `${odd}  2026-11-03T17:50:00.000Z  (cli, claude-code)`,
      `${slow}  2026-11-03T17:40:00.000Z  (dashboard)`,
      "More: patchy feedback list --cursor c_2"
    ]);

    const last = await runCli(["feedback", "list", "--cursor", "c_2"], { env: env(instance.url) });
    expect(lastSent(instance.requests)?.url).toBe("/api/submissions?kind=feedback&cursor=c_2");
    expect(last.stdout.trim()).toBe("You have sent no feedback.");

    const bad = await runCli(["feedback", "list", "--cursor", "bad"], { env: env(instance.url) });
    expect(bad).toMatchObject({
      status: 2,
      stderr: "Invalid cursor: send a page's `nextCursor`.\n"
    });
  });
});

describe("before sending", () => {
  it("checks each text against the store's bounds, in characters, and sends nothing past them", async () => {
    const instance = await stubInstance((request, respond) =>
      request.method === "POST" && request.url === "/api/requests"
        ? respond(201, { ok: true, id: gmail, similar: [] })
        : respond(404, unknownRoute)
    );
    const long = "x".repeat(4_001);
    for (const [args, input, error] of [
      [["request", "-"], "", "The request must be 3–200 characters; it is 0. Nothing was sent."],
      [
        ["request", "x".repeat(201)],
        "",
        "The request must be 3–200 characters; it is 201. Nothing was sent."
      ],
      [
        ["request", "Gmail", "--why", long],
        "",
        "--why must be at most 4,000 characters; it is 4,001. Nothing was sent."
      ],
      [
        ["request", "link", rsa, "gen_encryption", "--why", long],
        "",
        "--why must be at most 4,000 characters; it is 4,001. Nothing was sent."
      ],
      [
        ["feedback", "  "],
        "",
        "The feedback must be 1–4,000 characters; it is 0. Nothing was sent."
      ],
      [
        ["feedback", "-"],
        "y".repeat(100_000),
        "The feedback on stdin is longer than 4,000 characters. Nothing was sent."
      ]
    ] as const) {
      const result = await runCli([...args, "--json"], { env: env(instance.url), input });
      expect(result.status, args.join(" ").slice(0, 60)).toBe(1);
      expect(JSON.parse(result.stderr)).toEqual({ ok: false, kind: "local", error });
    }
    expect(api(instance.requests)).toHaveLength(0);

    // A title at the bound counts characters, not UTF-16 code units, as the store does.
    const emoji = await runCli(["request", "🙂".repeat(200)], { env: env(instance.url) });
    expect(emoji, emoji.stderr).toMatchObject({ status: 0 });
    expect(api(instance.requests)).toHaveLength(1);
  });

  it("stops reading stdin as soon as it passes the bound, without waiting for its end", async () => {
    const instance = await stubInstance((_request, respond) => respond(201, { ok: true, id: odd }));
    // One character over, and stdin stays open: only a CLI that stops at the bound exits.
    const over = await withStdin(
      ["feedback", "-", "--json"],
      instance.url,
      "y".repeat(4_001),
      false
    );
    expect(over.status).toBe(1);
    expect(JSON.parse(over.stderr).error).toBe(
      "The feedback on stdin is longer than 4,000 characters. Nothing was sent."
    );
    expect(api(instance.requests)).toHaveLength(0);
  });

  it("refuses stdin that isn't UTF-8", async () => {
    const instance = await stubInstance((_request, respond) => respond(201, { ok: true, id: odd }));
    const latin1 = Buffer.from("Publish failed in the café patch", "latin1");
    const result = await withStdin(["feedback", "-", "--json"], instance.url, latin1, true);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr).error).toBe("stdin isn't valid UTF-8. Nothing was sent.");
    expect(api(instance.requests)).toHaveLength(0);
  });

  it("refuses an id the store couldn't have minted, before it goes in a path", async () => {
    const instance = await stubInstance((_request, respond) =>
      respond(200, { ok: true, id: rsa, link: { id: "gen_it's", title: "TLS", status: "open" } })
    );
    for (const [args, error] of [
      [
        ["request", "unlink", `req_${"a".repeat(97)}`],
        `"req_${"a".repeat(97)}" isn't a request id`
      ],
      [["feedback", "withdraw", rsa], `"${rsa}" isn't a feedback id`],
      [["request", "link", odd, "gen_encryption"], `"${odd}" isn't a request id`]
    ] as const) {
      const result = await runCli([...args, "--json"], { env: env(instance.url) });
      expect(result.status, args.join(" ")).toBe(1);
      expect(JSON.parse(result.stderr).error).toContain(error);
    }
    expect(api(instance.requests)).toHaveLength(0);

    // A match id travels in the body and is the instance's to judge: a general request's has no shape.
    const linked = await runCli(["request", "link", rsa, "gen_it's"], { env: env(instance.url) });
    expect(linked, linked.stderr).toMatchObject({ status: 0 });
    expect(lastSent(instance.requests)?.body).toEqual({ to: "gen_it's" });
  });
});

describe("refusals", () => {
  it.each([
    {
      status: 422,
      body: {
        ok: false,
        code: "contains_secret",
        error:
          "Nothing was stored: `why` holds a GitHub token. Remove it, or replace it with <token>, and send it again.",
        secrets: [{ field: "why", kind: "github_token" }]
      }
    },
    {
      status: 422,
      body: {
        ok: false,
        code: "invalid_text",
        error: "Nothing was stored: `text` must be 3–200 characters, with no control characters.",
        field: "text"
      }
    },
    {
      status: 429,
      body: {
        ok: false,
        code: "rate_limited",
        error:
          "Nothing was stored: a person sends at most 10 requests and feedback a minute. Send it again in 42 seconds.",
        retryAfterSeconds: 42
      }
    }
  ])("$body.code is exit 2 in the instance's words", async ({ status, body }) => {
    const instance = await stubInstance((_request, respond) => respond(status, body));
    const json = await runCli(["request", "Gmail integration", "--json"], {
      env: env(instance.url)
    });
    expect(json).toMatchObject({ status: 2, stdout: "" });
    expect(JSON.parse(json.stderr)).toMatchObject({
      ok: false,
      error: body.error,
      kind: "rejected",
      code: body.code
    });
    const text = await runCli(["feedback", "Something odd"], { env: env(instance.url) });
    expect(text).toMatchObject({ status: 2, stderr: `${body.error}\n` });
  });

  it("relays not_found and invalid_link from link, unlink and withdraw as exit 2", async () => {
    const instance = await stubInstance((request, respond) =>
      request.method === "PUT"
        ? respond(422, { ok: false, code: "invalid_link", error: "Nothing changed: no." })
        : respond(404, { ok: false, code: "not_found", error: "You sent nothing with that id." })
    );
    for (const args of [
      ["request", "link", rsa, rsa],
      ["request", "unlink", tls],
      ["feedback", "withdraw", slow]
    ]) {
      const result = await runCli([...args, "--json"], { env: env(instance.url) });
      expect(result.status, args.join(" ")).toBe(2);
      expect(JSON.parse(result.stderr)).toMatchObject({
        kind: "rejected",
        code: args[1] === "link" ? "invalid_link" : "not_found"
      });
    }
  });

  it("an instance without requests and feedback is exit 2, saying it doesn't take them yet", async () => {
    const instance = await stubInstance((_request, respond) => respond(404, unknownRoute));
    for (const [kind, ...args] of [
      ["request", "Gmail integration"],
      ["request", "link", rsa, "gen_encryption"],
      ["request", "unlink", rsa],
      ["request", "list"],
      ["request", "withdraw", rsa],
      ["feedback", "Something odd"],
      ["feedback", "list"],
      ["feedback", "withdraw", odd]
    ] as const) {
      const result = await runCli([kind, ...args, "--json"], { env: env(instance.url) });
      expect(result.status, `${kind} ${args.join(" ")}`).toBe(2);
      expect(JSON.parse(result.stderr)).toEqual({
        ok: false,
        kind: "rejected",
        error: `${instance.url} doesn't take ${kind === "request" ? "requests" : "feedback"} yet.`
      });
    }
  });

  it("a request offers patchy feedback after an answer it can't use, not one cut off, and patchy feedback never does", async () => {
    let answer: "500" | "unreadable refusal" = "500";
    const instance = await stubInstance((_request, respond) =>
      answer === "500"
        ? respond(500, { message: "Internal error" })
        : // A declared refusal's status with a body that isn't JSON at all.
          respond(422, undefined)
    );
    const run = (args: ReadonlyArray<string>) => runCli(args, { env: env(instance.url) });
    const [request, requestJson, ...feedback] = await Promise.all([
      run(["request", "Gmail integration"]),
      run(["request", "Gmail integration", "--json"]),
      run(["feedback", "Something odd"]),
      run(["feedback", "Something odd", "--json"]),
      run(["feedback", "list"]),
      run(["feedback", "list", "--json"])
    ]);
    expect(request.status).toBe(3);
    expect(request.stderr).toBe(
      `${instance.url} answered 500, so the request may have been stored anyway.\n` +
        `Run patchy request list to check before sending it again.\n${hint}\n`
    );
    expect(JSON.parse(requestJson.stderr)).toMatchObject({
      kind: "unreachable",
      feedbackHint: hint
    });
    for (const result of feedback) {
      expect(result.status).toBe(3);
      expect(result.stderr).not.toContain("If Patchy got this wrong");
      expect(result.stderr).not.toContain("feedbackHint");
    }

    answer = "unreadable refusal";
    const [unreadable, unreadableJson] = await Promise.all([
      run(["request", "Gmail integration"]),
      run(["request", "Gmail integration", "--json"])
    ]);
    expect(unreadable.status).toBe(3);
    expect(unreadable.stderr).toBe(
      `${instance.url} answered with a body the CLI could not read, so the request may have been stored anyway.\n` +
        `Run patchy request list to check before sending it again.\n${hint}\n`
    );
    expect(JSON.parse(unreadableJson.stderr)).toMatchObject({
      kind: "unreachable",
      feedbackHint: hint
    });

    // A declared refusal's headers, then a body that stops arriving: no answer at all.
    const cut = await cutInstance(422);
    const [cutOff, cutOffJson] = await Promise.all([
      runCli(["request", "Gmail integration"], { env: env(cut) }),
      runCli(["request", "Gmail integration", "--json"], { env: env(cut) })
    ]);
    expect(cutOff.status).toBe(3);
    expect(cutOff.stderr).toBe(
      `${cut} answered with a body the CLI could not read, so the request may have been stored anyway.\n` +
        "Run patchy request list to check before sending it again.\n"
    );
    expect(cutOffJson.status).toBe(3);
    expect(JSON.parse(cutOffJson.stderr)).not.toHaveProperty("feedbackHint");
  });

  it("a send whose answer is lost or unreadable is exit 3, sent once, and says to check the list first", async () => {
    let answer: "drop" | "502" | "garbled" | "unreadable refusal" | "empty 403" = "drop";
    const instance = await stubInstance((_request, respond, disconnect) =>
      answer === "drop"
        ? disconnect()
        : answer === "502"
          ? respond(502, { message: "Bad gateway" })
          : answer === "garbled"
            ? respond(201, { ok: true })
            : answer === "empty 403"
              ? // A status the routes don't declare, such as a proxy's, with nothing in it.
                respond(403, undefined)
              : // A declared refusal's status with a body that isn't JSON at all.
                respond(422, undefined)
    );
    const dropped = await runCli(["request", "Gmail integration"], { env: env(instance.url) });
    expect(dropped.status).toBe(3);
    expect(dropped.stderr).toBe(
      `${instance.url} could not be reached, or dropped the connection, so the request may have been stored anyway.\n` +
        "Run patchy request list to check before sending it again.\n"
    );
    expect(posts(instance.requests, "/api/requests")).toHaveLength(1);

    answer = "502";
    const failed = await runCli(["feedback", "Something odd", "--json"], {
      env: env(instance.url)
    });
    expect(failed.status).toBe(3);
    expect(JSON.parse(failed.stderr)).toEqual({
      ok: false,
      kind: "unreachable",
      error:
        `${instance.url} answered 502, so the feedback may have been stored anyway.\n` +
        "Run patchy feedback list to check before sending it again."
    });
    expect(posts(instance.requests, "/api/feedback")).toHaveLength(1);

    for (const unreadable of ["garbled", "unreadable refusal"] as const) {
      answer = unreadable;
      const result = await runCli(["feedback", "Something odd", "--json"], {
        env: env(instance.url)
      });
      expect(result.status, unreadable).toBe(3);
      expect(JSON.parse(result.stderr)).toEqual({
        ok: false,
        kind: "unreachable",
        error:
          `${instance.url} answered with a body the CLI could not read, so the feedback may have been stored anyway.\n` +
          "Run patchy feedback list to check before sending it again."
      });
    }
    expect(posts(instance.requests, "/api/feedback")).toHaveLength(3);

    answer = "empty 403";
    const forbidden = await runCli(["request", "Gmail integration", "--json"], {
      env: env(instance.url)
    });
    expect(forbidden.status).toBe(3);
    expect(JSON.parse(forbidden.stderr)).toEqual({
      ok: false,
      kind: "unreachable",
      error:
        `${instance.url} answered 403, so the request may have been stored anyway.\n` +
        "Run patchy request list to check before sending it again.",
      // The instance answered, though with nothing the CLI could read.
      feedbackHint: hint
    });
    // Away from a send the same answer is still the instance's: listing changes nothing.
    const listed = await runCli(["request", "list", "--json"], { env: env(instance.url) });
    expect(listed.status).toBe(2);
  });
});

describe("on a self-hosted instance", () => {
  const notTaken =
    "Requests and feedback are turned off on this Patchy, so nothing sent from it reaches Patchy's team.";

  it("request and feedback are exit 2 in the instance's words, and never say they sent", async () => {
    const instance = await stubInstance(
      (_request, respond) => respond(404, { ok: false, error: notTaken }),
      undefined,
      undefined,
      undefined,
      false
    );
    for (const args of [
      ["request", "Gmail integration"],
      ["feedback", "Something odd"]
    ]) {
      const json = await runCli([...args, "--json"], { env: env(instance.url) });
      expect(json, args[0]).toMatchObject({ status: 2, stdout: "" });
      expect(JSON.parse(json.stderr)).toEqual({ ok: false, error: notTaken, kind: "rejected" });
      const text = await runCli(args, { env: env(instance.url) });
      expect(text, args[0]).toMatchObject({ status: 2, stdout: "", stderr: `${notTaken}\n` });
    }
  });

  it("says whether Patchy's team has what it sent and withdrew, or that it couldn't confirm it", async () => {
    let reached: "confirmed" | "unconfirmed" = "confirmed";
    const instance = await stubInstance((request, respond) => {
      if (request.method === "POST" && request.url === "/api/requests")
        return respond(201, { ...filed, similar: [], reachedPatchysTeam: reached });
      if (request.method === "POST" && request.url === "/api/feedback")
        return respond(201, { ok: true, id: odd, reachedPatchysTeam: reached });
      if (request.method === "DELETE" && request.url === `/api/submissions/${odd}`)
        return respond(200, { ok: true, id: odd, reachedPatchysTeam: reached });
      respond(404, unknownRoute);
    });
    const run = (args: ReadonlyArray<string>) => runCli(args, { env: env(instance.url) });
    const lines = async (args: ReadonlyArray<string>) =>
      (await run(args)).stdout.trim().split("\n");

    // Confirmed, a send says what Patchy Cloud's does; a withdrawal says the team was told.
    expect((await lines(["request", "Gmail integration"]))[0]).toBe(
      `Sent request ${rsa} to Patchy's team.`
    );
    expect(await lines(["feedback", "It broke"])).toEqual([
      `Sent feedback ${odd} to Patchy's team.`
    ]);
    expect(await lines(["feedback", "withdraw", odd])).toEqual([
      `Withdrew ${odd}: it is deleted here, and Patchy's team has been asked to drop it.`
    ]);
    expect(JSON.parse((await run(["feedback", "withdraw", odd, "--json"])).stdout)).toEqual({
      ok: true,
      id: odd,
      reachedPatchysTeam: "confirmed"
    });

    reached = "unconfirmed";
    const request = await run(["request", "Gmail integration"]);
    expect(request, request.stderr).toMatchObject({ status: 0, stderr: "" });
    expect(request.stdout.trim().split("\n")).toEqual([
      `Saved request ${rsa} here. This Patchy couldn't confirm it reached Patchy's team.`,
      "Nothing else is required."
    ]);
    expect(JSON.parse((await run(["request", "Gmail integration", "--json"])).stdout)).toEqual({
      ok: true,
      id: rsa,
      reachedPatchysTeam: "unconfirmed",
      similar: [],
      next: "Nothing else is required."
    });
    expect(await lines(["feedback", "It broke"])).toEqual([
      `Saved feedback ${odd} here. This Patchy couldn't confirm it reached Patchy's team.`
    ]);
    expect(JSON.parse((await run(["feedback", "It broke", "--json"])).stdout)).toEqual({
      ok: true,
      id: odd,
      reachedPatchysTeam: "unconfirmed"
    });
    expect(await lines(["feedback", "withdraw", odd])).toEqual([
      `Withdrew ${odd}: it is deleted here. This Patchy couldn't confirm Patchy's team was asked to drop it.`
    ]);
    // Sent once each: the CLI never sends again on its own.
    expect(posts(instance.requests, "/api/feedback")).toHaveLength(3);
  });

  it("a failure after its release says it takes no feedback offers no patchy feedback", async () => {
    const look = path.join(tempDir(), "look");
    cpSync(lookFixtureDir("patchy"), look, { recursive: true });
    const args = ["look", "publish", look, "--note", "darker"];
    const failing: Parameters<typeof stubInstance>[0] = (_request, respond) =>
      respond(500, { message: "Internal error" });
    const [selfHosted, older] = await Promise.all([
      stubInstance(failing, undefined, undefined, undefined, false),
      // An instance released before its release said offers it as before.
      stubInstance(failing)
    ]);
    const [text, json, olderText] = await Promise.all([
      runCli(args, { env: env(selfHosted.url) }),
      runCli([...args, "--json"], { env: env(selfHosted.url) }),
      runCli(args, { env: env(older.url) })
    ]);
    expect(api(selfHosted.requests).map((request) => request.url)).toContain("/api/release");
    expect(text.status).toBe(3);
    expect(text.stderr).not.toContain(hint);
    expect(json.status).toBe(3);
    expect(JSON.parse(json.stderr)).not.toHaveProperty("feedbackHint");
    expect(olderText.status).toBe(3);
    expect(olderText.stderr).toContain(hint);
  });
});
