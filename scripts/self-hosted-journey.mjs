// What a company does with a self-hosted instance, end to end, on the image a commit builds: the
// compose file on new volumes, people in real Chromium with one browser context each, the instance's
// own CLI installed the way Home tells a person to, and an MCP client connecting over OAuth. CI's
// `self-hosted` job runs it after scripts/self-hosted-smoke.mjs; it needs Docker with compose, Node,
// pnpm, curl and Playwright's Chromium (`pnpm exec playwright install chromium`).
//
// Steps that make the company's things: setup from the logged link, sign-out and sign-in, an invite
// link, installing and logging in the CLI, a tier 1 page and a tier 2 patch opened by both people, a
// live query update, a file upload, sharing narrowed and widened, agent access on. Then the containers
// restart, and the steps that only read run in new browsers: both people sign in, open both patches
// and find the file, the admin reads the patch's log with `patchy logs`, and an MCP client reads a
// row. They take the company's name, people, patches and what each holds from the record the making
// steps return.
//
// The two halves can run apart, as updating's check does (scripts/self-hosted-upgrade.mjs):
// `--keep DIR` makes the company's things and stops there, leaving the instance running and keeping
// in DIR what the steps that read need, `journey.json` with the record, the compose project and its
// env file, and the CLI's throwaway home and state; `--resume DIR` starts at those steps on that
// instance, whatever image it runs by then, which must be `--image`. Resuming reinstalls the CLI with
// the instance's own installer first, as a person does after an update, then takes it all down.
//
// Each step prints one line. A failure names the step, what was expected and what came back, prints
// the server's last log lines, and saves a screenshot of every open page and the whole server log
// under --artifacts. CI's logs and that artifact are public, so the run's credentials are masked in
// everything printed or saved (setup and login codes, invite and setup line secrets, OAuth codes and
// tokens, passwords), and a page that shows one is not screenshotted.
//
// Every child gets a small environment of its own, never the caller's. The CLI, pnpm and the install
// line get PATH, a throwaway home with its XDG directories and temporary directory inside the
// directory this run removes, a throwaway state directory and npm prefix, and CI=1: no PATCHY_, npm,
// pnpm, Node, proxy or curl setting of the caller's reaches them, and curl finds no config. Docker
// gets PATH, HOME and Docker's own connection settings, and compose an empty env file in place of
// any .env; Chromium gets a throwaway home, and Playwright, which runs in this process, none of the
// caller's debug or remote browser settings.
//
// The CLI can only reach this instance: it runs from a directory outside any checkout, with --api-url
// on every call, which outranks a worktree's dev instance and saved config. Home's setup line must
// name this instance's llms.txt, and the install line llms.txt gives runs in a shell only once it is
// exactly the line this instance is meant to give. Then `patchy status`, given no address, must find
// this instance in the throwaway state the login saved.
//
// MCP clients name themselves with a client metadata document, which Patchy fetches only from a
// public address. The journey presents its own, scripts/self-hosted-journey-client.json, as this
// repository's main branch serves it on GitHub; --client-document presents another.
//
// The compose project is named from a random suffix after --project's prefix, and only it is taken
// down, volumes included (scripts/self-hosted-compose.mjs). Every docker call has a timeout.
//
// Usage: node scripts/self-hosted-journey.mjs [--image patchy-self-hosted:ci] [--project PREFIX]
//          [--artifacts DIR] [--client-document URL] [--keep DIR | --resume DIR]
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { leftovers, takeDown } from "./self-hosted-compose.mjs";

// Playwright runs in this process and reads its environment as it loads, outside the masking:
// DEBUG=pw:protocol logs the browser's raw traffic, sign-in input and OAuth addresses included,
// DEBUG_FILE writes that to a file, PWDEBUG overrides headless, and SELENIUM_REMOTE_URL sends the
// launch to a remote browser. None of the caller's settings of these reach it.
for (const name of ["DEBUG", "DEBUG_FILE", "PWDEBUG", "SELENIUM_REMOTE_URL"])
  delete process.env[name];
const { chromium, expect } = await import("@playwright/test");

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
    },
    keep: { type: "string" },
    resume: { type: "string" }
  }
});
if (values.keep !== undefined && values.resume !== undefined)
  throw new Error("--keep and --resume are two halves of a journey: give one.");
/** What `--keep` left for `--resume`: written once the making steps pass. */
const KEPT_VERSION = 1;
const kept =
  values.resume === undefined
    ? undefined
    : JSON.parse(readFileSync(path.join(path.resolve(values.resume), "journey.json"), "utf8"));
if (kept !== undefined && kept.journey !== KEPT_VERSION)
  throw new Error(
    `${values.resume} was kept by a journey this one can't resume (${kept.journey}).`
  );
