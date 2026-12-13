// The CLI contract from outside: setup, the exit-code ladder, login, keys and status.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { CURRENT_RELEASE } from "@patchy/api";
import { DEV_SEED } from "@patchy/auth/seed";
import {
  binPath,
  cutInstance,
  htmlFile,
  identity,
  readJson,
  requestBarrier,
  runCli,
  stubInstance,
  tempDir
} from "./test/cli.js";

describe("patchy setup", () => {
  it("links a copy of the bundled skill, removes both, and refuses a path it does not own", async () => {
    const home = tempDir();
    const env = { HOME: home };
    const agents = path.join(home, ".agents/skills/patchy");
    const claude = path.join(home, ".claude/skills/patchy");
    const copy = path.join(home, ".patchy/skills/patchy");
    const linked = await runCli(["setup", "--json"], { env });
    expect(linked).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(linked.stdout)).toEqual({
      ok: true,
      linked: [agents, claude],
      skill: path.join(copy, "SKILL.md")
    });
    // The whole bundled directory, references included.
    expect(existsSync(path.join(claude, "references/onboarding.md"))).toBe(true);

    const removed = await runCli(["setup", "--remove", "--json"], { env });
    expect(removed).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(removed.stdout)).toEqual({
      ok: true,
      removed: [agents, claude, copy],
      warnings: []
    });

    mkdirSync(claude, { recursive: true });
    const refused = await runCli(["setup", "--json"], { env });
    expect(refused).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(refused.stderr)).toMatchObject({
      ok: false,
      kind: "local",
      code: "skill_conflict",
      error: expect.stringContaining(claude)
    });
    expect(existsSync(agents)).toBe(false);
  });
});

describe("the patchy executable", () => {
  it("runs the CLI, and refuses a Node older than the package needs before loading it", async () => {
    expect(await runCli(["--version"], { cli: binPath })).toMatchObject({
      status: 0,
      stdout: `${CURRENT_RELEASE}\n`
    });
    const preload = path.join(tempDir(), "old-node.mjs");
    writeFileSync(
      preload,
      'Object.defineProperty(process.versions, "node", { value: "22.21.1" });\n'
    );
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
    const text = await runCli(["--version"], { cli: binPath, env });
    expect(text).toMatchObject({ status: 1, stdout: "" });
    expect(text.stderr).toContain("Patchy needs Node.js 22.22.0 or newer; this is 22.21.1.");
    const json = await runCli(["status", "--json"], { cli: binPath, env });
    expect(json).toMatchObject({ status: 1, stdout: "" });
    expect(JSON.parse(json.stderr)).toMatchObject({
      ok: false,
      kind: "local",
      error: expect.stringContaining("this is 22.21.1")
    });
  });
});

