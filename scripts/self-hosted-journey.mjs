// What a company does with a self-hosted instance, end to end, on the image a commit builds: the
// compose file on new volumes, people in real Chromium with one browser context each, the instance's
// own CLI installed the way Home tells a person to, and an MCP client connecting over OAuth. CI's
// `self-hosted` job runs it after scripts/self-hosted-smoke.mjs; it needs Docker with compose, Node,
// pnpm, curl and Playwright's Chromium (`pnpm exec playwright install chromium`).
//
// Steps that make the company's things: setup from the logged link, sign-out and sign-in, an invite
// link, installing and logging in the CLI, a tier 1 page and a tier 2 patch opened by both people, a
// live query update, a file upload, sharing narrowed and widened, agent access on. Then the containers
// restart, and the steps that only read run in new browsers with nothing but the record the others
// left: both people sign in, open both patches and find the file, the admin reads the patch's log with
// `patchy logs`, and an MCP client reads a row. Besides that record they need only the instance and a
// CLI logged in as the admin, so they can run against an instance that already holds a company.
//
// Each step prints one line. A failure names the step, what was expected and what came back, prints
// the server's last log lines, and saves a screenshot of every open page and the whole server log
// under --artifacts.
//
// The CLI can only reach this instance: it runs from a throwaway home and state directory, with every
// PATCHY_, npm and pnpm setting of the caller's environment dropped, from a directory outside any
// checkout, and with --api-url on every call, which outranks a worktree's dev instance, the
// environment and saved config. Before its first login, `patchy status` must name this instance.
//
// MCP clients name themselves with a client metadata document, which Patchy fetches only from a
// public address. The journey presents its own, scripts/self-hosted-journey-client.json, as this
// repository's main branch serves it on GitHub; --client-document presents another.
//
// The compose project is named from a random suffix after --project's prefix, and only it is taken
// down, volumes included. Every docker call has a timeout.
//
// Usage: node scripts/self-hosted-journey.mjs [--image patchy-self-hosted:ci] [--project PREFIX]
//          [--artifacts DIR] [--client-document URL]
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    image: { type: "string", default: "patchy-self-hosted:ci" },
    project: { type: "string", default: "patchy-selfhost-journey" },
    artifacts: { type: "string", default: path.join(root, ".local", "self-hosted-journey") },
    "client-document": {
      type: "string",
      default:
        "https://raw.githubusercontent.com/allisonmahmood/patchy-cloud/main/scripts/self-hosted-journey-client.json"
    }
  }
});
const project = `${values.project}-${randomBytes(4).toString("hex")}`;
if (!/^[a-z0-9][a-z0-9_-]*$/.test(project))
  throw new Error(
    `--project must be lowercase letters, digits, dashes and underscores: ${project}`
  );
const artifacts = path.resolve(values.artifacts);
const say = (line) => console.log(`[journey] ${line}`);

/** Fails the step unless `ok`, saying what it expected and what came back. */
const check = (ok, expected, got) => {
  if (!ok)
    throw new Error(
      `expected ${expected}; got ${typeof got === "string" ? got : JSON.stringify(got)}`
    );
};
/** `promise`, or a failure naming `what` once `ms` pass. */
const within = (ms, what, promise) =>
  Promise.race([
    promise,
    sleep(ms, undefined, { ref: false }).then(() => {
      throw new Error(`expected ${what} within ${ms / 1000} s; nothing came`);
    })
  ]);
/** A fetch that gives up after 15 seconds. */
const get = (url, init = {}) => fetch(url, { signal: AbortSignal.timeout(15_000), ...init });
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createNetServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// --- The instance -------------------------------------------------------------------------------

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
// The caller's PATCHY_ settings stay out, so the compose file uses its own defaults. Telemetry and
// requests are off, so a run against an image built with a receiver key sends Patchy nothing either.
const composeEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("PATCHY_"))
  ),
  POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
  PATCHY_IMAGE: values.image,
  PATCHY_PORT: String(port),
  PATCHY_TELEMETRY: "off",
  PATCHY_FEEDBACK: "off"
};
const docker = (args, timeout = 60_000) =>
  execFileSync("docker", args, {
    cwd: root,
    env: composeEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024
  }).trim();
const compose = (args, timeout) =>
  docker(
    ["compose", "--project-name", project, "--file", "self-hosted/compose.yaml", ...args],
    timeout
  );
/** The server's log, its last `tail` lines or all of it. */
const serverLog = (tail = "all") => {
  try {
    return compose(["logs", "--no-color", "--no-log-prefix", "--tail", String(tail), "patchy"]);
  } catch (error) {
    return `(the server's log couldn't be read: ${error})`;
  }
};
/** A log line to read in a terminal: a wide event as what it was for, its outcome and its code. */
const readable = (line) => {
  if (!line.startsWith("{")) return line;
  try {
    const event = JSON.parse(line);
    const fields = ["method", "route", "status", "handler", "kind", "outcome", "code"]
      .map((name) => event[name])
      .filter((value) => value !== undefined && value !== null);
    return `${event.type === "request" ? "" : `${event.type} `}${fields.join(" ")}`;
  } catch {
    return line;
  }
};
const revision = docker([
  "image",
  "inspect",
  "--format",
  '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
  values.image
]);