const project = kept?.project ?? `${values.project}-${randomBytes(4).toString("hex")}`;
if (!/^[a-z0-9][a-z0-9_-]*$/.test(project))
  throw new Error(
    `--project must be lowercase letters, digits, dashes and underscores: ${project}`
  );
const artifacts = path.resolve(values.artifacts);

// --- What is printed and saved ------------------------------------------------------------------

/** Every credential this run has learned, to mask wherever it shows. */
const secrets = new Set();
/** Learns `value` as a credential, and returns it. */
const secret = (value) => {
  if (typeof value === "string" && value.length >= 4) secrets.add(value);
  return value;
};
/**
 * `text` with every credential masked: those this run learned, and any carried where one goes in a
 * query, a JSON field, a login or setup flag, or a bearer header, learned or not.
 */
const redact = (text) => {
  let masked = String(text);
  for (const value of [...secrets].sort((a, b) => b.length - a.length))
    masked = masked.replaceAll(value, "[redacted]");
  return masked
    .replaceAll(/([?&](?:code|token|s|state|code_verifier)=)[^&\s"'`<>)]+/g, "$1[redacted]")
    .replaceAll(
      /("(?:userCode|access_token|refresh_token|id_token|code_verifier)"\s*:\s*")[^"]*/g,
      "$1[redacted]"
    )
    .replaceAll(/(--(?:complete|setup)[ =]'?)[^\s']+/g, "$1[redacted]")
    .replaceAll(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]");
};
const say = (line) => console.log(redact(`[journey] ${line}`));
const shout = (line) => console.error(redact(`[journey] ${line}`));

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

// --- What this run owns -------------------------------------------------------------------------

// Everything a child writes, its temporary directories included, is under `temp`, removed at the end
// unless `--keep` names it; `--resume` takes up the one it names.
const temp =
  values.keep !== undefined
    ? path.resolve(values.keep)
    : values.resume !== undefined
      ? path.resolve(values.resume)
      : mkdtempSync(path.join(tmpdir(), "patchy-selfhost-journey-"));
// A kept folder holds the run's passwords, the Postgres one among them: only its owner reads it, as
// mkdtemp's are.
if (values.keep !== undefined) {
  if (existsSync(temp))
    throw new Error(`--keep ${values.keep} must name a folder that doesn't exist.`);
  mkdirSync(temp, { recursive: true, mode: 0o700 });
}
const home = path.join(temp, "home");
const stateDir = path.join(temp, "state");
const work = path.join(temp, "work");
const childTemp = path.join(temp, "tmp");
const browserHome = path.join(temp, "browser");
if (kept === undefined)
  for (const dir of [home, stateDir, work, childTemp, browserHome]) mkdirSync(dir);
/** The caller's settings of these names, where it has them; nothing else of its environment passes. */
const passed = (...names) =>
  Object.fromEntries(
    names.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))
  );

// --- The instance -------------------------------------------------------------------------------

const port = kept?.port ?? (await freePort());
const base = `http://127.0.0.1:${port}`;
// Compose reads this in place of a .env beside the compose file, which may hold a person's settings:
// the compose file's settings for this run, kept with it, so update.sh can run on its project too.
// Keep test installs and feedback out of the published image's usage counts.
const composeFile = path.join(temp, "compose.yaml");
copyFileSync(path.join(root, "self-hosted/compose.yaml"), composeFile);
writeFileSync(
  path.join(temp, ".env.instance"),
  "PATCHY_UPDATE_CHECK=off\nPATCHY_TELEMETRY=off\nPATCHY_FEEDBACK=off\n",
  { mode: 0o600 }
);
const composeEnvFile = path.join(temp, "compose.env");
if (kept === undefined)
  writeFileSync(
    composeEnvFile,
    [
      `POSTGRES_PASSWORD=${randomBytes(24).toString("hex")}`,
      `PATCHY_DB_PASSWORD=${randomBytes(24).toString("hex")}`,
      `PATCHY_PORT=${port}`,
      ""
    ].join("\n"),
    { mode: 0o600 }
  );
secret(/^PATCHY_DB_PASSWORD=(.+)$/m.exec(readFileSync(composeEnvFile, "utf8"))?.[1]);
secret(/^POSTGRES_PASSWORD=(.+)$/m.exec(readFileSync(composeEnvFile, "utf8"))?.[1]);
// Docker's own connection settings, and the image this run starts.
const composeEnv = {
  ...passed(
    "PATH",
    "HOME",
    "XDG_RUNTIME_DIR",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY"
  ),
  PATCHY_IMAGE: values.image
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
    [
      "compose",
      "--project-name",
      project,
      "--env-file",
      composeEnvFile,
      "--file",
      composeFile,
      ...args
    ],
    timeout
  );
/** The server's log, its last `tail` lines or all of it, as it is: mask it before showing it. */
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
/** The build revision the image carries, which /healthz/deep must answer with; read first thing. */
let revision;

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