describe("the exit-code ladder", async () => {
  it.each(["SIGINT", "SIGTERM"] as const)(
    "exits 130 on %s, as Effect's interruption",
    async (signal) => {
      // The held request marks the CLI as mid-command; runCli registers the child for cleanup.
      const barrier = requestBarrier();
      const instance = await stubInstance(barrier.handler);
      let child: ChildProcess | undefined;
      const running = runCli(["whoami", "--api-url", instance.url], {
        env: { PATCHY_API_TOKEN: "t" },
        onSpawn: (spawned) => {
          child = spawned;
        }
      });
      await barrier.wait(running);
      child?.kill(signal);
      expect((await running).status).toBe(130);
    }
  );

  it("exits 1 when the caller can fix it: a file that fails validation", async () => {
    const dir = tempDir();
    const file = htmlFile(
      dir,
      "bad.html",
      '<!doctype html><title>x</title><script src="https://cdn.example.com/app.js"></script>'
    );

    const text = await runCli(["validate", file], { stateDir: dir });
    expect(text.status).toBe(1);
    expect(text.stdout).toBe("");
    expect(text.stderr).toBe(
      "The HTML bundle is not self-contained or uses unsupported external dependencies:\n- <script> src is not embedded\nInline every resource in the HTML, for example as a data: URL.\n"
    );

    const json = await runCli(["validate", file, "--json"], { stateDir: dir });
    expect(json.status).toBe(1);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toMatchObject({ ok: false, kind: "local" });
  });

  it("exits 2 when the instance answered and said no: a rejected token", async () => {
    const instance = await stubInstance((_, respond) =>
      respond(401, { ok: false, error: "Missing or invalid API token." })
    );
    const result = await runCli(["whoami", "--api-url", instance.url, "--json"], {
      env: { PATCHY_API_TOKEN: "bad-token" }
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({
      ok: false,
      error: "Missing or invalid API token.",
      kind: "rejected"
    });
    expect(result.stderr).not.toContain("bad-token");
  });

  it("points login at first-run setup without suggesting feedback or retrying an outage", async () => {
    const instance = await stubInstance((_, respond) =>
      respond(
        503,
        { ok: false, error: "This Patchy isn't set up yet." },
        { "patchy-setup": "required" }
      )
    );
    const result = await runCli(["login", "--api-url", instance.url, "--json"]);
    expect(result.status).toBe(3);
    expect(JSON.parse(result.stderr)).toEqual({
      ok: false,
      kind: "unreachable",
      error: expect.stringContaining("private setup link from docker compose logs patchy")
    });
  });

  it("exits 3 when there was no usable answer: a 5xx, an unreadable body, or none that arrived whole", async () => {
    const hint = `If Patchy got this wrong, tell Patchy's team: patchy feedback "<what you ran and what happened>"`;
    const env = { PATCHY_API_TOKEN: "token" };
    const [instance, garbled, cut, cutRefusal] = await Promise.all([
      stubInstance((_, respond) => respond(503, "<html>down</html>")),
      stubInstance((_, respond) => respond(200, { surprise: true })),
      cutInstance(),
      cutInstance(503)
    ]);
    const [down, downJson, unreadable, ...nobody] = await Promise.all([
      runCli(["whoami", "--api-url", instance.url], { env }),
      runCli(["whoami", "--api-url", instance.url, "--json"], { env }),
      runCli(["whoami", "--api-url", garbled.url, "--json"], { env }),
      ...["http://127.0.0.1:1", "http://patchy.invalid", cut].map((url) =>
        runCli(["whoami", "--api-url", url, "--json"], { env })
      ),
      // Listing rows declares a 503, so its body is read; this one stops arriving.
      runCli(["list", "some-patch", "tasks", "--api-url", cutRefusal, "--json"], { env })
    ]);
    // An answer Patchy may have gotten wrong offers feedback, once; no answer at all doesn't.
    const error = `${instance.url} answered 503. Try again later, or tell the operator.`;
    expect(down).toMatchObject({ status: 3, stderr: `${error}\n${hint}\n` });
    expect(downJson.status).toBe(3);
    expect(JSON.parse(downJson.stderr)).toEqual({
      ok: false,
      error,
      kind: "unreachable",
      feedbackHint: hint
    });
    expect(unreadable.status).toBe(3);
    expect(JSON.parse(unreadable.stderr)).toMatchObject({
      kind: "unreachable",
      feedbackHint: hint
    });
    for (const result of nobody) {
      expect(result.status).toBe(3);
      const failure = JSON.parse(result.stderr);
      expect(failure).toMatchObject({ ok: false, kind: "unreachable" });
      expect(failure).not.toHaveProperty("feedbackHint");
    }
  });
});

const pendingLogin = {
  deviceCode: "private-device-secret",
  userCode: "BCDF-GHJK",
  verificationUrl: "http://instance.test/login/device?code=BCDF-GHJK",
  verificationUrlBare: "http://instance.test/login/device",
  interval: 5,
  expiresAt: "2099-01-01T00:00:00.000Z"
};

describe("patchy login", () => {
  it("hands off without exposing the device secret and resumes the same login", async () => {
    const instance = await stubInstance((request, respond) => {
      if (request.url === "/api/login/device") {
        return respond(201, {
          ok: true,
          deviceCode: "private-device-secret",
          userCode: "BCDF-GHJK",
          verificationUrl: "http://instance.test/login/device?code=BCDF-GHJK",
          verificationUrlBare: "http://instance.test/login/device",
          interval: 5,
          expiresAt: "2099-01-01T00:00:00.000Z"
        });
      }
      respond(200, { ok: true, status: "pending" });
    });
    const options = { stateDir: tempDir(), env: { PATCHY_API_URL: instance.url } };
    const first = await runCli(["login", "--json"], options);
    expect(first.status).toBe(0);
    expect(first.stderr).toBe("");
    expect(JSON.parse(first.stdout)).toMatchObject({
      status: "awaiting_confirmation",
      userCode: "BCDF-GHJK",
      next: "patchy login --complete BCDF-GHJK",
      notWaitingBecause: "--json"
    });
    expect(first.stdout).not.toContain("private-device-secret");
    const resumed = await runCli(["login", "--json"], options);
    expect(resumed.status).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ userCode: "BCDF-GHJK" });
    expect(instance.requests.filter((r) => r.url === "/api/login/device")).toHaveLength(1);
    const pending = await runCli(["login", "--complete", "--wait", "0", "--json"], options);
    expect(pending.status).toBe(0);
    expect(JSON.parse(pending.stdout)).toMatchObject({
      status: "pending",
      next: "patchy login --complete BCDF-GHJK"
    });
  });

  it("keeps an explicit instance in next even when a worktree selects another instance", async () => {
    const instance = await stubInstance((request, respond) =>
      request.url === "/api/login/device"
        ? respond(201, { ok: true, ...pendingLogin })
        : respond(200, { ok: true, status: "pending" })
    );
    const worktree = tempDir();
    mkdirSync(path.join(worktree, ".local", "dev"), { recursive: true });
    writeFileSync(
      path.join(worktree, ".local", "dev", "env"),
      "PATCHY_API_URL=http://127.0.0.1:1\nPATCHY_API_TOKEN=seed\n"
    );
    const options = { stateDir: tempDir(), cwd: worktree };
    const first = await runCli(["login", "--api-url", instance.url, "--json"], options);
    expect(first.status).toBe(0);
    const next = JSON.parse(first.stdout).next as string;
    const resumed = await runCli(
      next.slice("patchy ".length).replaceAll("'", "").split(" ").concat("--wait", "0", "--json"),
      options
    );
    expect(resumed.status).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      status: "pending",
      userCode: pendingLogin.userCode
    });
    expect(instance.requests.at(-1)?.url).toBe("/api/login/device/token");
    const logout = await runCli(["logout", "--api-url", instance.url, "--json"], options);
    expect(logout.status).toBe(0);
    expect(JSON.parse(logout.stdout)).toMatchObject({
      warnings: ["This worktree's dev instance still publishes with its seeded key"]
    });
  });

  it("refuses a foreign code without polling or losing the live handoff", async () => {
    const instance = await stubInstance((_, respond) => respond(500, {}));
    const dir = tempDir();
    const saved = { hosts: { [instance.url]: pendingLogin } };
    writeFileSync(path.join(dir, "device-login.json"), JSON.stringify(saved));
    const result = await runCli(["login", "--complete", "XXXX-XXXX", "--json"], {
      stateDir: dir,
      env: { PATCHY_API_URL: instance.url }
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      kind: "local",
      error: expect.stringContaining(`has code ${pendingLogin.userCode}, not XXXX-XXXX`)
    });
    expect(instance.requests).toHaveLength(0);
    expect(readJson(path.join(dir, "device-login.json"))).toEqual(saved);
  });

  it.each([
    ["denied", "The login was denied in the browser. Nothing was saved. Run: patchy login"],
    [
      "expired",
      "The login expired before it was confirmed (codes last ten minutes). Run: patchy login"
    ],
    ["unknown", null]
  ])(
    "reports the instance's %s answer even after local expiry, preserving the old key",
    async (code, copy) => {
      const instance = await stubInstance((_, respond) =>
        respond(410, { ok: false, error: "Gone", code })
      );
      const dir = tempDir();
      writeFileSync(
        path.join(dir, "device-login.json"),
        JSON.stringify({
          hosts: { [instance.url]: { ...pendingLogin, expiresAt: "2000-01-01T00:00:00.000Z" } }
        })
      );
      const credential = {
        hosts: { [instance.url]: { token: "previous-key", source: "auth-set" } }
      };
      writeFileSync(path.join(dir, "credentials.json"), JSON.stringify(credential));
      const result = await runCli(["login", "--complete", "--json"], {
        stateDir: dir,
        env: { PATCHY_API_URL: instance.url }
      });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr)).toEqual({
        ok: false,
        kind: "rejected",
        error:
          copy ??
          `No login is pending for code ${pendingLogin.userCode} on ${instance.url}; it may already have been reported. Run: patchy login`
      });
      expect(instance.requests).toHaveLength(1);
      expect(readJson(path.join(dir, "device-login.json"))).toEqual({ hosts: {} });
      expect(readJson(path.join(dir, "credentials.json"))).toEqual(credential);
    }
  );

  // An empty PATCHY_API_TOKEN acts as unset; a set one keeps precedence over the saved login.
  it.each(["", "environment-key"])(
    "reports a saved login and any environment override (PATCHY_API_TOKEN=%j)",
    async (token) => {
      const instance = await stubInstance((request, respond) =>
        request.url === "/api/login/device/token"
          ? respond(200, {
              ok: true,
              status: "complete",
              token: "one-time-key",
              machine: identity.machine,
              company: { handle: identity.company.handle, name: identity.company.name },
              user: { email: identity.user.email },
              expiresAt: "2099-01-01T00:00:00.000Z"
            })
          : respond(200, identity)
      );
      const dir = tempDir();
      writeFileSync(
        path.join(dir, "device-login.json"),
        JSON.stringify({ hosts: { [instance.url]: pendingLogin } })
      );
      const options = { stateDir: dir, env: { PATCHY_API_TOKEN: token } };
      const warnings = token
        ? ["Login saved. PATCHY_API_TOKEN is still set and takes precedence over this login."]
        : [];
      const result = await runCli(
        ["login", "--complete", "--api-url", instance.url, "--json"],
        options
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        status: "logged_in",
        instanceUrl: instance.url,
        company: { handle: identity.company.handle, name: identity.company.name },
        user: { email: identity.user.email },
        machine: identity.machine,
        credentialsPath: path.join(dir, "credentials.json"),
        warnings
      });
      expect(instance.requests.map((r) => r.url)).toEqual(["/api/login/device/token"]);
      expect(readJson(path.join(dir, "credentials.json"))).toMatchObject({
        hosts: { [instance.url]: { token: "one-time-key", source: "login" } }
      });
      expect(result.stdout + result.stderr).not.toContain("environment-key");
      expect(result.stdout + result.stderr).not.toContain("one-time-key");
      expect(JSON.parse((await runCli(["status"], options)).stdout)).toMatchObject({
        instanceUrl: instance.url,
        hasToken: true,
        tokenSource: token ? null : "login"
      });
      expect((await runCli(["whoami", "--json"], options)).status).toBe(0);
      expect(instance.requests.at(-1)?.authorization).toBe(`Bearer ${token || "one-time-key"}`);
      expect(readJson(path.join(dir, "device-login.json"))).toEqual({ hosts: {} });
    }
  );
});