/** Waits for `/healthz/deep` to answer ok with the image's revision, failing early if the server exits. */
const healthy = async () => {
  const started = Date.now();
  for (const deadline = started + 180_000; Date.now() < deadline; await sleep(500)) {
    const state = compose(["ps", "--all", "--format", "{{.State}}", "patchy"]);
    if (state === "exited" || state === "dead" || state === "restarting")
      throw new Error(`expected the server to keep running; its container is ${state}`);
    const response = await fetch(`${base}/healthz/deep`, {
      signal: AbortSignal.timeout(2_000)
    }).catch(() => undefined);
    if (response?.status === 200) {
      const body = await response.json();
      check(body.ok === true && body.revision === revision, `ok with revision ${revision}`, body);
      return Date.now() - started;
    }
  }
  throw new Error("expected /healthz/deep to answer 200 within 180 s; it didn't");
};

/** Anything compose labels as this run's project. */
const leftovers = () =>
  ["ps --all", "volume ls", "network ls"]
    .map((list) =>
      docker([
        ...list.split(" "),
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${project}`
      ])
    )
    .join("");

// --- The people's browsers ----------------------------------------------------------------------

const COMPANY = "Acme Tools";
const password = () => randomBytes(12).toString("base64url");
const admin = { label: "admin", name: "Ada Admin", email: "ada@example.com", password: password() };
const teammate = {
  label: "teammate",
  name: "Sam Teammate",
  email: "sam@example.com",
  password: password()
};
let browser;
/** Every page opened, by whose it is, for a failure's screenshots. */
const pages = [];
/** A browser context of a person's own, with its first page. */
const browse = async (person) => {
  const context = await browser.newContext();
  context.setDefaultTimeout(20_000);
  context.setDefaultNavigationTimeout(30_000);
  const page = await context.newPage();
  pages.push({ person, page });
  return page;
};
/** Waits for the page headed `name`; otherwise fails naming the address and heading it shows. */
const titled = async (page, name) => {
  try {
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  } catch {
    const shown = await page
      .getByRole("heading", { level: 1 })
      .allTextContents()
      .catch(() => []);
    const { pathname, search } = new URL(page.url());
    check(false, `the page "${name}"`, `${pathname}${search} showing ${JSON.stringify(shown)}`);
  }
};
/** Signs `person` in at /sign-in, as anyone with an account does. */
const signIn = async (page, person) => {
  await page.goto(`${base}/sign-in`);
  await titled(page, `Sign in to ${COMPANY}`);
  await page.getByLabel("Email").fill(person.email);
  await page.getByLabel("Password").fill(person.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveTitle(new RegExp(` – ${COMPANY}$`));
};
/** Opens a patch at its path on this instance: it answers 200, and returns its content frame. */
const openPatch = async (page, patchPath) => {
  const response = await page.goto(`${base}${patchPath}`);
  check(response?.status() === 200, `${patchPath} to answer 200`, `${response?.status()}`);
  return page.frameLocator("#patch");
};

// --- The instance's own CLI ---------------------------------------------------------------------

const temp = mkdtempSync(path.join(tmpdir(), "patchy-selfhost-journey-"));
const home = path.join(temp, "home");
const stateDir = path.join(temp, "state");
const work = path.join(temp, "work");
for (const dir of [home, stateDir, work]) mkdirSync(dir);
const patchyBin = path.join(home, ".local", "bin", "patchy");
const cliEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(PATCHY_|XDG_|npm_config_|npm_package_|npm_lifecycle_|pnpm_config_)/i.test(name)
    )
  ),
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  // Where the installer looks for, and removes, a patchy an earlier installer left in npm's prefix.
  npm_config_prefix: path.join(temp, "npm-prefix"),
  PATCHY_STATE_DIR: stateDir,
  PATCHY_API_URL: base,
  PATH: [path.join(home, ".local", "bin"), process.env.PATH].join(path.delimiter),
  CI: "1"
};
/** Process groups still running, each with its exit, ended at the end whatever happened. */
const running = new Map();
/**
 * Ends `pid`'s process group: SIGTERM first, so the CLI ends the children it starts in process
 * groups of their own, such as pnpm, then SIGKILL after five seconds.
 */
const stop = async (pid) => {
  const signal = (name) => {
    try {
      process.kill(-pid, name);
    } catch {}
  };
  signal("SIGTERM");
  await Promise.race([running.get(pid), sleep(5_000)]);
  signal("SIGKILL");
};
/** Runs `command` in its own process group; a failure carries its exit and its output's end. */
const run = (command, args, { cwd = work, timeout = 180_000 } = {}) =>
  new Promise((resolve, reject) => {
    const shown = [command, ...args].join(" ");
    const child = spawn(command, args, {
      cwd,
      env: cliEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    running.set(child.pid, new Promise((exited) => child.once("close", exited)));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => void stop(child.pid), timeout);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      running.delete(child.pid);
      const end = (text) => text.trim().split("\n").slice(-15).join("\n");
      if (code === 0) resolve(stdout);
      else
        reject(
          new Error(
            `expected \`${shown}\` to succeed; it ${signal ? `was killed (${signal}) after ${timeout / 1000} s` : `exited ${code}`}\n--- stderr\n${end(stderr)}\n--- stdout\n${end(stdout)}`
          )
        );
    });
  });
