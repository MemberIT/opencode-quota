import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
    workspace_id TEXT,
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
    model TEXT,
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
`;

const LEGACY_SCHEMA_SQL = `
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

function assistantData(params: {
  providerID: string;
  modelID: string;
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  created: number;
  completed?: number;
  extraPayload?: string;
}): string {
  return JSON.stringify({
    type: "assistant",
    agent: "build",
    model: { id: params.modelID, providerID: params.providerID },
    tokens: {
      input: params.input,
      output: params.output,
      reasoning: params.reasoning ?? 0,
      cache: { read: params.cacheRead ?? 0, write: params.cacheWrite ?? 0 },
    },
    cost: 0.01,
    time: {
      created: params.created,
      ...(params.completed === undefined ? {} : { completed: params.completed }),
    },
    content: [{ type: "text", text: params.extraPayload ?? "x".repeat(50_000) }],
  });
}

describe("V2 OpenCode token storage", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createDb(sql: string): Promise<string> {
    const sqlite = await importNodeSqlite();
    if (!sqlite) return "";
    const dir = await mkdtemp(join(tmpdir(), "opencode-v2-storage-"));
    dirs.push(dir);
    const dbPath = join(dir, "opencode.db");
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(sql);
    writer.close();
    return dbPath;
  }

  it("reads assistant tokens from session_v2/session_message and ignores migrated legacy session/message rows", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 storage fixture because node:sqlite is unavailable.");
      return;
    }

    const created = Date.parse("2026-09-22T10:00:00.000Z");
    const dbPath = await createDb(V2_SCHEMA_SQL + LEGACY_SCHEMA_SQL);
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(`
      INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES ('ses_v2', 'prj_1', 'v2', '/tmp', 'V2 Session', '2.0.12', ${created}, ${created});
      INSERT INTO session (id, title, time_created, time_updated)
      VALUES ('ses_legacy', 'Legacy Session', ${created}, ${created});
    `);
    writer
      .prepare(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "msg_v2",
        "ses_v2",
        "assistant",
        1,
        created,
        created,
        assistantData({
          providerID: "kimi-code-plan-global",
          modelID: "kimi-k2",
          input: 11,
          output: 7,
          reasoning: 3,
          cacheRead: 5,
          created,
          completed: created + 10,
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
          tokens: { input: 999, output: 999, cache: { read: 999, write: 0 } },
          time: { created, completed: created + 10 },
        }),
      );
    writer.close();

    const { createV2TokenStorage } = await import("../src/lib/opencode-storage-v2.js");
    const storage = createV2TokenStorage({ dbPath });
    const messages = await storage.iterAssistantMessages({});
    const sessions = await storage.readAllSessionsIndex();
    const stats = await storage.getDbStats();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        id: "msg_v2",
        sessionID: "ses_v2",
        role: "assistant",
        providerID: "kimi-code-plan-global",
        modelID: "kimi-k2",
        tokens: {
          input: 11,
          output: 7,
          reasoning: 3,
          cache: { read: 5, write: 0 },
        },
      }),
    );
    expect(messages[0]).not.toHaveProperty("content");
    expect(JSON.stringify(messages[0])).not.toContain("x".repeat(80));
    expect(JSON.stringify(messages[0]!).length).toBeLessThan(2_000);
    expect(Object.keys(sessions)).toEqual(["ses_v2"]);
    expect(stats).toEqual(
      expect.objectContaining({
        dbPath,
        sessionCount: 1,
        messageCount: 1,
        assistantMessageCount: 1,
        status: "ok",
      }),
    );
  });

  it("filters token windows, current session, session trees, and completion-time rows on V2 schema", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 window/session/tree fixture because node:sqlite is unavailable.");
      return;
    }

    const t0 = Date.parse("2026-09-01T00:00:00.000Z");
    const t1 = Date.parse("2026-09-22T08:00:00.000Z");
    const t2 = Date.parse("2026-09-22T12:00:00.000Z");
    const dbPath = await createDb(V2_SCHEMA_SQL);
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(`
      INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
      VALUES
        ('ses_root', 'prj_1', NULL, 'root', '/tmp', 'Root', '2.0.12', ${t0}, ${t0}),
        ('ses_child', 'prj_1', 'ses_root', 'child', '/tmp', 'Child', '2.0.12', ${t1}, ${t1});
    `);
    const insert = writer.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      "msg_old",
      "ses_root",
      "assistant",
      1,
      t0,
      t0,
      assistantData({
        providerID: "openai",
        modelID: "gpt-5",
        input: 1,
        output: 1,
        created: t0,
        completed: t0 + 1,
      }),
    );
    insert.run(
      "msg_window",
      "ses_root",
      "assistant",
      2,
      t1,
      t1,
      assistantData({
        providerID: "openai",
        modelID: "gpt-5",
        input: 2,
        output: 2,
        created: t1,
        completed: t1 + 1,
      }),
    );
    insert.run(
      "msg_cross_cutoff",
      "ses_child",
      "assistant",
      1,
      t0,
      t2,
      assistantData({
        providerID: "openai",
        modelID: "gpt-5",
        input: 4,
        output: 4,
        created: t0,
        completed: t2,
      }),
    );
    insert.run(
      "msg_user",
      "ses_root",
      "user",
      3,
      t1,
      t1,
      JSON.stringify({ type: "user", text: "hi", time: { created: t1 } }),
    );
    insert.run(
      "msg_unfinished",
      "ses_root",
      "assistant",
      4,
      t1,
      t1,
      assistantData({
        providerID: "openai",
        modelID: "gpt-5",
        input: 8,
        output: 8,
        created: t1,
      }),
    );
    writer.close();

    const { createV2TokenStorage } = await import("../src/lib/opencode-storage-v2.js");
    const storage = createV2TokenStorage({ dbPath });

    const windowMessages = await storage.iterAssistantMessages({ sinceMs: t1, untilMs: t2 });
    expect(windowMessages.map((message) => message.id).sort()).toEqual(
      ["msg_unfinished", "msg_window"].sort(),
    );

    const sessionMessages = await storage.iterAssistantMessagesForSession({
      sessionID: "ses_child",
    });
    expect(sessionMessages.map((message) => message.id)).toEqual(["msg_cross_cutoff"]);

    const treeMessages = await storage.iterAssistantMessagesForSessions({
      sessionIDs: ["ses_root", "ses_child"],
    });
    expect(treeMessages.map((message) => message.id).sort()).toEqual(
      ["msg_cross_cutoff", "msg_old", "msg_unfinished", "msg_window"].sort(),
    );

    const completed = await storage.iterCompletedAssistantMessages({
      completedSinceMs: t1,
      completedUntilMs: t2,
    });
    expect(completed.map((message) => message.id)).toEqual(["msg_window", "msg_cross_cutoff"]);

    const sessions = await storage.readAllSessionsIndex();
    expect(sessions.ses_child?.parentID).toBe("ses_root");
    expect(sessions.ses_root?.title).toBe("Root");
  });

  it("streams all-history assistant rows through bounded batches", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 batch fixture because node:sqlite is unavailable.");
      return;
    }

    const created = Date.parse("2026-09-22T12:00:00.000Z");
    const dbPath = await createDb(V2_SCHEMA_SQL);
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(`
      INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES ('ses_batch', 'prj_1', 'batch', '/tmp', 'Batch', '2.0.12', ${created}, ${created});
    `);
    const insert = writer.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 251; index += 1) {
      insert.run(
        `msg_batch_${String(index).padStart(3, "0")}`,
        "ses_batch",
        "assistant",
        index,
        created + index,
        created + index,
        assistantData({
          providerID: "openai",
          modelID: "gpt-5",
          input: 1,
          output: 1,
          created: created + index,
          completed: created + index,
        }),
      );
    }
    writer.close();

    const { createV2TokenStorage } = await import("../src/lib/opencode-storage-v2.js");
    const storage = createV2TokenStorage({ dbPath });
    const batches: number[] = [];
    for await (const batch of storage.iterAssistantMessageBatches!({})) {
      batches.push(batch.length);
    }

    expect(batches).toEqual([250, 1]);
  });

  it("degrades missing database and missing V2 schema without throwing on window reads", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 graceful-error fixture because node:sqlite is unavailable.");
      return;
    }

    const { createV2TokenStorage, SessionNotFoundError } = await import(
      "../src/lib/opencode-storage-v2.js"
    );

    const missing = createV2TokenStorage({ dbPath: join(tmpdir(), "no-such-opencode.db") });
    await expect(missing.iterAssistantMessages({})).resolves.toEqual([]);
    await expect(missing.iterCompletedAssistantMessages({})).resolves.toEqual([]);
    await expect(missing.readAllSessionsIndex()).resolves.toEqual({});
    await expect(missing.getDbStats()).resolves.toEqual(
      expect.objectContaining({
        sessionCount: 0,
        messageCount: 0,
        assistantMessageCount: 0,
        status: "missing_db",
      }),
    );
    await expect(
      missing.iterAssistantMessagesForSession({ sessionID: "ses_missing" }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);

    const unreadablePath = await mkdtemp(join(tmpdir(), "opencode-v2-unreadable-"));
    dirs.push(unreadablePath);
    const unreadable = createV2TokenStorage({ dbPath: unreadablePath });
    await expect(unreadable.getDbStats()).resolves.toEqual(
      expect.objectContaining({
        dbPath: unreadablePath,
        status: "unreadable",
      }),
    );

    const schemaPath = await createDb(
      `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
    );
    const unknownSchema = createV2TokenStorage({ dbPath: schemaPath });
    await expect(unknownSchema.iterAssistantMessages({})).resolves.toEqual([]);
    await expect(unknownSchema.readAllSessionsIndex()).resolves.toEqual({});
    await expect(unknownSchema.getDbStats()).resolves.toEqual(
      expect.objectContaining({
        dbPath: schemaPath,
        sessionCount: 0,
        messageCount: 0,
        assistantMessageCount: 0,
        status: "missing_schema",
      }),
    );
  });
});