describe("patchy logout", () => {
  it("forgets local state before a courtesy refusal and leaves environment and other instances alone", async () => {
    const dir = tempDir();
    const other = { token: "other-key", source: "auth-set" };
    const instance = await stubInstance((request, respond) => {
      expect(request.authorization).toBe("Bearer stored-key");
      expect(readJson(path.join(dir, "credentials.json"))).toEqual({
        hosts: { "http://other.test": other }
      });
      expect(readJson(path.join(dir, "device-login.json"))).toEqual({ hosts: {} });
      respond(401, { ok: false, error: "Missing or invalid API token." });
    });
    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({
        hosts: {
          [instance.url]: { token: "stored-key", source: "auth-set" },
          "http://other.test": other
        }
      })
    );
    writeFileSync(
      path.join(dir, "device-login.json"),
      JSON.stringify({ hosts: { [instance.url]: pendingLogin } })
    );
    const options = {
      stateDir: dir,
      env: { PATCHY_API_URL: instance.url, PATCHY_API_TOKEN: "env-key" }
    };
    const result = await runCli(["logout", "--json"], options);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      revoked: true,
      warnings: [expect.stringContaining("PATCHY_API_TOKEN")]
    });
    expect(result.stdout).not.toContain("stored-key");
    expect(JSON.parse((await runCli(["status"], options)).stdout)).toMatchObject({
      hasToken: true,
      tokenSource: null
    });
  });

  it("succeeds locally when revocation is unreachable, and whoami then requires login", async () => {
    const dir = tempDir();
    const url = "http://127.0.0.1:1";
    writeFileSync(
      path.join(dir, "credentials.json"),
      JSON.stringify({ hosts: { [url]: { token: "stored-key" } } })
    );
    writeFileSync(
      path.join(dir, "device-login.json"),
      JSON.stringify({ hosts: { [url]: pendingLogin } })
    );
    const options = { stateDir: dir, env: { PATCHY_API_URL: url } };
    const result = await runCli(["logout", "--json"], options);
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      instanceUrl: url,
      revoked: false,
      warnings: [
        "Logged out on this machine, but Patchy couldn't disconnect it. It ends on its own after 30 idle days, or disconnect it now on Your agents."
      ]
    });
    const whoami = await runCli(["whoami", "--json"], options);
    expect(whoami.status).toBe(1);
    expect(JSON.parse(whoami.stderr)).toMatchObject({
      kind: "local",
      error: expect.stringContaining("Run: patchy login")
    });
    expect(readJson(path.join(dir, "device-login.json"))).toEqual({ hosts: {} });
  });
});