/** The one JSON document a `--json` command printed, after any lines before it. */
const document = (stdout) => {
  const start = stdout.search(/^\{/m);
  check(start >= 0, "a JSON document", stdout.slice(-500));
  return JSON.parse(stdout.slice(start));
};
/** The installed CLI, outside any repo, always at this instance. */
const patchy = async (...args) =>
  document(await run(patchyBin, [...args, "--api-url", base, "--json"]));
/** A repo's own pinned CLI through pnpm, as its skills run it, always at this instance. */
const repoPatchy = async (repo, ...args) =>
  document(await run("pnpm", ["patchy", ...args, "--api-url", base, "--json"], { cwd: repo }));

// --- The tier 2 patch's sources -----------------------------------------------------------------

const tier2Config = `import { defineConfig, table, files, t } from "patchy/config";

export default defineConfig({
  name: "team-notes",
  tier: 2,
  tables: { notes: table("Notes people add.", { title: t.text() }) },
  files: { attachments: files("Files people attach to the notes.") },
  uses: {}
});
`;
const tier2Server = `import { query, mutation, action, t } from "../patchy/_generated/server.js";

export const list = query({
  args: {},
  result: t.array(t.row("notes")),
  handler: async (ctx) => (await ctx.tables.notes.list({ order: "asc", limit: 100 })).rows
});

export const create = mutation({
  args: { title: t.text() },
  result: t.row("notes"),
  handler: async (ctx, args) => ctx.tables.notes.insert({ title: args.title })
});

export const attach = action({
  args: { name: t.text(), upload: t.upload() },
  result: t.boolean(),
  handler: async (ctx, args) => {
    await ctx.files.attachments.put(args.name, args.upload);
    return true;
  }
});

/** Every attached file with its text, read back from the store. */
export const attachments = action({
  args: {},
  result: t.array(t.object({ name: t.text(), text: t.text() })),
  handler: async (ctx) => {
    const page = await ctx.files.attachments.list({ limit: 20 });
    const decoder = new TextDecoder();
    return Promise.all(
      page.files.map(async (file) => ({
        name: file.name,
        text: decoder.decode(await ctx.files.attachments.get(file.name))
      }))
    );
  }
});
`;
const tier2Agent = `import { query, t } from "../patchy/_generated/server.js";

export const listNotes = query({
  description: "Every note, oldest first.",
  args: {},
  result: t.array(t.object({ title: t.text() })),
  handler: async (ctx) => {
    const rows = (await ctx.tables.notes.list({ order: "asc", limit: 100 })).rows;
    ctx.log(\`\${ctx.agent?.name ?? "A page"} read \${rows.length} notes\`);
    return rows.map((row) => ({ title: row.title }));
  }
});
`;
const tier2App = `import { useEffect, useQuery, useRef, useState } from "patchy/preact";
import { patchy } from "../patchy/_generated/client.js";

type Attachment = { name: string; text: string };

export function App() {
  const notes = useQuery(patchy.server.notes.list, {});
  const [attachments, setAttachments] = useState<readonly Attachment[] | null>(null);
  const [error, setError] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause));
  const loadAttachments = () => patchy.server.notes.attachments({}).then(setAttachments, fail);
  useEffect(() => void loadAttachments(), []);

  function add() {
    const title = field.current?.value.trim() ?? "";
    if (!title) return;
    void patchy.server.notes.create({ title }).then(() => {
      if (field.current) field.current.value = "";
    }, fail);
  }

  function attach(file: File | undefined) {
    if (!file) return;
    void (async () => {
      const upload = await patchy.files.stage(file, { contentType: file.type || "text/plain" });
      await patchy.server.notes.attach({ name: file.name, upload });
      await loadAttachments();
    })().catch(fail);
  }

  return (
    <main>
      <h1>Team notes</h1>
      <label>Note <input ref={field} name="title" /></label>
      <button type="button" onClick={add}>Add note</button>
      <label>Attach a file <input type="file" onChange={(event) => attach(event.currentTarget.files?.[0])} /></label>
      <p id="error" role="alert">{error || notes.error?.message}</p>
      <ul id="notes" data-status={notes.status}>{notes.data?.map((note) => <li key={note.id}>{note.title}</li>)}</ul>
      <ul id="attachments" data-status={attachments === null ? "loading" : "ready"}>
        {attachments?.map((file) => <li key={file.name}>{file.name}: {file.text}</li>)}
      </ul>
    </main>
  );
}
`;

// --- An MCP client ------------------------------------------------------------------------------

/**
 * Connects an MCP client as the person signed in on `page`, the way an agent product does: it finds
 * Patchy's authorization server from the door's 401, sends the person to consent with its client
 * document's URL as its id and a PKCE challenge, takes the code on a loopback listener its document
 * lists, and exchanges it. Returns a JSON-RPC caller with the token, and the client's name.
 */
const connectAgent = async (page, documentUrl) => {
  // Patchy follows no redirect, so neither does this.
  const served = await get(documentUrl, { redirect: "manual" });
  check(
    served.status === 200,
    `the client document at ${documentUrl} to answer 200 (the default is served from main, so scripts/self-hosted-journey-client.json must be there)`,
    `${served.status} ${served.headers.get("location") ?? ""}`.trim()
  );
  const client = JSON.parse(await served.text());
  check(client.client_id === documentUrl, `its client_id to be ${documentUrl}`, client.client_id);
  const listed = client.redirect_uris
    .map((uri) => new URL(uri))
    .find((uri) => uri.protocol === "http:" && uri.hostname === "127.0.0.1");
  check(
    listed !== undefined,
    "a redirect to http://127.0.0.1 in the client document",
    client.redirect_uris
  );

  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${listener.address().port}${listed.pathname}`;
  const answered = new Promise((resolve) =>
    listener.on("request", (request, response) => {
      const url = new URL(request.url ?? "/", redirectUri);
      if (url.pathname !== listed.pathname) return response.writeHead(404).end();
      response.writeHead(200, { "content-type": "text/plain" }).end("Connected. Close this tab.");
      resolve(url.searchParams);
    })
  );
  try {
    const refused = await get(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" })
    });
    const challenge = refused.headers.get("www-authenticate") ?? "";
    const metadata = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    check(
      refused.status === 401 && metadata !== undefined,
      "401 naming the resource metadata",
      `${refused.status} ${challenge}`
    );
    const resource = await (await get(metadata)).json();
    const server = await (
      await get(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)
    ).json();

    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const authorize = new URL(server.authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: "code",
      client_id: documentUrl,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      scope: resource.scopes_supported.join(" "),
      resource: resource.resource
    }))
      authorize.searchParams.set(name, value);
    await page.goto(authorize.href);
    await titled(page, `Let ${client.client_name} use ${COMPANY}’s patches as you?`);
    await page.getByRole("button", { name: "Allow" }).click();
    const answer = await within(20_000, "the consent's answer on the loopback listener", answered);
    check(answer.get("state") === state && answer.has("code"), "a code with the state sent", [
      ...answer.keys()
    ]);

    const exchanged = await get(server.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: answer.get("code"),
        redirect_uri: redirectUri,
        client_id: documentUrl,
        code_verifier: verifier,
        resource: resource.resource
      })
    });
    const token = await exchanged.json();
    check(exchanged.status === 200 && token.token_type === "Bearer", "a bearer token", token);

    let session;
    let id = 0;
    /** One JSON-RPC message to Patchy MCP; a request's result, read from JSON or an event stream. */
    const call = async (method, params) => {
      const notification = method.startsWith("notifications/");
      const response = await get(resource.resource, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token.access_token}`,
          "mcp-protocol-version": "2025-06-18",
          ...(session === undefined ? {} : { "mcp-session-id": session })
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(notification ? {} : { id: ++id }),
          method,
          params
        })
      });
      session ??= response.headers.get("mcp-session-id") ?? undefined;
      const text = await response.text();
      if (notification)
        return check(response.status === 202, `202 to ${method}`, `${response.status} ${text}`);
      const messages = (response.headers.get("content-type") ?? "").includes("text/event-stream")
        ? text
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => JSON.parse(line.slice(5)))
        : [JSON.parse(text)];
      const reply = messages.find((message) => message.id === id);
      check(
        reply?.result !== undefined,
        `a result to ${method}`,
        `${response.status} ${text.slice(0, 500)}`
      );
      return reply.result;
    };
    await call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "self-hosted-journey", version: "1" }
    });
    await call("notifications/initialized");
    return { call, name: client.client_name };
  } finally {
    listener.close();
  }
};

