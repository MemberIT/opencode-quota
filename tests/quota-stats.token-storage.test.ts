import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/modelsdev-pricing.js", () => ({
  hasCost: vi.fn(
    (providerID: string, modelID: string) =>
      (providerID === "openai" && modelID === "gpt-5") ||
      (providerID === "moonshotai" && modelID === "kimi-k2"),
  ),
  hasProvider: vi.fn(
    (providerID: string) => providerID === "openai" || providerID === "moonshotai",
  ),
  hasModel: vi.fn(
    (providerID: string, modelID: string) =>
      (providerID === "openai" && modelID === "gpt-5") ||
      (providerID === "moonshotai" && modelID === "kimi-k2"),
  ),
  isModelsDevProviderId: vi.fn(
    (providerID: string) => providerID === "openai" || providerID === "moonshotai",
  ),
  listProvidersForModelId: vi.fn((modelID: string) => {
    if (modelID === "gpt-5") return ["openai"];
    if (modelID === "kimi-k2") return ["moonshotai"];
    return [];
  }),
  lookupCost: vi.fn((providerID: string, modelID: string) =>
    (providerID === "openai" && modelID === "gpt-5") ||
    (providerID === "moonshotai" && modelID === "kimi-k2")
      ? { input: 1, output: 1, reasoning: 1, cache_read: 1, cache_write: 1 }
      : null,
  ),
}));

vi.mock("../src/lib/cursor-pricing.js", () => ({
  isCursorModelId: vi.fn(() => false),
  isCursorProviderId: vi.fn(() => false),
  lookupCursorLocalCost: vi.fn(() => null),
  resolveCursorModel: vi.fn(() => ({ kind: "unknown" })),
}));

vi.mock("../src/lib/token-cost.js", () => ({
  calculateUsdFromTokenBuckets: vi.fn(
    (
      _rates: unknown,
      tokens: {
        input: number;
        output: number;
        reasoning: number;
        cache_read: number;
        cache_write: number;
      },
    ) => tokens.input + tokens.output + tokens.reasoning + tokens.cache_read + tokens.cache_write,
  ),
}));

async function importNodeSqlite(): Promise<typeof import("node:sqlite") | null> {
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  }
}

const V2_SCHEMA_SQL = `
  CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_id TEXT,
    slug TEXT NOT NULL,
    directory TEXT NOT NULL,
    title TEXT,
    version TEXT NOT NULL,
    cost REAL DEFAULT 0 NOT NULL,
    tokens_input INTEGER DEFAULT 0 NOT NULL,
    tokens_output INTEGER DEFAULT 0 NOT NULL,
    tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
    tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
    tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    resume_attempts INTEGER DEFAULT 0 NOT NULL
  );
  CREATE TABLE session_message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE session (
    id TEXT PRIMARY KEY,
    title TEXT,
    parent_id TEXT,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL
  );
  CREATE TABLE message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
`;

describe("quota stats with V2 token storage", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("prices Kimi canonical IDs from V2 rows and does not double-count migrated V1 messages", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 quota-stats fixture because node:sqlite is unavailable.");
      return;
    }

    const created = Date.parse("2026-09-22T10:00:00.000Z");
    const dir = await mkdtemp(join(tmpdir(), "opencode-v2-stats-"));
    dirs.push(dir);
    const dbPath = join(dir, "opencode.db");
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(V2_SCHEMA_SQL);
    writer.exec(`
      INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
      VALUES
        ('ses_root', 'prj_1', NULL, 'root', '/tmp', 'Kimi Root', '2.0.12', ${created}, ${created}),
        ('ses_child', 'prj_1', 'ses_root', 'child', '/tmp', 'Kimi Child', '2.0.12', ${created + 1}, ${created + 1});
      INSERT INTO session (id, title, time_created, time_updated)
      VALUES ('ses_legacy', 'Legacy', ${created}, ${created});
    `);
    const insertV2 = writer.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertV2.run(
      "msg_kimi",
      "ses_root",
      "assistant",
      1,
      created,
      created,
      JSON.stringify({
        type: "assistant",
        model: { id: "kimi-k2", providerID: "kimi-code-plan-global" },
        tokens: { input: 3, output: 2, reasoning: 1, cache: { read: 4, write: 0 } },
        time: { created, completed: created + 1 },
        content: [{ type: "text", text: "x".repeat(40_000) }],
      }),
    );
    insertV2.run(
      "msg_child",
      "ses_child",
      "assistant",
      1,
      created + 1,
      created + 1,
      JSON.stringify({
        type: "assistant",
        model: { id: "kimi-k2", providerID: "kimi-code-plan-cn" },
        tokens: { input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: created + 1, completed: created + 2 },
      }),
    );
    writer
      .prepare(
        `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "msg_legacy",
        "ses_legacy",
        created,
        created,
        JSON.stringify({
          role: "assistant",
          providerID: "openai",
          modelID: "gpt-5",
          tokens: { input: 999, output: 999, cache: { read: 0, write: 0 } },
          time: { created, completed: created + 1 },
        }),
      );
    writer.close();

    const { createV2TokenStorage } = await import("../src/lib/opencode-storage-v2.js");
    const {
      aggregateUsage,
      getSessionTokenSummary,
      getSessionTreeTokenSummary,
      resolveSessionTree,
    } = await import("../src/lib/quota-stats.js");
    const tokenStorage = createV2TokenStorage({ dbPath });

    const window = await aggregateUsage({ tokenStorage });
    expect(window.totals.messageCount).toBe(2);
    expect(window.totals.sessionCount).toBe(2);
    expect(window.byModel).toEqual([
      expect.objectContaining({
        key: { provider: "moonshotai", model: "kimi-k2" },
        costUsd: 16,
        messageCount: 2,
      }),
    ]);
    expect(window.bySession.map((row) => row.sessionID).sort()).toEqual(["ses_child", "ses_root"]);

    await expect(resolveSessionTree("ses_root", { tokenStorage })).resolves.toEqual([
      { sessionID: "ses_root", parentID: undefined, title: "Kimi Root", depth: 0 },
      { sessionID: "ses_child", parentID: "ses_root", title: "Kimi Child", depth: 1 },
    ]);

    await expect(getSessionTokenSummary("ses_root", { tokenStorage })).resolves.toEqual(
      expect.objectContaining({ sessionID: "ses_root", totalInput: 3, totalOutput: 2 }),
    );
    await expect(getSessionTreeTokenSummary("ses_root", { tokenStorage })).resolves.toEqual(
      expect.objectContaining({ sessionID: "ses_root", totalInput: 8, totalOutput: 3 }),
    );
  });
});