describe("patchy auth set", async () => {
  it("saves keys per resolved instance without echoing them", async () => {
    const instance = await stubInstance((_, respond) => respond(500, {}));
    const result = await runCli(["auth", "set", "--api-url", instance.url, "--token-stdin"], {
      input: "pp_secret_one\n"
    });
    expect(result).toMatchObject({
      status: 0,
      stdout: expect.not.stringContaining("pp_secret_one"),
      stderr: ""
    });
    expect(readJson(path.join(result.stateDir, "credentials.json"))).toMatchObject({
      hosts: { [instance.url]: { token: "pp_secret_one", source: "auth-set" } }
    });
    expect(readJson(path.join(result.stateDir, "config.json"))).toEqual({
      apiUrl: instance.url
    });
    expect(instance.requests).toHaveLength(0);

    // A second instance sits beside the first; neither disturbs the other.
    const second = await runCli(["auth", "set", "--token-stdin", "--json"], {
      stateDir: result.stateDir,
      env: { PATCHY_API_URL: "http://two.test" },
      input: "pp_secret_two"
    });
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({ ok: true, instanceUrl: "http://two.test" });
    const hosts = (
      readJson(path.join(result.stateDir, "credentials.json")) as {
        hosts: Record<string, { token: string }>;
      }
    ).hosts;
    expect(Object.keys(hosts).sort()).toEqual([instance.url, "http://two.test"].sort());
  });

  it("rejects empty and multi-line input, and a prompt with no terminal", async () => {
    for (const [input, message] of [
      ["\n", "API token cannot be empty."],
      ["a\nb\n", "API token must be provided as a single line."],
      [" a \n", "API token cannot begin or end with whitespace."]
    ]) {
      const result = await runCli(["auth", "set", "--token-stdin"], { input });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`${message}\n`);
    }
    const prompt = await runCli(["auth", "set"], { input: "" });
    expect(prompt.status).toBe(1);
    expect(prompt.stderr).toMatch(/^Interactive token entry requires a terminal\./);
  });

  it("fails closed on a credentials file in the retired single-instance format", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ apiToken: "old" }));
    const result = await runCli(["auth", "set", "--token-stdin"], {
      stateDir: dir,
      input: "new\n"
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/retired single-instance format/);
    expect(readJson(path.join(dir, "credentials.json"))).toEqual({ apiToken: "old" });
  });
});

