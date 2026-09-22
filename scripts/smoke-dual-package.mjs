/**
 * Dual-host packed-package smoke for the release artifact.
 *
 * Installs the packed @slkiser/opencode-quota tarball into an isolated temp
 * sandbox and loads it into REAL OpenCode hosts:
 *   - V1: opencode-ai@1.18.31 (`opencode serve`, no password when unset)
 *   - V2: @opencode/cli@2.0.12 (`opencode serve`, random server password,
 *     Basic auth with username "opencode")
 *
 * What this proves:
 *   - packed dist (index.js + tui.js) loads in both host generations
 *   - V1: command catalog exposes 12 quota/token commands; slash commands
 *     abort with the legacy handled() HTTP 500 after injecting ignored
 *     user-text output; a seeded 137-token assistant row is reported by
 *     /tokens_today; no new assistant/model transcript is written
 *   - V2: plugin inventory active with server+tui features; official
 *     integration connect/key seeding; native RPC snapshot/quota with all
 *     three Kimi fixture accounts; every token report reads the seeded
 *     137-token row; RPC never mutates the session transcript; the official
 *     location reload keeps inventory/quota/token outputs stable
 *
 * Explicitly OUT OF SCOPE: interactive TUI rendering. Inventory
 * features.tui=true plus entrypoint imports are NOT render proof; the TUI
 * surface is verified manually by the maintainer.
 *
 * Usage:
 *   node scripts/smoke-dual-package.mjs [artifact-dir|artifact.tgz] [--keep]
 *
 * Env overrides:
 *   OPENCODE_V1_BIN / OPENCODE_V2_BIN — use existing host binaries instead of
 *   installing the exact default versions into the sandbox.
 *
 * Never prints the server password, API canary keys, or credential records.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { verifyReleaseArtifact, writeReleaseArtifactManifest } from "./lib/release-artifact.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const V1_PACKAGE = "opencode-ai@1.18.31";
const V2_PACKAGE = "@opencode/cli@2.0.12";
const PLUGIN_SDK_PACKAGE = "@opencode-ai/plugin@1.18.31";
const V2_VERSION = "2.0.12";

// Fake canary credentials. They only exist inside the sandbox; the HTTP
// fixture maps them to deterministic quota percentages and the script never
// logs them.
const KEY_GLOBAL = "QUOTA_SMOKE_GLOBAL";
const KEY_CN_ALPHA = "QUOTA_SMOKE_CN_ALPHA";
const KEY_CN_BETA = "QUOTA_SMOKE_CN_BETA";
const CANARY_KEYS = [KEY_GLOBAL, KEY_CN_ALPHA, KEY_CN_BETA];

const PROVIDER_GLOBAL = "kimi-code-plan-global";
const PROVIDER_CN = "kimi-code-plan-cn";
const RPC_PLUGIN_ID = "@slkiser/opencode-quota";

const QUOTA_COMMAND_NAMES = [
  "quota",
  "quota_status",
  "quota_announcements",
  "pricing_refresh",
  "tokens_today",
  "tokens_daily",
  "tokens_weekly",
  "tokens_monthly",
  "tokens_all",
  "tokens_session",
  "tokens_session_all",
  "tokens_between",
];

const QUOTA_CONFIG = {
  enabled: true,
  enabledProviders: [PROVIDER_GLOBAL, PROVIDER_CN],
  onlyCurrentModel: false,
  enableToast: true,
  tuiSidebarPanel: { enabled: true },
  maintainerAnnouncements: { enabled: false },
};

// Seeded assistant message token totals: 100+20+5+10+2 = 137.
const FIXTURE_TOKENS = { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } };
const FIXTURE_TOKENS_TOTAL = "137";

// Exact message-table columns verified against the installed hosts
// (V1 opencode-ai 1.18.31 "message", V2 @opencode/cli 2.0.12
// "session_message"). Anything else is a schema drift and fails the smoke.
const V1_MESSAGE_COLUMNS = ["id", "session_id", "time_created", "time_updated", "data"];
const V1_PART_COLUMNS = ["id", "message_id", "session_id", "time_created", "time_updated", "data"];
const V2_MESSAGE_COLUMNS = [
  "id",
  "session_id",
  "type",
  "seq",
  "time_created",
  "time_updated",
  "data",
];

const FIXTURE_INDEX_JS = `// Test-only transport fixture. Never configure this plugin outside the isolated smoke sandbox.
function install() {
  const original = globalThis.fetch;
  const values = new Map([
    ["Bearer QUOTA_SMOKE_GLOBAL", 70],
    ["Bearer QUOTA_SMOKE_CN_ALPHA", 50],
    ["Bearer QUOTA_SMOKE_CN_BETA", 20],
  ]);
  const wrapped = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.kimi.ai/coding/v1/usages" || url === "https://api.kimi.com/coding/v1/usages") {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const remaining = values.get(headers.get("authorization"));
      if (remaining === undefined) return Response.json({ error: "Smoke credential missing" }, { status: 401 });
      return Response.json({ usage: { limit: "100", used: String(100 - remaining), remaining: String(remaining), resetTime: new Date(Date.now() + 3600000).toISOString() } });
    }
    // Fake smoke credentials must never reach the real Kimi API (models or
    // any other endpoint). Block every non-usages Kimi host call.
    let hostname = "";
    try { hostname = new URL(url).hostname; } catch { hostname = ""; }
    if (hostname === "api.kimi.ai" || hostname === "api.kimi.com") {
      return Response.json({ error: "Blocked by smoke fixture" }, { status: 503 });
    }
    return original(input, init);
  };
  globalThis.fetch = wrapped;
  return () => { if (globalThis.fetch === wrapped) globalThis.fetch = original; };
};
export default {
  id: "quota-smoke-http-fixture",
  setup: install,
  async server() { return { dispose: install() }; },
};
`;

const FIXTURE_TUI_JS = `import fixture from "./index.js";
export default {
  id: "quota-smoke-http-fixture",
  async tui(api) { api.lifecycle.onDispose(fixture.setup()); },
  setup: fixture.setup,
};
`;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const secrets = new Set(CANARY_KEYS);

function redact(text) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("***");
  }
  return out;
}

function stepOk(message) {
  console.log(`ok ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, fn, { timeoutMs = 90_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      if (await fn()) return;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      const detail = lastError ? `: ${redact(lastError.message ?? lastError)}` : "";
      throw new Error(`Timed out waiting for ${label}${detail}`);
    }
    await sleep(intervalMs);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function httpJson(url, options = {}) {
  const { method = "GET", auth, body, timeoutMs = 15_000 } = options;
  const headers = {};
  if (auth) {
    headers.authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
  }
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

function locationQuery(workspace) {
  return `location%5Bdirectory%5D=${encodeURIComponent(workspace)}`;
}

function localToday() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

// Percent assertions must not match dates/times/token counts: the plugin
// renders quota percents as "70% left" (format-utils), so require the "%".
function assertPercent(text, percent, context) {
  assert.ok(
    new RegExp(`(?<!\\d)${percent}%`).test(text),
    `${context} must include the ${percent}% account`,
  );
}

function assertTokenTotal(text, context) {
  assert.ok(
    /(?<![\d,.])137(?![\d,.])/.test(text),
    `${context} must report the seeded ${FIXTURE_TOKENS_TOTAL} tokens`,
  );
}

// ---------------------------------------------------------------------------
// Isolated child environment (whitelist; no provider/NPM tokens from the
// real user environment, no real HOME/.npmrc).
// ---------------------------------------------------------------------------

const ENV_WHITELIST = [
  "PATH",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];

function childEnv(runtimeDir) {
  const env = {};
  for (const key of ENV_WHITELIST) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const home = path.join(runtimeDir, "home");
  const tmp = path.join(runtimeDir, "tmp");
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = path.join(runtimeDir, "appdata-roaming");
  env.LOCALAPPDATA = path.join(runtimeDir, "appdata-local");
  env.XDG_CONFIG_HOME = path.join(runtimeDir, "config");
  env.XDG_DATA_HOME = path.join(runtimeDir, "data");
  env.XDG_STATE_HOME = path.join(runtimeDir, "state");
  env.XDG_CACHE_HOME = path.join(runtimeDir, "cache");
  env.TMPDIR = tmp;
  env.TMP = tmp;
  env.TEMP = tmp;
  env.NO_COLOR = "1";
  return env;
}

// ---------------------------------------------------------------------------
// Host process lifecycle
// ---------------------------------------------------------------------------

const hosts = [];

function spawnHost(name, bin, port, env, cwd) {
  const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout = (stdout + chunk.toString()).slice(-65_536);
  });
  child.stderr.on("data", () => {});
  // Exit listeners are attached BEFORE any kill signal to avoid the Node
  // race where a fast-exiting child leaves no waiter behind.
  const exit = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const host = { name, child, exit, stopped: false, stdout: () => stdout };
  hosts.push(host);
  return host;
}

async function stopHost(host) {
  if (host.stopped) return;
  host.stopped = true;
  if (host.child.exitCode !== null) {
    await host.exit;
    return;
  }
  host.child.kill("SIGTERM");
  const timeout = (ms) => sleep(ms).then(() => "timeout");
  if ((await Promise.race([host.exit, timeout(5_000)])) === "timeout") {
    host.child.kill("SIGKILL");
    await Promise.race([host.exit, timeout(5_000)]);
  }
}

async function stopAllHosts() {
  for (const host of [...hosts].reverse()) {
    try {
      await stopHost(host);
    } catch {
      // Best-effort cleanup only.
    }
  }
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeQuotaConfig(configHome) {
  await writeJson(
    path.join(configHome, "opencode", "opencode-quota", "quota-toast.json"),
    QUOTA_CONFIG,
  );
}

// ---------------------------------------------------------------------------
// SQLite helper (node:sqlite with better-sqlite3 fallback from the install)
// ---------------------------------------------------------------------------

async function openSqlite(dbPath, installDir) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    return {
      all: (sql, ...args) => db.prepare(sql).all(...args),
      get: (sql, ...args) => db.prepare(sql).get(...args),
      run: (sql, ...args) => db.prepare(sql).run(...args),
      close: () => db.close(),
    };
  } catch {
    const requireFromInstall = createRequire(path.join(installDir, "package.json"));
    const BetterSqlite3 = requireFromInstall("better-sqlite3");
    const db = new BetterSqlite3(dbPath);
    return {
      all: (sql, ...args) => db.prepare(sql).all(...args),
      get: (sql, ...args) => db.prepare(sql).get(...args),
      run: (sql, ...args) => db.prepare(sql).run(...args),
      close: () => db.close(),
    };
  }
}

// Insert one assistant fixture row using ONLY the exact verified columns.
// Schema drift (missing column, or an unexpected extra required column)
// fails the smoke with a clear diff instead of inventing values.
function seedAssistantRow(db, { table, columns, values }) {
  const actual = db.all(`PRAGMA table_info(${table})`);
  assert.ok(actual.length > 0, `${table} schema is empty`);
  const actualNames = actual.map((column) => column.name);
  const missing = columns.filter((name) => !actualNames.includes(name));
  assert.deepEqual(missing, [], `${table} is missing verified columns: ${missing.join(", ")}`);
  const unexpectedRequired = actual.filter(
    (column) =>
      !columns.includes(column.name) &&
      Boolean(column.notnull) &&
      (column.dflt_value === null || column.dflt_value === undefined),
  );
  assert.deepEqual(
    unexpectedRequired.map((column) => column.name),
    [],
    `${table} has unexpected required columns (schema drift): ${unexpectedRequired
      .map((column) => column.name)
      .join(", ")}`,
  );
  db.run(
    `INSERT INTO "${table}" (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns
      .map(() => "?")
      .join(", ")})`,
    ...columns.map((name) => values[name]),
  );
}

// ---------------------------------------------------------------------------
// npm helpers (isolated env + sandbox cwd/cache; never the real HOME/.npmrc)
// ---------------------------------------------------------------------------

function npmInstall(workdir, prefix, packages) {
  const env = childEnv(path.join(workdir, "npm-runtime"));
  env.npm_config_audit = "false";
  env.npm_config_cache = path.join(workdir, ".npm-cache");
  env.npm_config_fund = "false";
  env.npm_config_update_notifier = "false";
  const result = spawnSync(
    "npm",
    ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", ...packages],
    { encoding: "utf8", timeout: 600_000, cwd: workdir, env },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm install failed in ${prefix}: ${redact((result.stderr ?? "").slice(-1_000))}`,
    );
  }
}

async function resolveHostBin(workdir, envVar, npmPackage, installDirName) {
  const override = process.env[envVar];
  if (override) {
    const resolved = path.resolve(override);
    if (!existsSync(resolved)) throw new Error(`${envVar} does not exist: ${resolved}`);
    return { bin: resolved, installed: false };
  }
  const prefix = path.join(workdir, installDirName);
  await mkdir(prefix, { recursive: true });
  await writeJson(path.join(prefix, "package.json"), { name: installDirName, private: true });
  npmInstall(workdir, prefix, [npmPackage]);
  const bin = path.join(prefix, "node_modules", ".bin", "opencode");
  if (!existsSync(bin)) throw new Error(`Expected host binary at ${bin}`);
  return { bin, installed: true };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const inputArg = argv.find((arg) => arg !== "--keep") ?? "package-artifacts";

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (nodeMajor !== 22 && nodeMajor !== 24) {
  console.error(`Dual-host smoke requires Node 22 or 24; received Node ${process.versions.node}.`);
  process.exit(1);
}

console.log(
  "note: interactive TUI rendering is explicitly out of scope; inventory features.tui plus entrypoint imports are not render proof (maintainer verifies the TUI manually).",
);

const workdir = await mkdtemp(path.join(tmpdir(), "opencode-quota-dual-smoke-"));
const dbs = [];

async function cleanup() {
  for (const db of dbs) {
    try {
      db.close();
    } catch {
      // Best-effort.
    }
  }
  await stopAllHosts();
  if (!keep) {
    await rm(workdir, { recursive: true, force: true });
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
}

try {
  // --- artifact -----------------------------------------------------------
  let artifactInput = path.resolve(inputArg);
  const inputStat = await stat(artifactInput).catch(() => null);
  if (inputStat?.isFile() && artifactInput.endsWith(".tgz")) {
    const staged = path.join(workdir, "staged-artifact");
    await mkdir(staged, { recursive: true });
    const stagedTarball = path.join(staged, path.basename(artifactInput));
    await copyFile(artifactInput, stagedTarball);
    await writeReleaseArtifactManifest(staged, stagedTarball);
    artifactInput = staged;
  }
  const artifact = await verifyReleaseArtifact(artifactInput);
  stepOk(`artifact ${artifact.filename} (sha256 ${artifact.sha256.slice(0, 12)}…)`);

  // --- install packed package --------------------------------------------
  const installDir = path.join(workdir, "install");
  await mkdir(installDir, { recursive: true });
  await writeJson(path.join(installDir, "package.json"), { name: "install", private: true });
  npmInstall(workdir, installDir, [artifact.tarballPath, PLUGIN_SDK_PACKAGE]);
  const packedDist = path.join(installDir, "node_modules", "@slkiser", "opencode-quota", "dist");
  for (const entry of ["index.js", "tui.js"]) {
    if (!existsSync(path.join(packedDist, entry))) {
      throw new Error(`Packed dist is missing ${entry}: ${packedDist}`);
    }
  }
  stepOk("packed dist installed (index.js + tui.js)");

  // --- HTTP fixture + workspace --------------------------------------------
  const fixtureDir = path.join(workdir, "fixture");
  await mkdir(fixtureDir, { recursive: true });
  await writeFile(path.join(fixtureDir, "index.js"), FIXTURE_INDEX_JS, "utf8");
  await writeFile(path.join(fixtureDir, "tui.js"), FIXTURE_TUI_JS, "utf8");
  const workspace = path.join(workdir, "workspace");
  await mkdir(workspace, { recursive: true });

  // --- host binaries ---------------------------------------------------------
  const v1 = await resolveHostBin(workdir, "OPENCODE_V1_BIN", V1_PACKAGE, "v1");
  const v2 = await resolveHostBin(workdir, "OPENCODE_V2_BIN", V2_PACKAGE, "v2");
  stepOk(
    `hosts ready: ${v1.installed ? V1_PACKAGE : "OPENCODE_V1_BIN override"}, ${v2.installed ? V2_PACKAGE : "OPENCODE_V2_BIN override"}`,
  );

  // =========================================================================
  // V1 host (opencode-ai 1.18.31)
  // =========================================================================
  const v1Runtime = path.join(workdir, "runtime-v1");
  const v1ConfigHome = path.join(v1Runtime, "config");
  const v1DataHome = path.join(v1Runtime, "data");
  await writeQuotaConfig(v1ConfigHome);
  await writeJson(path.join(v1ConfigHome, "opencode", "opencode.json"), {
    plugin: [
      pathToFileURL(path.join(fixtureDir, "index.js")).href,
      pathToFileURL(path.join(packedDist, "index.js")).href,
    ],
  });
  await writeJson(path.join(v1ConfigHome, "opencode", "tui.json"), {
    plugin: [
      pathToFileURL(path.join(fixtureDir, "tui.js")).href,
      pathToFileURL(path.join(packedDist, "tui.js")).href,
    ],
  });
  await writeJson(path.join(v1DataHome, "opencode", "auth.json"), {
    [PROVIDER_GLOBAL]: { type: "api", key: KEY_GLOBAL },
    [PROVIDER_CN]: { type: "api", key: KEY_CN_ALPHA },
  });

  const v1Port = await freePort();
  spawnHost("v1", v1.bin, v1Port, childEnv(v1Runtime), workspace);
  const v1Base = `http://127.0.0.1:${v1Port}`;
  const v1Directory = `directory=${encodeURIComponent(workspace)}`;

  let v1Catalog = [];
  await waitFor("V1 server command catalog", async () => {
    const res = await httpJson(`${v1Base}/command?${v1Directory}`, { timeoutMs: 5_000 });
    if (res.status !== 200 || !Array.isArray(res.json)) return false;
    const names = res.json.map((command) => command?.name).filter(Boolean);
    if (!QUOTA_COMMAND_NAMES.every((name) => names.includes(name))) return false;
    v1Catalog = names;
    return true;
  });
  assert.equal(
    v1Catalog.filter((name) => QUOTA_COMMAND_NAMES.includes(name)).length,
    12,
    "V1 catalog must expose exactly 12 quota/token commands",
  );
  stepOk(`v1 server up (${v1Base}); catalog exposes 12 quota/token commands`);

  const v1SessionRes = await httpJson(`${v1Base}/session?${v1Directory}`, {
    method: "POST",
    body: { title: "Quota V1 compatibility smoke" },
  });
  assert.equal(v1SessionRes.status, 200, `V1 session creation failed: ${v1SessionRes.status}`);
  const v1SessionID = v1SessionRes.json?.id;
  assert.ok(
    typeof v1SessionID === "string" && v1SessionID.length > 0,
    "V1 session creation returned no id",
  );
  async function v1Messages() {
    const res = await httpJson(`${v1Base}/session/${v1SessionID}/message?${v1Directory}`);
    if (res.status !== 200) return []; // Post-seed read is not load-bearing; DB count proves the fixture.
    assert.ok(Array.isArray(res.json), "V1 message list must be an array");
    return res.json;
  }

  // No assistant message may appear beyond the row this script seeded; any
  // other assistant/model entry is a new model call from the command
  // pipeline. (The HTTP read path may legitimately omit the DB-seeded row;
  // its existence is proven by the DB count assertion below.)
  function assertV1Transcript(messages, seededMessageID) {
    const assistants = messages.filter(
      (message) =>
        (message?.info?.role ?? "").toLowerCase() === "assistant" ||
        message?.info?.providerID !== undefined ||
        message?.info?.modelID !== undefined,
    );
    for (const assistant of assistants) {
      assert.equal(
        assistant?.info?.id,
        seededMessageID,
        "V1 transcript gained a new assistant/model message",
      );
    }
  }

  function v1IgnoredText(messages) {
    return messages
      .flatMap((message) => message?.parts ?? [])
      .filter((part) => part?.ignored === true && typeof part?.text === "string")
      .map((part) => part.text)
      .join("\n");
  }

  function v1IgnoredTextFromDb(db) {
    const rows = db.all(
      `SELECT p.data FROM part p JOIN message m ON p.message_id = m.id WHERE m.session_id = ? ORDER BY p.time_created DESC`,
      v1SessionID,
    );
    return rows
      .map((row) => {
        try {
          const parsed = JSON.parse(row.data);
          return parsed?.ignored === true && typeof parsed?.text === "string" ? parsed.text : "";
        } catch {
          return "";
        }
      })
      .filter(Boolean)
      .join("\n");
  }

  // Legacy V1 behavior (documented): the plugin writes ignored user-text
  // output via noReply prompt injection, then aborts the command pipeline
  // with the handled() sentinel, which surfaces as HTTP 500. The 500 alone
  // is NOT success; the load-bearing assertion is the ignored transcript
  // output fetched afterwards (injectRawOutput failures are logged and
  // swallowed by the plugin, so they still surface as the same 500).
  async function v1RunCommand(command, arguments_ = "") {
    const res = await httpJson(`${v1Base}/session/${v1SessionID}/command?${v1Directory}`, {
      method: "POST",
      body: { command, arguments: arguments_ },
    });
    assert.equal(
      res.status,
      500,
      `V1 /session/{id}/command ${command} must surface the legacy handled() abort as HTTP 500, received ${res.status}`,
    );
    return v1Messages();
  }

  const v1DbPath = path.join(v1DataHome, "opencode", "opencode.db");
  await waitFor("V1 sqlite database", () => existsSync(v1DbPath), { timeoutMs: 30_000 });
  const v1Db = await openSqlite(v1DbPath, installDir);
  dbs.push(v1Db);
  await waitFor(
    "V1 session row",
    () => Boolean(v1Db.get('SELECT 1 AS ok FROM "session" WHERE id = ? LIMIT 1', v1SessionID)?.ok),
    { timeoutMs: 30_000 },
  );

  // Quota + status before any assistant row exists.
  await v1RunCommand("quota");
  const v1QuotaText = v1IgnoredTextFromDb(v1Db);
  assert.ok(v1QuotaText.length > 0, "V1 quota command must inject ignored user-text output");
  assert.ok(/Kimi Code/.test(v1QuotaText), "V1 quota output must name the Kimi Code provider");
  assertPercent(v1QuotaText, 70, "V1 quota output");
  assertPercent(v1QuotaText, 50, "V1 quota output");
  assertV1Transcript(await v1Messages(), undefined);

  await v1RunCommand("quota_status");

  const v1StatusText = v1IgnoredTextFromDb(v1Db);

  for (const section of [
    "toast:",
    "enabledProviders: kimi-code-plan-global,kimi-code-plan-cn",
    "- providers:",
  ]) {
    assert.ok(v1StatusText.includes(section), `V1 quota_status must render section "${section}"`);
  }
  assertV1Transcript(await v1Messages(), undefined);
  stepOk(
    "v1 quota/quota_status: HTTP 500 legacy abort, ignored output with 70%/50% + status sections, transcript user-only",
  );

  const v1Now = Date.now();
  const v1SeededID = `msg_quota_smoke_${v1Now}`;
  seedAssistantRow(v1Db, {
    table: "message",
    columns: V1_MESSAGE_COLUMNS,
    values: {
      id: v1SeededID,
      session_id: v1SessionID,
      time_created: v1Now,
      time_updated: v1Now,
      data: JSON.stringify({
        role: "assistant",
        providerID: PROVIDER_GLOBAL,
        modelID: "kimi-k3",
        agent: "build",
        mode: "build",
        tokens: FIXTURE_TOKENS,
        cost: 0.012,
        time: { created: v1Now, completed: v1Now },
      }),
    },
  });

  const v1PartID = `part_quota_smoke_${v1Now}`;
  seedAssistantRow(v1Db, {
    table: "part",
    columns: V1_PART_COLUMNS,
    values: {
      id: v1PartID,
      message_id: v1SeededID,
      session_id: v1SessionID,
      time_created: v1Now,
      time_updated: v1Now,
      data: JSON.stringify({
        type: "text",
        text: "V1 seeded token fixture output",
      }),
    },
  });

  await v1RunCommand("tokens_today");
  const v1TokensText = v1IgnoredTextFromDb(v1Db);
  assertTokenTotal(v1TokensText, "V1 tokens_today output");
  const v1AssistantRows = v1Db.get(
    `SELECT COUNT(*) AS count FROM "message" WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'`,
    v1SessionID,
  )?.count;
  assert.equal(
    Number(v1AssistantRows),
    1,
    "V1 commands must not write new assistant rows beyond the seeded fixture",
  );
  stepOk(
    `v1 tokens_today: seeded ${FIXTURE_TOKENS_TOTAL} tokens reported, only the seeded assistant row exists`,
  );

  // =========================================================================
  // V2 host (@opencode/cli 2.0.12)
  // =========================================================================
  const v2Runtime = path.join(workdir, "runtime-v2");
  const v2ConfigHome = path.join(v2Runtime, "config");
  const v2DataHome = path.join(v2Runtime, "data");
  await writeQuotaConfig(v2ConfigHome);
  await writeJson(path.join(v2ConfigHome, "opencode", "opencode.json"), {
    // Current V2 runtime requires LOCAL DIRECTORY specs (it resolves
    // index.js/tui.js inside each directory), despite file-based docs.
    plugins: [pathToFileURL(fixtureDir).href, pathToFileURL(packedDist).href],
  });

  const v2Port = await freePort();
  const v2Host = spawnHost("v2", v2.bin, v2Port, childEnv(v2Runtime), workspace);
  const v2Base = `http://127.0.0.1:${v2Port}`;

  // The V2 server prints a random "server password ..." line; capture it in
  // memory only, register it for redaction, never print it.
  await waitFor("V2 server password line", () => /server password/i.test(v2Host.stdout()), {
    timeoutMs: 60_000,
  });
  const passwordMatch = v2Host.stdout().match(/server password[:\s]+(\S+)/i);
  assert.ok(passwordMatch?.[1], "V2 server password could not be parsed from stdout");
  secrets.add(passwordMatch[1]);
  const v2Auth = { username: "opencode", password: passwordMatch[1] };

  await waitFor("V2 /api/info", async () => {
    const res = await httpJson(`${v2Base}/api/info`, { auth: v2Auth, timeoutMs: 5_000 });
    if (res.status !== 200) return false;
    if (v2.installed) return res.text.includes(V2_VERSION);
    return /"version"\s*:/.test(res.text);
  });
  stepOk(`v2 server up (${v2Base}); /api/info authenticated (password captured, redacted)`);

  async function v2PluginEntry() {
    const res = await httpJson(`${v2Base}/api/plugin?${locationQuery(workspace)}`, {
      auth: v2Auth,
      timeoutMs: 10_000,
    });
    if (res.status !== 200 || !Array.isArray(res.json?.data)) return undefined;
    return res.json.data.find((plugin) => plugin?.id === RPC_PLUGIN_ID);
  }

  await waitFor("V2 quota plugin active", async () => {
    const entry = await v2PluginEntry();
    return entry?.state?.status === "active";
  });
  const v2Entry = await v2PluginEntry();
  assert.equal(v2Entry?.features?.server, true, "V2 inventory must advertise features.server");
  assert.equal(v2Entry?.features?.tui, true, "V2 inventory must advertise features.tui");
  stepOk("v2 plugin inventory: @slkiser/opencode-quota active, features server+tui");

  // --- seed credentials via the official V2 integration API -----------------
  const seeds = [
    { id: PROVIDER_GLOBAL, key: KEY_GLOBAL, label: "Smoke Global" },
    { id: PROVIDER_CN, key: KEY_CN_ALPHA, label: "Smoke CN Alpha" },
    { id: PROVIDER_CN, key: KEY_CN_BETA, label: "Smoke CN Beta" },
  ];
  for (const seed of seeds) {
    const res = await httpJson(
      `${v2Base}/api/integration/${seed.id}/connect/key?${locationQuery(workspace)}`,
      { method: "POST", auth: v2Auth, body: { key: seed.key, label: seed.label } },
    );
    assert.ok(
      res.status >= 200 && res.status < 300,
      `V2 connect/key for ${seed.id} failed: ${res.status}`,
    );
  }
  const integrations = await httpJson(`${v2Base}/api/integration?${locationQuery(workspace)}`, {
    auth: v2Auth,
  });
  assert.equal(integrations.status, 200, "V2 integration list failed");
  assert.ok(
    integrations.text.includes(PROVIDER_GLOBAL) && integrations.text.includes(PROVIDER_CN),
    "V2 integration list must include both Kimi canonical IDs",
  );
  for (const canary of CANARY_KEYS) {
    assert.ok(
      !integrations.text.includes(canary),
      "V2 integration metadata must never display secret material",
    );
  }
  stepOk("v2 integration seed: 3 keys via official connect/key, metadata free of secret material");

  // --- session + seeded assistant token fixture -----------------------------
  const v2Session = await httpJson(`${v2Base}/api/session`, {
    method: "POST",
    auth: v2Auth,
    body: { title: "quota-smoke-v2", location: { directory: workspace } },
  });
  assert.ok(
    v2Session.status >= 200 && v2Session.status < 300,
    `V2 session create failed: ${v2Session.status}`,
  );
  const v2SessionID = v2Session.json?.id ?? v2Session.json?.data?.id;
  assert.ok(typeof v2SessionID === "string" && v2SessionID.length > 0, "V2 session id missing");

  const v2DbPath = path.join(v2DataHome, "opencode", "opencode.db");
  await waitFor("V2 sqlite database", () => existsSync(v2DbPath), { timeoutMs: 30_000 });
  const v2Db = await openSqlite(v2DbPath, installDir);
  dbs.push(v2Db);
  await waitFor(
    "V2 session row",
    () =>
      Boolean(v2Db.get('SELECT 1 AS ok FROM "session_v2" WHERE id = ? LIMIT 1', v2SessionID)?.ok),
    { timeoutMs: 30_000 },
  );
  const v2Now = Date.now();
  seedAssistantRow(v2Db, {
    table: "session_message",
    columns: V2_MESSAGE_COLUMNS,
    values: {
      id: `msg_quota_smoke_${v2Now}`,
      session_id: v2SessionID,
      type: "assistant",
      seq: 1,
      time_created: v2Now,
      time_updated: v2Now,
      data: JSON.stringify({
        type: "assistant",
        agent: "build",
        model: { id: "kimi-k3", providerID: PROVIDER_GLOBAL },
        time: { created: v2Now, completed: v2Now },
        content: [{ type: "text", text: "fixture" }],
        finish: "stop",
        tokens: FIXTURE_TOKENS,
        cost: 0.012,
      }),
    },
  });
  stepOk(
    `v2 session created; assistant fixture seeded (${FIXTURE_TOKENS_TOTAL} tokens) in sandbox DB`,
  );

  // --- native RPC ------------------------------------------------------------
  const rpcId = encodeURIComponent(RPC_PLUGIN_ID);
  async function v2Rpc(method, input) {
    const res = await httpJson(`${v2Base}/api/rpc/${rpcId}/${method}?${locationQuery(workspace)}`, {
      method: "POST",
      auth: v2Auth,
      body: { input },
    });
    assert.equal(res.status, 200, `V2 RPC ${method} failed: ${res.status}`);
    assert.ok(
      res.json && typeof res.json === "object" && "output" in res.json,
      `V2 RPC ${method} must return the raw { output } envelope`,
    );
    return res.json.output;
  }

  async function assertV2QuotaOutputs() {
    const snapshot = await v2Rpc("snapshot", { sessionID: v2SessionID });
    assert.equal(snapshot?.enabled, true, "V2 RPC snapshot must be enabled");
    const snapshotText = Array.isArray(snapshot?.lines) ? snapshot.lines.join("\n") : "";
    assert.ok(/Kimi/.test(snapshotText), "V2 RPC snapshot must name the Kimi provider");
    for (const percent of [70, 50, 20])
      assertPercent(snapshotText, percent, "V2 RPC snapshot lines");

    const quota = await v2Rpc("command", { command: "quota", args: "" });
    assert.equal(quota?.state, "output", "V2 RPC quota command must return output state");
    const quotaText = String(quota?.output ?? "");
    assert.ok(/Kimi Code/.test(quotaText), "V2 RPC quota output must name the Kimi Code provider");
    for (const percent of [70, 50, 20]) assertPercent(quotaText, percent, "V2 RPC quota output");

    const status = await v2Rpc("command", { command: "quota_status", args: "" });
    assert.equal(status?.state, "output", "V2 RPC quota_status must return output state");
    const statusText = String(status?.output ?? "");
    assert.ok(statusText.includes("tui:"), "V2 quota_status must render the tui section");
    assert.ok(statusText.includes("- host: native"), "V2 quota_status must report the native host");
    assert.ok(
      statusText.includes(`- host_version: ${v2.installed ? V2_VERSION : ""}`) ||
        /- host_version: \d+\.\d+\.\d+/.test(statusText),
      "V2 quota_status must report the native host version",
    );
    assert.ok(
      statusText.includes("- discovery: automatic"),
      "V2 quota_status must report automatic TUI discovery",
    );
  }

  await assertV2QuotaOutputs();
  stepOk("v2 rpc snapshot+quota: Kimi labels with 70%/50%/20%, quota_status native diagnostics");

  const today = localToday();
  const tokenReports = [
    { command: "tokens_today", args: "" },
    { command: "tokens_daily", args: "" },
    { command: "tokens_weekly", args: "" },
    { command: "tokens_monthly", args: "" },
    { command: "tokens_all", args: "" },
    { command: "tokens_session", args: "", session: true },
    { command: "tokens_session_all", args: "", session: true },
    { command: "tokens_between", args: `${today} ${today}` },
  ];
  for (const report of tokenReports) {
    const input = { command: report.command, args: report.args };
    if (report.session) input.sessionID = v2SessionID;
    const output = await v2Rpc("command", input);
    assert.equal(output?.state, "output", `V2 RPC ${report.command} must return output state`);
    assertTokenTotal(String(output?.output ?? ""), `V2 RPC ${report.command}`);
  }
  stepOk(`v2 rpc token matrix: 8/8 reports include the seeded ${FIXTURE_TOKENS_TOTAL} tokens`);

  // RPC quota/status/snapshot must never write into the session transcript
  // (no synthetic model-visible messages).
  function v2TranscriptCount() {
    return Number(
      v2Db.get('SELECT COUNT(*) AS count FROM "session_message" WHERE session_id = ?', v2SessionID)
        ?.count,
    );
  }
  assert.equal(
    v2TranscriptCount(),
    1,
    "V2 RPC quota/status must not add session transcript content",
  );
  stepOk("v2 transcript immutable: session_message count unchanged (1), no synthetic writes");

  // --- official location reload ----------------------------------------------
  const reload = await httpJson(`${v2Base}/api/location/reload?${locationQuery(workspace)}`, {
    method: "POST",
    auth: v2Auth,
  });
  assert.ok(
    reload.status >= 200 && reload.status < 300,
    `V2 official location reload (/api/location/reload) failed: ${reload.status}`,
  );
  await waitFor("V2 quota plugin active after reload", async () => {
    const entry = await v2PluginEntry();
    return entry?.state?.status === "active";
  });
  const reloadedEntry = await v2PluginEntry();
  assert.equal(reloadedEntry?.features?.server, true, "V2 features.server lost after reload");
  assert.equal(reloadedEntry?.features?.tui, true, "V2 features.tui lost after reload");
  await assertV2QuotaOutputs();
  const tokensAfterReload = await v2Rpc("command", { command: "tokens_today", args: "" });
  assertTokenTotal(String(tokensAfterReload?.output ?? ""), "V2 tokens_today after reload");
  assert.equal(v2TranscriptCount(), 1, "V2 transcript mutated across reload");
  stepOk(
    "v2 official location reload (/api/location/reload): inventory/quota/token outputs unchanged",
  );

  console.log(
    `PASS dual-host smoke: ${artifact.filename} verified on ${V1_PACKAGE} (V1) and ${V2_PACKAGE} (V2) with the packed tarball; TUI rendering intentionally excluded (manual maintainer check).`,
  );
} catch (error) {
  console.error(`FAIL: ${redact(error?.message ?? String(error))}`);
  process.exitCode = 1;
} finally {
  await cleanup();
  if (keep) {
    console.log(`kept sandbox for diagnosis: ${workdir}`);
  }
}