// --- The people's browsers ----------------------------------------------------------------------

const COMPANY = "Acme Tools";
const password = () => secret(randomBytes(12).toString("base64url"));
const admin = kept?.record.admin ?? {
  label: "admin",
  name: "Ada Admin",
  email: "ada@example.com",
  password: password()
};
const teammate = kept?.record.teammate ?? {
  label: "teammate",
  name: "Sam Teammate",
  email: "sam@example.com",
  password: password()
};
for (const person of [admin, teammate]) secret(person.password);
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
/** Signs `person` in at /sign-in, as anyone with an account at `company` does. */
const signIn = async (page, person, company) => {
  await page.goto(`${base}/sign-in`);
  await titled(page, `Sign in to ${company}`);
  await page.getByLabel("Email").fill(person.email);
  await page.getByLabel("Password").fill(person.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveTitle(new RegExp(` – ${company}$`));
};
/** Opens a patch at its path on this instance: it answers 200, and returns its content frame. */
const openPatch = async (page, patchPath) => {
  const response = await page.goto(`${base}${patchPath}`);
  check(response?.status() === 200, `${patchPath} to answer 200`, `${response?.status()}`);
  return page.frameLocator("#patch");
};
/**
 * Opens the tier 2 patch at `patchPath` as `who` and waits for its list to read `notes`; otherwise
 * fails saying who couldn't, and `when`.
 */
const readNotes = async (page, patchPath, notes, who, when) => {
  try {
    const frame = await openPatch(page, patchPath);
    await expect(frame.locator("#notes li")).toHaveText(notes);
  } catch (error) {
    throw new Error(
      `expected ${who} to open ${patchPath} and read ${JSON.stringify(notes)} ${when}; ${String(error.message).split("\nCall log:")[0]}`
    );
  }
};

/** The events of a runtime stream's text: each complete `data:` frame, parsed. */
const streamFrames = (text) =>
  text
    .split(/\r?\n\r?\n/)
    .slice(0, -1)
    .flatMap((event) => {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      try {
        return data ? [JSON.parse(data)] : [];
      } catch {
        return [];
      }
    });
/**
 * What `page`'s shell asks of the runtime for its documents, from Chromium's own network record:
 * each `/api/runtime/stream` request by id, the patch, version and document it is for and whether
 * it is still open, the frames that arrive on one after `listen` asks for its bytes, and the live
 * queries each document subscribed to. Attach it before the page opens a patch.
 */
const watchStreams = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  const streams = new Map();
  const subscriptions = [];
  cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/api/runtime/stream" && !streams.has(requestId))
      streams.set(requestId, {
        patchId: searchParams.get("patchId"),
        versionId: searchParams.get("versionId"),
        documentId: searchParams.get("documentId"),
        open: true,
        decoder: new TextDecoder(),
        text: ""
      });
    if (pathname === "/api/runtime/subscriptions") {
      let body;
      try {
        body = JSON.parse(request.postData ?? "");
      } catch {
        return;
      }
      const added = { subscribe: [body.subscription], replace: body.subscriptions }[body.type];
      for (const subscription of added ?? [])
        subscriptions.push({ documentId: body.documentId, ...subscription });
    }
  });
  cdp.on("Network.dataReceived", ({ requestId, data }) => {
    const stream = streams.get(requestId);
    if (stream !== undefined && data)
      stream.text += stream.decoder.decode(Buffer.from(data, "base64"), { stream: true });
  });
  for (const event of ["Network.loadingFinished", "Network.loadingFailed"])
    cdp.on(event, ({ requestId }) => {
      const stream = streams.get(requestId);
      if (stream !== undefined) stream.open = false;
    });
  // The subscription requests' bodies come with their records, up to this size.
  await cdp.send("Network.enable", { maxPostDataSize: 65_536 });
  return {
    /** The ids of the streams still open for this patch, version and document. */
    open: ({ patchId, versionId, documentId }) =>
      [...streams]
        .filter(
          ([, stream]) =>
            stream.open &&
            stream.patchId === patchId &&
            stream.versionId === versionId &&
            stream.documentId === documentId
        )
        .map(([id]) => id),
    isOpen: (id) => streams.get(id)?.open === true,
    /** From now on, keeps what arrives on stream `id`. */
    listen: async (id) => {
      await cdp.send("Network.streamResourceContent", { requestId: id });
    },
    /** The frames that arrived on stream `id` since `listen`, in order. */
    frames: (id) => streamFrames(streams.get(id)?.text ?? ""),
    /** The ids of document `documentId`'s live queries of the tier 2 handler `handler`. */
    queries: (documentId, handler) =>
      subscriptions
        .filter(
          (subscription) =>
            subscription.documentId === documentId &&
            subscription.op === "server.call" &&
            subscription.args?.handler === handler
        )
        .map((subscription) => subscription.id)
  };
};