describe("patchy whoami", async () => {
  it("prints the identity as text or as the wire document", async () => {
    const instance = await stubInstance((_, respond) => respond(200, identity));
    const dir = tempDir();
    await runCli(["auth", "set", "--token-stdin", "--api-url", instance.url], {
      stateDir: dir,
      input: "pp_stored\n"
    });

    const text = await runCli(["whoami"], { stateDir: dir });
    expect(text).toMatchObject({
      status: 0,
      stdout: `User: ${DEV_SEED.userName} (${DEV_SEED.email})\nCompany: ${DEV_SEED.companyName} (${DEV_SEED.companyHandle})\nRole: ${DEV_SEED.role}\nMachine: ${DEV_SEED.tokenName} (${DEV_SEED.tokenId})\n`,
      stderr: ""
    });
    expect(instance.requests[0]).toMatchObject({
      url: "/api/me",
      authorization: "Bearer pp_stored",
      patchyCli: `${CURRENT_RELEASE} whoami unknown`
    });

    const json = await runCli(["whoami", "--json"], { stateDir: dir });
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual(identity);
  });

  it("names the coding agent running it, never the variable's value", async () => {
    const instance = await stubInstance((_, respond) => respond(200, identity));
    const result = await runCli(["whoami", "--api-url", instance.url], {
      env: { PATCHY_API_TOKEN: "pp_env", CODEX_THREAD_ID: "secret-thread-id" }
    });
    expect(result.status).toBe(0);
    expect(instance.requests.map((request) => request.patchyCli)).toEqual([
      `${CURRENT_RELEASE} whoami codex`
    ]);
  });
});