// --- The steps ----------------------------------------------------------------------------------

let current = "starting";
/** Runs one step and prints what it did; a failure is reported with the step's name. */
const step = async (name, action) => {
  current = name;
  const started = Date.now();
  const line = await action();
  say(`${name}: ${line} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
};

/**
 * The steps that make the company's things, from a new instance. Returns what the steps that only
 * read need: the people, the patches' paths, and what each holds.
 */
const make = async () => {
  let setupUrl;
  await step("start", async () => {
    compose(["up", "--detach", "--quiet-pull"], 300_000);
    const ms = await healthy();
    for (
      const deadline = Date.now() + 30_000;
      setupUrl === undefined && Date.now() < deadline;
      await sleep(500)
    )
      setupUrl = /^Set up Patchy at (\S+)$/m.exec(serverLog())?.[1];
    check(
      setupUrl?.startsWith(`${base}/setup?code=`),
      `a logged setup link at ${base}/setup`,
      setupUrl ?? "no such line"
    );
    return `compose up on new volumes, /healthz/deep ok with revision ${revision.slice(0, 12)} after ${ms} ms, and the setup link logged`;
  });

  const adminPage = await browse(admin);
  let setupLine;
  await step("setup", async () => {
    await adminPage.goto(setupUrl);
    await titled(adminPage, "Set up Patchy");
    await adminPage.getByLabel("Company name").fill(COMPANY);
    await adminPage.getByLabel("Your name").fill(admin.name);
    await adminPage.getByLabel("Email").fill(admin.email);
    await adminPage.getByLabel("Password").fill(admin.password);
    await adminPage.getByRole("button", { name: "Set up" }).click();
    await expect(adminPage).toHaveTitle(`Home – ${COMPANY}`);
    // What Home tells a new admin to give their agent, which the CLI steps follow.
    const finalStep = adminPage.getByRole("dialog", { name: "Final step" });
    setupLine = (await finalStep.getByText(/^Set up Patchy using /).textContent())?.trim();
    await finalStep.getByRole("button", { name: "Later" }).click();
    return `${admin.email} set up ${COMPANY} from the logged link and landed on Home, whose Final step offers "${setupLine}"`;
  });

  await step("sign out and in", async () => {
    await adminPage.getByRole("button", { name: admin.name }).click();
    await adminPage.getByRole("button", { name: "Sign out" }).click();
    await adminPage.getByRole("link", { name: "Sign in" }).click();
    await titled(adminPage, `Sign in to ${COMPANY}`);
    await adminPage.getByLabel("Email").fill(admin.email);
    await adminPage.getByLabel("Password").fill(admin.password);
    await adminPage.getByRole("button", { name: "Sign in" }).click();
    await expect(adminPage).toHaveTitle(new RegExp(` – ${COMPANY}$`));
    return `signed out from the account menu and back in with the password, landing on "${await adminPage.title()}"`;
  });

  const teammatePage = await browse(teammate);
  await step("invite", async () => {
    await adminPage.goto(`${base}/settings/people`);
    await adminPage.getByRole("link", { name: "Create invite link…" }).click();
    await adminPage.getByRole("dialog").getByLabel("Email").fill(teammate.email);
    await adminPage.getByRole("dialog").getByRole("button", { name: "Create invite link" }).click();
    const link = (
      await adminPage.getByRole("dialog").getByLabel("Invite link", { exact: true }).textContent()
    )?.trim();
    check(
      link?.startsWith(`${base}/invite?token=`),
      `an invite link at ${base}/invite`,
      link ?? "none"
    );
    await teammatePage.goto(link);
    await titled(teammatePage, `Join ${COMPANY}`);
    await teammatePage.getByLabel("Your name").fill(teammate.name);
    await teammatePage.getByLabel("Password").fill(teammate.password);
    await teammatePage.getByRole("button", { name: `Join ${COMPANY}` }).click();
    await expect(teammatePage).toHaveTitle(`Home – ${COMPANY}`);
    return `${admin.name} made an invite link for ${teammate.email}, who joined from it in a browser of their own and landed on Home`;
  });

  let handoff;
  let release;
  await step("install", async () => {
    const llmsUrl = /^Set up Patchy using (\S+)$/.exec(setupLine ?? "")?.[1];
    check(
      llmsUrl?.startsWith(`${base}/llms.txt`),
      `Home's setup line to name ${base}/llms.txt`,
      setupLine ?? "none"
    );
    const llms = await (await get(llmsUrl)).text();
    const line = /^macOS and Linux:\n+```sh\n(.+)\n```/m.exec(llms)?.[1];
    check(
      line !== undefined,
      "an install line for macOS and Linux in llms.txt",
      llms.slice(0, 800)
    );
    // It runs in a shell, so it may name no address but this instance's.
    const addresses = [...line.matchAll(/'(https?:[^']*)'/g)].map((match) => match[1]);
    check(
      addresses.length > 0 &&
        addresses.every((address) => address === base || address.startsWith(`${base}/`)),
      `the install line to name only ${base}`,
      line
    );
    const stdout = await run("sh", ["-c", line]);
    release = (await (await get(`${base}/api/release`)).json()).release;
    check(
      stdout.includes(`Installed patchy ${release} from ${base}.`),
      `the installer to install ${release} from ${base}`,
      stdout.slice(-800)
    );
    handoff = document(stdout);
    check(handoff.status === "awaiting_confirmation", "a login waiting for confirmation", handoff);
    const status = document(await run(patchyBin, ["status", "--api-url", base]));
    check(
      status.instanceUrl === base &&
        status.instanceSource === "flag" &&
        status.stateDir === stateDir,
      `patchy status to name ${base} from --api-url and the throwaway state directory`,
      status
    );
    return `ran the line from ${new URL(llmsUrl).pathname}: patchy ${release} installed in a throwaway home, pinned to ${base}, login handed over code ${handoff.userCode}`;
  });

  await step("log in", async () => {
    await adminPage.goto(handoff.verificationUrl);
    await titled(adminPage, "Is this the code in your terminal?");
    await expect(adminPage.getByText(handoff.userCode, { exact: true })).toBeVisible();
    await adminPage.getByLabel("Name this computer").fill("Self-hosted journey");
    await adminPage.getByRole("button", { name: "Confirm" }).click();
    await titled(adminPage, "Go back to your terminal");
    const done = await patchy("login", "--complete", handoff.userCode);
    check(
      done.status === "logged_in" && done.instanceUrl === base && done.user.email === admin.email,
      `logged in at ${base} as ${admin.email}`,
      done
    );
    return `${admin.name} confirmed code ${handoff.userCode} in the browser; patchy login finished as ${done.user.email} at ${done.company.handle}`;
  });

  const tier1 = { heading: "Launch plan" };
  await step("tier 1", async () => {
    writeFileSync(
      path.join(work, "plan.html"),
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${tier1.heading}</title></head><body><h1>${tier1.heading}</h1><p>Ship on Friday.</p></body></html>\n`
    );
    const published = await patchy("publish", "./plan.html");
    check(
      published.tier === 1 && published.address?.startsWith(`${base}/`),
      `a tier 1 page at ${base}`,
      published
    );
    tier1.path = new URL(published.address).pathname;
    for (const page of [adminPage, teammatePage])
      await expect(
        (await openPatch(page, tier1.path)).getByRole("heading", { name: tier1.heading })
      ).toBeVisible();
    return `published plan.html at ${tier1.path}; both people opened it and read "${tier1.heading}"`;
  });

  const repo = path.join(work, "team-notes");
  const tier2 = {
    notes: [],
    attachment: { name: "launch-checklist.txt", text: "Book the room. Order the cake." }
  };
  await step("tier 2", async () => {
    const init = await patchy("init", repo, "--tier", "2", "--purpose", "Notes the team adds");
    check(init.tier === 2 && init.release === release, `a tier 2 repo on ${release}`, init);
    writeFileSync(path.join(repo, "patchy.config.ts"), tier2Config);
    writeFileSync(path.join(repo, "server", "notes.ts"), tier2Server);
    mkdirSync(path.join(repo, "agent"));
    writeFileSync(path.join(repo, "agent", "notes.ts"), tier2Agent);
    writeFileSync(path.join(repo, "src", "App.tsx"), tier2App);
    await repoPatchy(repo, "refresh");
    const published = await repoPatchy(repo, "publish");
    const handlers = published.handlers?.map((handler) => handler.name) ?? [];
    check(
      published.tier === 2 &&
        handlers.includes("agent.listNotes") &&
        handlers.includes("notes.create"),
      "a tier 2 patch with notes.create and agent.listNotes",
      published
    );
    tier2.path = new URL(published.address).pathname;
    tier2.patchId = published.patchId;
    for (const page of [adminPage, teammatePage])
      await expect((await openPatch(page, tier2.path)).locator("#notes")).toHaveAttribute(
        "data-status",
        "ready"
      );
    return `init --tier 2, refresh and publish from the repo at ${tier2.path} (${handlers.length} handlers); both people opened it and its live query is ready`;
  });

  await step("live query", async () => {
    const note = "Sam's note, from the other browser";
    let navigations = 0;
    const counted = (frame) => frame === adminPage.mainFrame() && (navigations += 1);
    adminPage.on("framenavigated", counted);
    const started = Date.now();
    const teammateFrame = teammatePage.frameLocator("#patch");
    await teammateFrame.getByLabel("Note").fill(note);
    await teammateFrame.getByRole("button", { name: "Add note" }).click();
    await expect(adminPage.frameLocator("#patch").locator("#notes li")).toHaveText([note], {
      timeout: 15_000
    });
    const ms = Date.now() - started;
    adminPage.off("framenavigated", counted);
    check(
      navigations === 0,
      "the admin's page to stay as it was, without a reload",
      `${navigations} navigations`
    );
    tier2.notes.push(note);
    return `${teammate.name} added "${note}"; ${admin.name}'s open page showed it ${ms} ms after the click, without a reload`;
  });

  await step("upload", async () => {
    const frame = adminPage.frameLocator("#patch");
    await frame.getByLabel("Attach a file").setInputFiles({
      name: tier2.attachment.name,
      mimeType: "text/plain",
      buffer: Buffer.from(tier2.attachment.text)
    });
    await expect(frame.locator("#attachments li")).toHaveText([
      `${tier2.attachment.name}: ${tier2.attachment.text}`
    ]);
    return `${admin.name} attached ${tier2.attachment.name} through the page, and the patch read its text back from the store`;
  });

  await step("sharing", async () => {
    await adminPage.goto(`${base}/settings/company/teams`);
    await adminPage.getByRole("link", { name: "New team" }).click();
    await adminPage.getByRole("dialog").getByLabel("Name").fill("Leads");
    await adminPage.getByRole("dialog").getByRole("button", { name: "Create team" }).click();
    // An owner shares only with a team they are on.
    await adminPage.getByRole("checkbox", { name: `${admin.name} (you)` }).check();
    await adminPage.getByRole("button", { name: "Review…" }).click();
    await adminPage.getByRole("dialog").getByRole("button", { name: "Save changes" }).click();
    await expect(adminPage.getByRole("group", { name: "In Leads · 1" })).toBeVisible();
    const narrowed = await repoPatchy(repo, "share", "teams", "--team", "Leads");
    check(
      narrowed.audience?.kind === "teams" && narrowed.audience.teams?.[0]?.name === "Leads",
      "the patch shared with the Leads team only",
      narrowed
    );
    const refused = await teammatePage.goto(`${base}${tier2.path}`);
    const heading = (
      await teammatePage.getByRole("heading", { level: 1 }).first().textContent()
    )?.trim();
    check(
      refused !== null &&
        refused.status() !== 200 &&
        (await teammatePage.locator("#patch").count()) === 0,
      `${teammate.name}, on no team, refused the patch`,
      `${refused?.status()} "${heading}"`
    );
    const widened = await repoPatchy(repo, "share", "company");
    check(widened.audience?.kind === "company", "the patch shared with the company again", widened);
    await expect((await openPatch(teammatePage, tier2.path)).locator("#notes")).toHaveAttribute(
      "data-status",
      "ready"
    );
    return `shared with a Leads team of ${admin.name} alone, ${teammate.name} got ${refused.status()} "${heading}"; shared with the company again, they opened it`;
  });

  await step("agent access", async () => {
    await adminPage.goto(`${base}/settings/agent-access`);
    await adminPage.getByRole("switch", { name: "Agents use patches" }).click();
    await expect(adminPage.getByRole("switch", { name: "Agents use patches" })).toBeChecked();
    return `${admin.name} turned on Agent access`;
  });

  for (const { page } of pages.splice(0)) await page.context().close();
  return { company: COMPANY, admin, teammate, tier1, tier2 };
};