// --- The instance's own CLI ---------------------------------------------------------------------

const patchyBin = path.join(home, ".local", "bin", "patchy");
const cliEnv = {
  // What finds node, pnpm, curl and sh, after where the installer puts patchy.
  PATH: [path.join(home, ".local", "bin"), process.env.PATH].join(path.delimiter),
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  // The install line's mktemp, the installer's and pnpm's temporary directories.
  TMPDIR: childTemp,
  // Where the installer looks for, and removes, a patchy an earlier installer left in npm's prefix.
  npm_config_prefix: path.join(temp, "npm-prefix"),
  PATCHY_STATE_DIR: stateDir,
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

/** A word in POSIX single quotes, as an instance quotes an address in the lines it gives. */
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
/**
 * The line an instance at `instance` gives macOS and Linux in its llms.txt: its installer fetched
 * with curl into a new temporary directory and run with node, then a login at `instance`, with
 * `--setup` when Home's setup line carried a value.
 */
const installLine = (instance, setup) =>
  `${installerLine(instance)} && patchy login --api-url ${quoted(instance)}${setup === undefined ? "" : ` --setup ${quoted(setup)}`} --json`;
/** The installer alone, as `installLine` runs it before logging in. */
const installerLine = (instance) =>
  `work=$(mktemp -d) && curl -fsS ${quoted(`${instance}/install.mjs`)} -o "$work/install.mjs" && node "$work/install.mjs"`;
/**
 * Why `line` may not run, or undefined when it is exactly `installLine(instance, setup)`. It runs
 * in a shell, so any other line is refused before anything runs, however close it comes. The
 * refusal names where the lines part but quotes no piece of the line from there: a piece cut from
 * inside the setup value would no longer match the masking, which covers only the whole value.
 */
const installLineRefusal = (line, instance, setup) => {
  const expected = installLine(instance, setup);
  if (line === expected) return undefined;
  let at = 0;
  while (line[at] === expected[at]) at += 1;
  return `expected llms.txt's line for macOS and Linux to be exactly \`${expected}\`, so nothing of it ran; got \`${line}\`, which differs from character ${at + 1}`;
};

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
 * Patchy's authorization server from the door's 401, sends the person to consent at `company` with
 * its client document's URL as its id and a PKCE challenge, takes the code on a loopback listener
 * its document lists, and exchanges it. Returns a JSON-RPC caller with the token, and the client's
 * name.
 */
const connectAgent = async (page, documentUrl, company) => {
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

  const verifier = secret(randomBytes(32).toString("base64url"));
  const state = secret(randomBytes(16).toString("base64url"));
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const redirectUri = `http://127.0.0.1:${listener.address().port}${listed.pathname}`;
  // Only the answer to this run's request ends the wait: one with another state, none, or a target
  // that isn't an address at all, such as `//`, is refused and waited past.
  const answered = new Promise((resolve) =>
    listener.on("request", (request, response) => {
      const target = request.url ?? "";
      const url = URL.canParse(target, redirectUri) ? new URL(target, redirectUri) : undefined;
      if (url !== undefined && url.pathname !== listed.pathname)
        return response.writeHead(404).end();
      if (url?.searchParams.get("state") !== state)
        return response
          .writeHead(400, { "content-type": "text/plain" })
          .end("This is not the answer to the sign-in this client started.");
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
    await titled(page, `Let ${client.client_name} use ${company}’s patches as you?`);
    await page.getByRole("button", { name: "Allow" }).click();
    const answer = await within(20_000, "the consent's answer on the loopback listener", answered);
    const code = secret(answer.get("code") ?? undefined);
    check(
      code !== undefined,
      "a code in the consent's answer",
      `${answer.get("error") ?? "no error"} ${answer.get("error_description") ?? ""}`.trim()
    );

    const exchanged = await get(server.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: documentUrl,
        code_verifier: verifier,
        resource: resource.resource
      })
    });
    const body = await exchanged.text();
    let token;
    try {
      token = JSON.parse(body);
    } catch {}
    secret(token?.access_token);
    secret(token?.refresh_token);
    // A refusal says why in `error`; anything else is shown by its fields' names, never its values.
    check(
      exchanged.status === 200 &&
        token?.token_type === "Bearer" &&
        typeof token.access_token === "string",
      "a bearer token",
      token === null || typeof token !== "object"
        ? `${exchanged.status} with a body that isn't a JSON object (${body.length} bytes)`
        : `${exchanged.status} with ${JSON.stringify({ error: token.error, error_description: token.error_description, token_type: token.token_type, fields: Object.keys(token) })}`
    );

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
 * read need: the company's name, the people, and the patches' paths and what each holds.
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
    secret(new URL(setupUrl).searchParams.get("code"));
    return `compose up on new volumes, /healthz/deep ok with revision ${revision.slice(0, 12)} after ${ms} ms, and the setup link logged`;
  });

  const adminPage = await browse(admin);
  // Before the admin opens any patch, so the live query step sees the stream from its start.
  const adminStreams = await watchStreams(adminPage);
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
    secret(/[?&]s=([^&\s]+)/.exec(setupLine ?? "")?.[1]);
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
    secret(new URL(link).searchParams.get("token"));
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
    // Home's line names this instance's llms.txt, with the setup line's value or none.
    const homeLine = /^Set up Patchy using (\S+)$/.exec(setupLine ?? "")?.[1];
    const named = URL.canParse(homeLine ?? "") ? new URL(homeLine) : undefined;
    const setup = named?.searchParams.get("s") ?? undefined;
    check(
      named?.origin === base &&
        named.pathname === "/llms.txt" &&
        [...named.searchParams.keys()].every((name) => name === "s") &&
        (setup === undefined || /^[A-Za-z0-9_-]+$/.test(setup)) &&
        named.hash === "",
      `Home's setup line to name ${base}/llms.txt, with at most a setup value`,
      setupLine ?? "none"
    );
    const llms = await (await get(named.href)).text();
    const line = /^macOS and Linux:\n+```sh\n(.+)\n```/m.exec(llms)?.[1];
    check(
      line !== undefined,
      "an install line for macOS and Linux in llms.txt",
      llms.slice(0, 800)
    );
    const refusal = installLineRefusal(line, base, setup);
    if (refusal !== undefined) throw new Error(refusal);
    const stdout = await run("sh", ["-c", line]);
    release = (await (await get(`${base}/api/release`)).json()).release;
    check(
      stdout.includes(`Installed patchy ${release} from ${base}.`),
      `the installer to install ${release} from ${base}`,
      stdout.slice(-800)
    );
    handoff = document(stdout);
    secret(handoff.userCode);
    check(handoff.status === "awaiting_confirmation", "a login waiting for confirmation", handoff);
    // Given no address, the installed CLI finds this instance where the login saved it.
    const status = document(await run(patchyBin, ["status"]));
    check(
      status.instanceUrl === base &&
        status.instanceSource === "config" &&
        status.stateDir === stateDir &&
        status.cliVersion === release,
      `patchy status, given no address, to name ${base} from the throwaway state directory's saved config, on ${release}`,
      status
    );
    return `ran the line from ${named.pathname}, exactly the one this instance gives: patchy ${release} installed in a throwaway home, pinned to ${base} by its saved config, and a login waiting for confirmation`;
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
    return `${admin.name} confirmed the terminal's code in the browser; patchy login finished as ${done.user.email} at ${done.company.handle}`;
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

  // The shell sends nothing on its own once its live queries are answered: the switcher fetches at
  // load and when opened, a stream reconciles only while the server hasn't admitted or answered
  // its subscriptions, and reconnects only once it drops. So while the note arrives, a request
  // that could have fetched it some other way than the open stream is the page polling or
  // reloading, and fails the step.
  await step("live query", async () => {
    const note = "Sam's note, from the other browser";
    // The admin's page as it is before the note, by Chromium's own records: the document in its
    // patch frame, the patch, version and document the shell names it with, and the one stream
    // the shell holds open for that document.
    const patchFrame = async () =>
      (await adminPage.locator("#patch").elementHandle())?.contentFrame();
    const frame = await patchFrame();
    const opened = await adminPage.locator("#patch").evaluate((element) => ({
      patchId: element.dataset.patchId,
      versionId: element.dataset.versionId,
      documentId: element.dataset.nonce
    }));
    const held = adminStreams.open(opened);
    check(
      frame !== null &&
        frame !== undefined &&
        opened.patchId === tier2.patchId &&
        held.length === 1,
      `the admin's patch ${tier2.patchId} open in its frame, with one stream its shell holds open for that document`,
      `${frame ? "a frame" : "no frame"} of patch ${opened.patchId} and ${held.length} open streams for its document`
    );
    const [stream] = held;
    await adminStreams.listen(stream);
    const changes = [];
    const refetches = [];
    const named = (changed) =>
      changed === adminPage.mainFrame()
        ? "the page"
        : changed === frame
          ? "the patch frame"
          : "a frame";
    /** What `request` could fetch the note with besides the open stream, or undefined. */
    const refetch = (request) => {
      const { pathname } = new URL(request.url());
      let body;
      try {
        body = JSON.parse(request.postData() ?? "");
      } catch {}
      if (pathname === "/api/runtime/stream") return "a new stream";
      if (pathname === "/api/runtime/subscriptions" && body?.type !== "unsubscribe")
        return `a subscription ${body?.type ?? "change"}`;
      if (pathname === "/api/runtime/call" && body?.op !== "me")
        return `a ${[body?.op ?? "runtime", body?.args?.handler].filter(Boolean).join(" ")} call`;
      return undefined;
    };
    const listeners = {
      frameattached: (changed) => changes.push(`${named(changed)} attached`),
      framedetached: (changed) => changes.push(`${named(changed)} detached`),
      framenavigated: (changed) => changes.push(`${named(changed)} navigated to ${changed.url()}`),
      request: (request) => {
        const what = refetch(request);
        if (what !== undefined)
          refetches.push(`${request.method()} ${new URL(request.url()).pathname}: ${what}`);
      }
    };
    for (const [event, listener] of Object.entries(listeners)) adminPage.on(event, listener);
    const teammateFrame = teammatePage.frameLocator("#patch");
    await teammateFrame.getByLabel("Note").fill(note);
    // Only frames that arrive after this count: the note's can't come before the click.
    const before = adminStreams.frames(stream).length;
    const started = Date.now();
    await teammateFrame.getByRole("button", { name: "Add note" }).click();
    try {
      await expect(adminPage.frameLocator("#patch").locator("#notes li")).toHaveText([note], {
        timeout: 15_000
      });
    } finally {
      for (const [event, listener] of Object.entries(listeners)) adminPage.off(event, listener);
    }
    const ms = Date.now() - started;
    check(
      changes.length === 0 && (await patchFrame()) === frame && !frame.isDetached(),
      "the admin's page and the document in its patch frame to stay the ones open, with no reload, navigation or new frame",
      changes.length === 0 ? "a different frame in #patch" : changes
    );
    check(
      refetches.length === 0,
      "the admin's page to send nothing that could fetch the note besides its open stream while it arrived: no runtime call, subscribe, replace or new stream",
      refetches
    );
    const queries = adminStreams.queries(opened.documentId, "notes.list");
    check(
      queries.length > 0,
      "the admin's page to have subscribed its document to a live query of notes.list",
      "no such subscription"
    );
    const after = () => adminStreams.frames(stream).slice(before);
    const ours = (event) => event.type === "snapshot" && queries.includes(event.id);
    const withNote = (event) =>
      Array.isArray(event.result) && event.result.some((row) => row?.title === note);
    const carried = () => after().some((event) => ours(event) && withNote(event));
    // Chromium can report a chunk a moment after the page has drawn it.
    const deadline = Date.now() + 5_000;
    while (!carried() && Date.now() < deadline) await sleep(100);
    check(
      carried() && adminStreams.isOpen(stream),
      "the note in a snapshot of the page's notes.list query, after the click, on the stream its shell held for the document, still open",
      `${adminStreams.isOpen(stream) ? "the open" : "the closed"} stream carried ${
        after()
          .map((event) =>
            event.type === "snapshot"
              ? `a snapshot of ${ours(event) ? "notes.list" : "another query"} ${withNote(event) ? "with" : "without"} the note`
              : event.type
          )
          .join(", ") || "nothing"
      } after the click`
    );
    tier2.notes.push(note);
    return `${teammate.name} added "${note}"; ${ms} ms after the click it reached ${admin.name}'s open page in a snapshot of its notes.list query on the stream its shell already held for the document, with nothing that could fetch it otherwise and the patch frame's document never replaced`;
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
    await adminPage.goto(`${base}/patches?share=team-notes`);
    const share = adminPage.getByRole("dialog");
    await expect(share.getByLabel("General access")).toBeVisible();
    await expect(share.getByLabel("Invite a guest")).toHaveCount(0);
    const narrowed = await repoPatchy(repo, "share", "teams", "--team", "Leads");
    check(
      narrowed.audience?.kind === "teams" && narrowed.audience.teams?.[0]?.name === "Leads",
      "the patch shared with the Leads team only",
      narrowed
    );
    // Someone outside the audience gets the 404 a stranger gets, and no patch frame.
    const refused = await teammatePage.goto(`${base}${tier2.path}`);
    const heading = (
      await teammatePage.getByRole("heading", { level: 1 }).first().textContent()
    )?.trim();
    check(
      refused?.status() === 404 &&
        heading === "This page isn't available" &&
        (await teammatePage.locator("#patch").count()) === 0,
      `${teammate.name}, on no team, shown the 404 "This page isn't available" with no patch frame`,
      `${refused?.status()} "${heading}" with ${await teammatePage.locator("#patch").count()} patch frames`
    );
    await readNotes(
      adminPage,
      tier2.path,
      tier2.notes,
      `${admin.name}, on the Leads team,`,
      "while the patch is shared with Leads only"
    );
    const widened = await repoPatchy(repo, "share", "company");
    check(widened.audience?.kind === "company", "the patch shared with the company again", widened);
    await readNotes(
      teammatePage,
      tier2.path,
      tier2.notes,
      teammate.name,
      "once the patch is shared with the company again"
    );
    return `shared with a Leads team of ${admin.name} alone, ${teammate.name} got 404 "${heading}" while ${admin.name} still read its note; shared with the company again, ${teammate.name} read it too`;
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
  `${entry.handler} · ${entry.viewer?.name}${entry.agent ? ` via ${entry.agent.name}` : ""} · ${entry.outcome} · ${entry.startedAt}`;

/**
 * The steps that only read, against this instance holding the company `make` returned the record
 * of: new browsers sign in, open both patches and find the file, the admin reads the tier 2 patch's
 * log with the installed CLI, logged in as them, and an MCP client presenting the document at
 * `documentUrl` reads a row as the teammate. The MCP step comes last, as the only one that needs
 * more than the instance.
 */
const reads = async (record, { documentUrl }) => {
  const { company, admin, teammate, tier1, tier2 } = record;
  const adminPage = await browse(admin);
  const teammatePage = await browse(teammate);
  await step("sign in", async () => {
    await signIn(adminPage, admin, company);
    await signIn(teammatePage, teammate, company);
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

  /** The tier 2 patch's newest log entries, `limit` of them, read with the installed CLI as the admin. */
  const log = async (limit) => {
    const page = await patchy("logs", "--patch", tier2.patchId, "--limit", String(limit));
    check(page.patchId === tier2.patchId, `the log of patch ${tier2.patchId}`, page.patchId);
    return page.entries ?? [];
  };
  // The log's entries are told apart by what they are and by ids, never by time: with Docker in a
  // virtual machine the server's clock can lag this one's.
  await step("logs", async () => {
    const entries = await log(25);
    /**
     * The successful page calls of `handler` by `person`. The patch is this run's, published on
     * new volumes, so every entry in its log is too.
     */
    const made = (handler, person) =>
      entries.filter(
        (entry) =>
          entry.handler === handler &&
          entry.viewer?.name === person.name &&
          entry.agent === null &&
          entry.outcome === "success"
      );
    const added = made("notes.create", teammate);
    const attached = made("notes.attach", admin);
    check(
      added.length === tier2.notes.length && attached.length === 1,
      `${tier2.notes.length} successful notes.create by ${teammate.name} and one successful notes.attach by ${admin.name}, from their pages`,
      entries.map(entryLine)
    );
    return `patchy logs as ${admin.name} read patch ${tier2.patchId}'s ${entries.length} newest entries, among them this run's "${entryLine(added[0])}" and "${entryLine(attached[0])}"`;
  });

  await step("mcp", async () => {
    // The log as it is before the read, so the read's entry is the one that wasn't in it.
    const earlier = new Set((await log(25)).map((entry) => entry.id));
    const agent = await connectAgent(teammatePage, documentUrl, company);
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
    const added = (await log(25)).filter((entry) => !earlier.has(entry.id));
    const logged = added.find(
      (entry) =>
        entry.handler === "agent.listNotes" &&
        entry.viewer?.name === teammate.name &&
        entry.agent?.name === agent.name &&
        entry.outcome === "success"
    );
    check(
      logged !== undefined,
      `a new entry in the log, a successful agent.listNotes · ${teammate.name} via ${agent.name}`,
      added.length === 0 ? "no new entry" : added.map(entryLine)
    );
    return `"${agent.name}" connected over OAuth as ${teammate.name}; read_patch listNotes returned ${JSON.stringify(rows)}, logged as the new entry "${entryLine(logged)}"`;
  });
};

/**
 * After an update, as llms.txt says: the instance's installer again, the line its Updating section
 * gives for macOS and Linux, with no login, over the CLI an earlier release installed, which keeps
 * its login.
 */
const updateCli = () =>
  step("update the CLI", async () => {
    const llms = await (await get(`${base}/llms.txt`)).text();
    const updating = llms.slice(Math.max(0, llms.indexOf("\n## Updating\n")));
    const line = /^macOS and Linux:\n+```sh\n(.+)\n```/m.exec(updating)?.[1];
    const installer = installerLine(base);
    // It runs in a shell, so only exactly the line expected runs.
    check(
      llms.includes("\n## Updating\n") && line === installer,
      `llms.txt's Updating section to give exactly \`${installer}\` for macOS and Linux`,
      llms.slice(-1500)
    );
    const stdout = await run("sh", ["-c", installer]);
    const release = (await (await get(`${base}/api/release`)).json()).release;
    check(
      stdout.includes(`Installed patchy ${release} from ${base}.`),
      `the installer to install ${release} from ${base}`,
      stdout.slice(-800)
    );
    const status = document(await run(patchyBin, ["status"]));
    check(
      status.instanceUrl === base && status.hasToken === true && status.cliVersion === release,
      `patchy status to name ${base}, still logged in, on ${release}`,
      status
    );
    return `ran the installer from llms.txt's line again: patchy ${release} replaced the earlier release, still logged in at ${base}`;
  });

// --- Running it ---------------------------------------------------------------------------------

let failure;
let started = false;
/** Whether the instance and `temp` outlive this run, for `--resume`. */
let keeping = false;
/** Ends the CLI's process groups still running and takes down this run's compose project. */
const takeDownAll = async () => {
  await Promise.all([...running.keys()].map(stop));
  if (!started) return;
  await takeDown(docker, project, () =>
    compose(["down", "--volumes", "--remove-orphans"], 120_000)
  );
};
/**
 * Saves a screenshot of every page still open, as `slug`, but none of a page whose text or fields
 * show a credential, or that can't be read to tell.
 */
const screenshots = async (slug) => {
  for (const [index, { person, page }] of pages.entries()) {
    if (page.isClosed()) continue;
    const shown = await page
      .evaluate(() =>
        [
          document.body?.innerText ?? "",
          ...Array.from(document.querySelectorAll("input, textarea"), (field) => field.value)
        ].join("\n")
      )
      .catch(() => undefined);
    if (shown === undefined || redact(shown) !== shown) {
      shout(
        `no screenshot of the ${person.label}'s page: ${shown === undefined ? "its text couldn't be read to check it" : "it shows a credential"}`
      );
      continue;
    }
    await page
      .screenshot({
        path: path.join(artifacts, `${slug}-${index}-${person.label}.png`),
        fullPage: true,
        timeout: 10_000
      })
      .catch(() => {});
  }
};
// Interrupted, it still takes down what it made, and reports no step's failure the interrupt caused.
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    interrupted = true;
    shout(`${signal} at "${current}": taking down ${project}`);
    void Promise.allSettled([browser?.close()])
      .then(takeDownAll)
      .catch((error) => shout(`taking down ${project} failed: ${error}`))
      .finally(() => {
        rmSync(temp, { recursive: true, force: true });
        process.exit(130);
      });
  });
const began = Date.now();
try {
  revision = docker([
    "image",
    "inspect",
    "--format",
    '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
    values.image
  ]);
  const present = leftovers(docker, project) !== "";
  if (kept === undefined && present)
    throw new Error(`Compose project ${project} already exists; this run makes its own.`);
  if (kept !== undefined && !present)
    throw new Error(`Compose project ${project}, which ${values.resume} kept, isn't there.`);
  started = true;
  // Playwright's own handlers would exit on a signal before the project is taken down.
  browser = await chromium.launch({
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    env: { HOME: browserHome, TMPDIR: childTemp }
  });
  if (kept !== undefined) {
    await step("resume", async () => {
      const ms = await healthy();
      return `${project}, kept by an earlier run, answers /healthz/deep with ${values.image}'s revision ${revision.slice(0, 12)} after ${ms} ms`;
    });
    // Restoring the original image keeps its matching CLI and saved login.
    if (kept.image !== values.image) await updateCli();
    await reads(kept.record, { documentUrl: values["client-document"] });
  } else {
    const record = await make();
    if (values.keep !== undefined) {
      writeFileSync(
        path.join(temp, "journey.json"),
        `${JSON.stringify({ journey: KEPT_VERSION, project, port, image: values.image, record }, null, 2)}\n`,
        { mode: 0o600 }
      );
      keeping = true;
      say(`kept ${project} running, and what the steps that read need in ${temp}`);
    } else {
      await step("restart", async () => {
        compose(["restart"], 180_000);
        const ms = await healthy();
        return `both containers restarted; /healthz/deep answered ${ms} ms later`;
      });
      await reads(record, { documentUrl: values["client-document"] });
    }
  }
  say(`passed in ${((Date.now() - began) / 1000).toFixed(0)} s`);
} catch (error) {
  failure = error;
  // The signal's handler takes down the project and exits.
  if (interrupted) await new Promise(() => {});
  // Playwright's call log is long; its first line names what it was waiting for.
  const [message, callLog = ""] = String(error?.message ?? error).split("\nCall log:");
  const waiting = callLog.trim().split("\n")[0]?.replace(/^-\s*/, "");
  shout(`FAILED at "${current}": ${message.trim()}${waiting ? `\n  (${waiting})` : ""}`);
  mkdirSync(artifacts, { recursive: true });
  await screenshots(current.replaceAll(/[^a-z0-9]+/gi, "-"));
  if (started) {
    writeFileSync(path.join(artifacts, "server.log"), redact(serverLog()));
    shout(`the server's last lines:\n${serverLog(40).split("\n").map(readable).join("\n")}`);
  }
  shout(`screenshots and the server's log, credentials masked, are in ${artifacts}`);
} finally {
  await browser?.close().catch(() => {});
  if (keeping) await Promise.all([...running.keys()].map(stop));
  else {
    try {
      await takeDownAll();
    } catch (error) {
      shout(`taking down ${project} failed: ${error.message ?? error}`);
      failure ??= error;
    }
    rmSync(temp, { recursive: true, force: true });
  }
}
if (failure !== undefined) process.exit(1);