describe("patchy validate", async () => {
  it("passes a self-contained page that runs script, with warnings on stderr in text mode and in the document under --json", async () => {
    const dir = tempDir();
    const file = htmlFile(
      dir,
      "untitled.html",
      '<!doctype html><p>hi</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><script>document.body.append("ran")</script>'
    );
    const text = await runCli(["validate", file], { stateDir: dir });
    expect(text).toMatchObject({ status: 0, stdout: "HTML passed Patchy Cloud validation.\n" });
    expect(text.stderr).toMatch(/^Warning: /);

    const json = await runCli(["validate", file, "--json"], { stateDir: dir });
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    const document = JSON.parse(json.stdout) as { ok: boolean; warnings: string[] };
    expect(document.ok).toBe(true);
    expect(document.warnings.length).toBeGreaterThan(0);
  });

  it("allows a page up to the 10 MiB bundle cap and refuses one past it as too_large", async () => {
    const dir = tempDir();
    const page = (bytes: number) => {
      const shell = "<!doctype html><title>Big</title><script></script>";
      return shell.replace("</script>", `${"x".repeat(bytes - shell.length)}</script>`);
    };
    const cap = 10 * 1024 * 1024;
    const fits = await runCli(["validate", htmlFile(dir, "fits.html", page(cap)), "--json"], {
      stateDir: dir
    });
    expect(fits.status).toBe(0);
    expect(JSON.parse(fits.stdout)).toEqual({ ok: true, warnings: [] });

    const over = await runCli(["validate", htmlFile(dir, "over.html", page(cap + 1)), "--json"], {
      stateDir: dir
    });
    expect(over.status).toBe(1);
    expect(JSON.parse(over.stderr)).toMatchObject({ ok: false, code: "too_large" });
  });
});