/** A log entry as `patchy logs` prints its head: handler, person and agent. */
const entryLine = (entry) =>
  `${entry.handler} · ${entry.viewer?.name}${entry.agent ? ` via ${entry.agent.name}` : ""}`;

/**
 * The steps that only read, against this instance holding `company` as `make` left it: new browsers
 * sign in, open both patches and find the file, the admin reads the tier 2 patch's log with the
 * installed CLI, logged in as them, and an MCP client presenting the document at `documentUrl`
 * reads a row as the teammate. The MCP step comes last, as the only one that needs more than the
 * instance.
 */
const reads = async (company, { documentUrl }) => {
  const { admin, teammate, tier1, tier2 } = company;
  const adminPage = await browse(admin);
  const teammatePage = await browse(teammate);
  await step("sign in", async () => {
    await signIn(adminPage, admin);
    await signIn(teammatePage, teammate);
    return `${admin.email} and ${teammate.email} signed in with their passwords in new browsers`;
  });

  await step("open", async () => {
    await expect(
      (await openPatch(adminPage, tier1.path)).getByRole("heading", { name: tier1.heading })
    ).toBeVisible();
    const frame = await openPatch(teammatePage, tier2.path);
    await expect(frame.locator("#notes li")).toHaveText(tier2.notes);
    const { name, text } = tier2.attachment;
    await expect(frame.locator("#attachments li")).toHaveText([`${name}: ${text}`]);
    return `${admin.name} read the tier 1 page; ${teammate.name} found the tier 2 patch's ${tier2.notes.length} note and ${name}, its text as uploaded`;
  });

  await step("logs", async () => {
    const entries = (await patchy("logs", "--patch", tier2.patchId)).entries ?? [];
    const added = entries.find(
      (entry) => entry.handler === "notes.create" && entry.viewer?.name === teammate.name
    );
    const attached = entries.find(
      (entry) => entry.handler === "notes.attach" && entry.viewer?.name === admin.name
    );
    check(
      added !== undefined && attached !== undefined,
      `entries for ${teammate.name}'s notes.create and ${admin.name}'s notes.attach`,
      entries.map(entryLine)
    );
    return `patchy logs as ${admin.name} read ${entries.length} entries, among them "${entryLine(added)}" and "${entryLine(attached)}"`;
  });

  await step("mcp", async () => {
    const agent = await connectAgent(teammatePage, documentUrl);
    const answer = await agent.call("tools/call", {
      name: "read_patch",
      arguments: { patch: `${base}${tier2.path}`, tool: "listNotes", args: {} }
    });
    const rows = answer.structuredContent?.result;
    check(
      answer.isError !== true &&
        JSON.stringify(rows) === JSON.stringify(tier2.notes.map((title) => ({ title }))),
      `listNotes to return ${JSON.stringify(tier2.notes)}`,
      answer
    );
    // The read ran in the patch as the teammate, through their agent.
    const [latest] = (await patchy("logs", "--patch", tier2.patchId, "--limit", "1")).entries ?? [];
    check(
      latest?.handler === "agent.listNotes" &&
        latest.viewer?.name === teammate.name &&
        latest.agent?.name === agent.name,
      `the log's newest entry to be agent.listNotes · ${teammate.name} via ${agent.name}`,
      latest === undefined ? "no entry" : entryLine(latest)
    );
    return `"${agent.name}" connected over OAuth as ${teammate.name}; read_patch listNotes returned ${JSON.stringify(rows)}, logged as "${entryLine(latest)}"`;
  });
};