describe("patchy status", async () => {
  it("reports local state only, naming which link chose the instance", async () => {
    const dir = tempDir();
    const fresh = JSON.parse((await runCli(["status"], { stateDir: dir })).stdout);
    expect(fresh).toEqual({
      instanceUrl: "http://localhost:3000",
      instanceSource: "default",
      hasToken: false,
      tokenSource: null,
      stateDir: dir,
      cliVersion: CURRENT_RELEASE
    });

    // A worktree with a running dev instance is found from any directory
    // below it, and its seeded token counts as a token from the environment.
    const worktree = path.join(dir, "worktree");
    mkdirSync(path.join(worktree, ".local", "dev"), { recursive: true });
    mkdirSync(path.join(worktree, "deep", "er"), { recursive: true });
    writeFileSync(
      path.join(worktree, ".local", "dev", "env"),
      `PATCHY_API_URL=http://127.0.0.1:45678\nPATCHY_API_TOKEN=${DEV_SEED.token}\n`
    );
    const dev = JSON.parse(
      (
        await runCli(["status", "--json"], {
          stateDir: dir,
          cwd: path.join(worktree, "deep", "er")
        })
      ).stdout
    );
    expect(dev).toMatchObject({
      instanceUrl: "http://127.0.0.1:45678",
      instanceSource: "dev-env",
      hasToken: true,
      tokenSource: null
    });

    // Corrupt credentials are "no token we can vouch for", not an error.
    writeFileSync(path.join(dir, "credentials.json"), "not json");
    const unreadable = await runCli(["status"], { stateDir: dir });
    expect(unreadable.status).toBe(0);
    expect(JSON.parse(unreadable.stdout)).toMatchObject({ hasToken: false, tokenSource: null });
  });
});

describe("help", () => {
  it("marks a required flag, and leaving it out is a one-line error", async () => {
    const [help, missing] = await Promise.all([
      runCli(["look", "publish", "--help"]),
      runCli(["look", "publish", "./x"])
    ]);
    expect(help).toMatchObject({ status: 0, stderr: "" });
    expect(help.stdout).toContain("\n  dir string    The look folder to publish\n");
    expect(help.stdout).toContain(
      "\n  --note string    Why this revision, such as darker green (required)\n"
    );

    // Without --json, usage prints on stdout; the error is stderr's one line.
    expect(missing).toMatchObject({ status: 1, stderr: "Missing required flag: --note\n" });
    expect(missing.stdout).toContain("USAGE\n  patchy look publish [flags] <dir>\n");
  });

  it("under --json, a parse error is one document on stderr, and help still prints", async () => {
    const tier = 'Invalid value for flag --tier: "7". Expected: "1" | "2"';
    const logLevel =
      'Invalid value for flag --log-level: "loud". Expected: "all" | "trace" | "debug" | "info" | "warn" | "warning" | "error" | "fatal" | "none"';
    const failures = [
      [["init", "notes", "--tier", "7", "--json"], tier],
      [["init", "notes", "--tier", "7", "--json=true"], tier],
      [["publish", "--bogus", "--json"], "Unrecognized flag: --bogus in command patchy publish"],
      [["look", "publish", "./x", "--json"], "Missing required flag: --note"],
      [["look", "publish", "--note", "darker", "--json"], "Missing required argument: dir"],
      // A global flag's bad value, too.
      [["whoami", "--log-level", "loud", "--json"], logLevel]
    ] as const;
    const failed = await Promise.all(failures.map(([args]) => runCli(args)));
    failures.forEach(([, error], index) =>
      expect(failed[index]).toMatchObject({
        status: 1,
        stdout: "",
        stderr: `${JSON.stringify({ ok: false, error, kind: "local" })}\n`
      })
    );
    const [text, logLevelText] = await Promise.all([
      runCli(["init", "notes", "--tier", "7", "--no-json"]),
      runCli(["whoami", "--log-level", "loud"])
    ]);
    expect(text).toMatchObject({ status: 1, stderr: `${tier}\n` });
    expect(text.stdout).toContain("USAGE\n  patchy init");
    expect(logLevelText).toMatchObject({ status: 1, stderr: `${logLevel}\n` });
    expect(logLevelText.stdout).toContain("USAGE\n  patchy whoami");

    // Asked for with --help, or shown by a command without a handler.
    const [help, helpJson, group, groupJson] = await Promise.all([
      runCli(["init", "--help"]),
      runCli(["init", "--help", "--json"]),
      runCli(["auth"]),
      runCli(["auth", "--json"])
    ]);
    expect(help.stdout).toContain("USAGE\n  patchy init");
    expect(helpJson).toMatchObject({ status: 0, stdout: help.stdout, stderr: "" });
    expect(group.stdout).toContain("USAGE\n  patchy auth");
    expect(groupJson).toMatchObject({ status: 0, stdout: group.stdout, stderr: "" });
  });
});