// --- Running it ---------------------------------------------------------------------------------

let failure;
let started = false;
/** Ends the CLI's process groups still running and takes down this run's compose project. */
const takeDown = async () => {
  await Promise.all([...running.keys()].map(stop));
  if (!started) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    compose(["down", "--volumes", "--remove-orphans"], 120_000);
    if (leftovers() === "") return;
    await sleep(2_000);
  }
  throw new Error(`${project} still has containers, volumes or networks.`);
};
// Interrupted, it still takes down what it made, and reports no step's failure the interrupt caused.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    interrupted = true;
    console.error(`[journey] ${signal} at "${current}": taking down ${project}`);
    void Promise.allSettled([browser?.close()])
      .then(takeDown)
      .catch((error) => console.error(`[journey] taking down ${project} failed: ${error}`))
      .finally(() => {
        rmSync(temp, { recursive: true, force: true });
        process.exit(130);
      });
  });
const began = Date.now();
try {
  if (leftovers() !== "")
    throw new Error(`Compose project ${project} already exists; this run makes its own.`);
  started = true;
  // Playwright's own handlers would exit on a signal before the project is taken down.
  browser = await chromium.launch({
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false
  });
  const company = await make();
  await step("restart", async () => {
    compose(["restart"], 180_000);
    const ms = await healthy();
    return `both containers restarted; /healthz/deep answered ${ms} ms later`;
  });
  await reads(company, { documentUrl: values["client-document"] });
  say(`passed in ${((Date.now() - began) / 1000).toFixed(0)} s`);
} catch (error) {
  failure = error;
  // The signal's handler takes down the project and exits.
  if (interrupted) await new Promise(() => {});
  // Playwright's call log is long; its first line names what it was waiting for.
  const [message, callLog = ""] = String(error?.message ?? error).split("\nCall log:");
  const waiting = callLog.trim().split("\n")[0]?.replace(/^-\s*/, "");
  console.error(
    `[journey] FAILED at "${current}": ${message.trim()}${waiting ? `\n  (${waiting})` : ""}`
  );
  mkdirSync(artifacts, { recursive: true });
  const slug = current.replaceAll(/[^a-z0-9]+/gi, "-");
  for (const [index, { person, page }] of pages.entries())
    if (!page.isClosed())
      await page
        .screenshot({
          path: path.join(artifacts, `${slug}-${index}-${person.label}.png`),
          fullPage: true,
          timeout: 10_000
        })
        .catch(() => {});
  if (started) {
    writeFileSync(path.join(artifacts, "server.log"), serverLog());
    console.error(
      `[journey] the server's last lines:\n${serverLog(40).split("\n").map(readable).join("\n")}`
    );
  }
  console.error(`[journey] screenshots and the server's log are in ${artifacts}`);
} finally {
  await browser?.close().catch(() => {});
  try {
    await takeDown();
  } catch (error) {
    console.error(`[journey] taking down ${project} failed: ${error}`);
    failure ??= error;
  }
  rmSync(temp, { recursive: true, force: true });
}
if (failure !== undefined) process.exit(1);
