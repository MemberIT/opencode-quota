import { existsSync } from "fs";
import { join } from "path";
import { getOpencodeRuntimeDirs } from "./opencode-runtime-paths.js";
import { openOpenCodeSqliteReadOnly, type SqliteConn } from "./opencode-sqlite.js";
import {
  type OpenCodeDbStats,
  type OpenCodeMessage,
  type OpenCodeSessionInfo,
  type OpenCodeTokenStorage,
  SessionNotFoundError,
} from "./opencode-storage.js";

export { SessionNotFoundError };

const SQLITE_MAX_MESSAGE_QUERY_ARGS = 900;

type ProjectedMessageRow = {
  id: string;
  session_id: string;
  time_created: number;
  provider_id: unknown;
  model_id: unknown;
  tokens_input: unknown;
  tokens_output: unknown;
  tokens_reasoning: unknown;
  tokens_cache_read: unknown;
  tokens_cache_write: unknown;
  cost: unknown;
  time_completed: unknown;
  agent: unknown;
  mode: unknown;
};

type SessionRow = {
  id: string;
  title: string | null;
  parent_id: string | null;
  time_created: number;
  time_updated: number;
};

function guardedJsonScalar(path: string): string {
  return `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`;
}

const PROJECTED_MESSAGE_COLUMNS = [
  "id",
  "session_id",
  "time_created",
  `${guardedJsonScalar("$.model.providerID")} AS provider_id`,
  `${guardedJsonScalar("$.model.id")} AS model_id`,
  `${guardedJsonScalar("$.tokens.input")} AS tokens_input`,
  `${guardedJsonScalar("$.tokens.output")} AS tokens_output`,
  `${guardedJsonScalar("$.tokens.reasoning")} AS tokens_reasoning`,
  `${guardedJsonScalar("$.tokens.cache.read")} AS tokens_cache_read`,
  `${guardedJsonScalar("$.tokens.cache.write")} AS tokens_cache_write`,
  `${guardedJsonScalar("$.cost")} AS cost`,
  `${guardedJsonScalar("$.time.completed")} AS time_completed`,
  `${guardedJsonScalar("$.agent")} AS agent`,
  `${guardedJsonScalar("$.mode")} AS mode`,
].join(", ");

function normalizeNumber(n: unknown): number | undefined {
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function normalizeString(s: unknown): string | undefined {
  return typeof s === "string" ? s : undefined;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function validateSessionIdOrThrow(sessionID: string): void {
  if (!sessionID.startsWith("ses_")) {
    throw new SessionNotFoundError(sessionID, "(invalid session ID format)");
  }
}

function normalizeSessionIdsOrThrow(sessionIDs: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const sessionID of sessionIDs) {
    validateSessionIdOrThrow(sessionID);
    if (seen.has(sessionID)) continue;
    seen.add(sessionID);
    unique.push(sessionID);
  }
  return unique;
}

function mapRowToOpenCodeMessage(row: ProjectedMessageRow): OpenCodeMessage | null {
  if (!row || typeof row !== "object") return null;
  if (typeof row.id !== "string" || typeof row.session_id !== "string") return null;
  if (typeof row.time_created !== "number") return null;

  const input = normalizeNumber(row.tokens_input);
  const output = normalizeNumber(row.tokens_output);
  const reasoning = normalizeNumber(row.tokens_reasoning);
  const cacheRead = normalizeNumber(row.tokens_cache_read);
  const cacheWrite = normalizeNumber(row.tokens_cache_write);
  const hasTokens = [input, output, reasoning, cacheRead, cacheWrite].some(
    (value) => value !== undefined,
  );

  return {
    id: row.id,
    sessionID: row.session_id,
    role: "assistant",
    providerID: normalizeString(row.provider_id),
    modelID: normalizeString(row.model_id),
    tokens: hasTokens
      ? {
          input: input ?? 0,
          output: output ?? 0,
          ...(reasoning === undefined ? {} : { reasoning }),
          cache: { read: cacheRead ?? 0, write: cacheWrite ?? 0 },
        }
      : undefined,
    cost: normalizeNumber(row.cost),
    time: {
      created: row.time_created,
      completed: normalizeNumber(row.time_completed),
    },
    agent: normalizeString(row.agent),
    mode: normalizeString(row.mode),
  };
}

function completedAt(message: OpenCodeMessage): number | null {
  const value = message.time?.completed;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

function compareMessageOrder(a: OpenCodeMessage, b: OpenCodeMessage): number {
  const aCreated = typeof a.time?.created === "number" ? a.time.created : Number.MAX_SAFE_INTEGER;
  const bCreated = typeof b.time?.created === "number" ? b.time.created : Number.MAX_SAFE_INTEGER;
  if (aCreated !== bCreated) return aCreated - bCreated;
  return a.id.localeCompare(b.id);
}

function compareCompletedMessageOrder(a: OpenCodeMessage, b: OpenCodeMessage): number {
  const aCompleted = completedAt(a) ?? Number.MAX_SAFE_INTEGER;
  const bCompleted = completedAt(b) ?? Number.MAX_SAFE_INTEGER;
  if (aCompleted !== bCompleted) return aCompleted - bCompleted;
  return a.id.localeCompare(b.id);
}

function hasTable(conn: SqliteConn, name: string): boolean {
  try {
    const row = conn.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
      [name],
    );
    return typeof row?.name === "string";
  } catch {
    return false;
  }
}

function hasV2Schema(conn: SqliteConn): boolean {
  return hasTable(conn, "session_v2") && hasTable(conn, "session_message");
}

async function hasJsonExtract(conn: SqliteConn): Promise<boolean> {
  try {
    const row = conn.get<{ r: string }>(
      "SELECT json_extract('{\"role\":\"assistant\"}', '$.role') as r",
    );
    return row?.r === "assistant";
  } catch {
    return false;
  }
}

function buildMessageQuery(params: {
  sessionID?: string;
  sessionIDs?: string[];
  sinceMs?: number;
  untilMs?: number;
}): { sql: string; args: unknown[] } {
  if (params.sessionID && params.sessionIDs?.length) {
    throw new Error("buildMessageQuery received both sessionID and sessionIDs");
  }

  const where: string[] = [`type = 'assistant'`];
  const args: unknown[] = [];

  if (params.sessionID) {
    where.push(`session_id = ?`);
    args.push(params.sessionID);
  } else if (params.sessionIDs) {
    if (params.sessionIDs.length === 0) {
      where.push(`1 = 0`);
    } else {
      where.push(`session_id IN (${params.sessionIDs.map(() => "?").join(", ")})`);
      args.push(...params.sessionIDs);
    }
  }

  if (typeof params.sinceMs === "number") {
    where.push(`time_created >= ?`);
    args.push(params.sinceMs);
  }
  if (typeof params.untilMs === "number") {
    where.push(`time_created <= ?`);
    args.push(params.untilMs);
  }

  return {
    sql:
      `SELECT ${PROJECTED_MESSAGE_COLUMNS} FROM "session_message"` +
      ` WHERE ${where.join(" AND ")}` +
      ` ORDER BY time_created ASC, id ASC`,
    args,
  };
}

function buildCompletedAssistantQuery(params: {
  completedSinceMs?: number;
  completedUntilMs?: number;
}): { sql: string; args: unknown[] } {
  const completedExpression = `CAST(${guardedJsonScalar("$.time.completed")} AS REAL)`;
  const where = [
    `type = 'assistant'`,
    `json_type(data, '$.time.completed') IN ('integer', 'real')`,
    `${completedExpression} > 0`,
  ];
  const args: unknown[] = [];

  if (typeof params.completedSinceMs === "number") {
    where.push(`${completedExpression} >= ?`);
    args.push(params.completedSinceMs);
  }
  if (typeof params.completedUntilMs === "number") {
    where.push(`${completedExpression} <= ?`);
    args.push(params.completedUntilMs);
  }

  return {
    sql:
      `SELECT ${PROJECTED_MESSAGE_COLUMNS} FROM "session_message"` +
      ` WHERE ${where.join(" AND ")}` +
      ` ORDER BY ${completedExpression} ASC, id ASC`,
    args,
  };
}

function emptyStats(dbPath: string, status: OpenCodeDbStats["status"]): OpenCodeDbStats {
  return {
    dbPath,
    sessionCount: 0,
    messageCount: 0,
    assistantMessageCount: 0,
    status,
  };
}

export function resolveV2OpenCodeDbPath(params?: {
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string {
  const explicitPath = params?.dbPath?.trim();
  if (explicitPath) return explicitPath;

  const env = params?.env ?? process.env;
  const configuredPath = env.OPENCODE_DB?.trim();
  if (configuredPath) return configuredPath;

  return join(getOpencodeRuntimeDirs({ env, homeDir: params?.homeDir }).dataDir, "opencode.db");
}

export function createV2TokenStorage(params?: { dbPath?: string }): OpenCodeTokenStorage {
  const resolvePath = (): string => resolveV2OpenCodeDbPath({ dbPath: params?.dbPath });

  async function withConnection<T>(
    onMissingDb: (dbPath: string) => T | Promise<T>,
    onMissingSchema: (dbPath: string, conn: SqliteConn) => T | Promise<T>,
    run: (conn: SqliteConn, dbPath: string) => T | Promise<T>,
  ): Promise<T> {
    const dbPath = resolvePath();
    if (!dbPath || !existsSync(dbPath)) {
      return onMissingDb(dbPath);
    }

    const conn = await openOpenCodeSqliteReadOnly(dbPath);

    try {
      if (!hasV2Schema(conn)) {
        return await onMissingSchema(dbPath, conn);
      }
      return await run(conn, dbPath);
    } finally {
      conn.close();
    }
  }

  return {
    getDbPath: resolvePath,

    async getDbStats(): Promise<OpenCodeDbStats> {
      try {
        return await withConnection(
          (dbPath) => emptyStats(dbPath, "missing_db"),
          (dbPath) => emptyStats(dbPath, "missing_schema"),
          (conn, dbPath) => {
            const sessionRow = conn.get<{ c: number }>(`SELECT count(*) as c FROM "session_v2"`);
            const messageRow = conn.get<{ c: number }>(
              `SELECT count(*) as c FROM "session_message"`,
            );
            const assistantRow = conn.get<{ c: number }>(
              `SELECT count(*) as c FROM "session_message" WHERE type = 'assistant'`,
            );
            return {
              dbPath,
              sessionCount: typeof sessionRow?.c === "number" ? sessionRow.c : 0,
              messageCount: typeof messageRow?.c === "number" ? messageRow.c : 0,
              assistantMessageCount: typeof assistantRow?.c === "number" ? assistantRow.c : 0,
              status: "ok",
            };
          },
        );
      } catch {
        return emptyStats(resolvePath(), "unreadable");
      }
    },

    async *iterAssistantMessageBatches(params: {
      sinceMs?: number;
      untilMs?: number;
      sessionID?: string;
      sessionIDs?: readonly string[];
    }): AsyncIterable<readonly OpenCodeMessage[]> {
      const dbPath = resolvePath();
      if (!dbPath || !existsSync(dbPath)) return;

      const conn = await openOpenCodeSqliteReadOnly(dbPath);

      try {
        if (!hasV2Schema(conn) || !(await hasJsonExtract(conn))) return;
        const { sessionIDs, ...queryParams } = params;
        const query = buildMessageQuery({
          ...queryParams,
          ...(sessionIDs ? { sessionIDs: [...sessionIDs] } : {}),
        });
        const batchSize = 250;
        let offset = 0;
        while (true) {
          const rows = conn.all<ProjectedMessageRow>(`${query.sql} LIMIT ? OFFSET ?`, [
            ...query.args,
            batchSize,
            offset,
          ]);
          if (rows.length === 0) return;
          const messages = rows.flatMap((row) => {
            const message = mapRowToOpenCodeMessage(row);
            return message ? [message] : [];
          });
          if (messages.length > 0) yield messages;
          if (rows.length < batchSize) return;
          offset += rows.length;
        }
      } finally {
        conn.close();
      }
    },

    async iterAssistantMessages(params: {
      sinceMs?: number;
      untilMs?: number;
    }): Promise<OpenCodeMessage[]> {
      try {
        return await withConnection(
          () => [],
          () => [],
          async (conn) => {
            if (!(await hasJsonExtract(conn))) return [];
            const query = buildMessageQuery(params);
            return conn.all<ProjectedMessageRow>(query.sql, query.args).flatMap((row) => {
              const message = mapRowToOpenCodeMessage(row);
              return message ? [message] : [];
            });
          },
        );
      } catch {
        return [];
      }
    },

    async iterCompletedAssistantMessages(params: {
      completedSinceMs?: number;
      completedUntilMs?: number;
    }): Promise<OpenCodeMessage[]> {
      try {
        return await withConnection(
          () => [],
          () => [],
          async (conn) => {
            if (!(await hasJsonExtract(conn))) return [];
            const query = buildCompletedAssistantQuery(params);
            return conn
              .all<ProjectedMessageRow>(query.sql, query.args)
              .flatMap((row) => {
                const message = mapRowToOpenCodeMessage(row);
                return message && completedAt(message) !== null ? [message] : [];
              })
              .sort(compareCompletedMessageOrder);
          },
        );
      } catch {
        return [];
      }
    },

    async iterAssistantMessagesForSession(params: {
      sessionID: string;
      sinceMs?: number;
      untilMs?: number;
    }): Promise<OpenCodeMessage[]> {
      validateSessionIdOrThrow(params.sessionID);
      return withConnection(
        (path) => {
          throw new SessionNotFoundError(params.sessionID, path);
        },
        (path) => {
          throw new SessionNotFoundError(params.sessionID, path);
        },
        async (conn, path) => {
          const exists = conn.get<{ ok: number }>(
            `SELECT 1 as ok FROM "session_v2" WHERE id = ? LIMIT 1`,
            [params.sessionID],
          );
          if (!exists) {
            throw new SessionNotFoundError(params.sessionID, path);
          }
          if (!(await hasJsonExtract(conn))) return [];
          const query = buildMessageQuery(params);
          return conn.all<ProjectedMessageRow>(query.sql, query.args).flatMap((row) => {
            const message = mapRowToOpenCodeMessage(row);
            return message ? [message] : [];
          });
        },
      );
    },

    async iterAssistantMessagesForSessions(params: {
      sessionIDs: readonly string[];
      sinceMs?: number;
      untilMs?: number;
    }): Promise<OpenCodeMessage[]> {
      const sessionIDs = normalizeSessionIdsOrThrow(params.sessionIDs);
      if (sessionIDs.length === 0) return [];
      try {
        return await withConnection(
          (path) => {
            throw new SessionNotFoundError(sessionIDs[0]!, path);
          },
          () => [],
          async (conn) => {
            if (!(await hasJsonExtract(conn))) return [];
            const reservedArgs =
              (typeof params.sinceMs === "number" ? 1 : 0) +
              (typeof params.untilMs === "number" ? 1 : 0);
            const maxSessionIdsPerQuery = Math.max(1, SQLITE_MAX_MESSAGE_QUERY_ARGS - reservedArgs);
            const messages: OpenCodeMessage[] = [];
            for (const sessionIdChunk of chunkArray(sessionIDs, maxSessionIdsPerQuery)) {
              const query = buildMessageQuery({
                sessionIDs: sessionIdChunk,
                sinceMs: params.sinceMs,
                untilMs: params.untilMs,
              });
              for (const row of conn.all<ProjectedMessageRow>(query.sql, query.args)) {
                const message = mapRowToOpenCodeMessage(row);
                if (message) messages.push(message);
              }
            }
            messages.sort(compareMessageOrder);
            return messages;
          },
        );
      } catch (error) {
        if (error instanceof SessionNotFoundError) throw error;
        return [];
      }
    },

    async readAllSessionsIndex(): Promise<Record<string, OpenCodeSessionInfo>> {
      try {
        return await withConnection(
          () => ({}),
          () => ({}),
          (conn) => {
            const rows = conn.all<SessionRow>(
              `SELECT id, title, parent_id, time_created, time_updated FROM "session_v2" ORDER BY time_created ASC, id ASC`,
            );
            const idx: Record<string, OpenCodeSessionInfo> = {};
            for (const row of rows) {
              if (!row || typeof row.id !== "string" || !row.id.startsWith("ses_")) continue;
              idx[row.id] = {
                id: row.id,
                title: typeof row.title === "string" && row.title.trim() ? row.title : undefined,
                parentID: typeof row.parent_id === "string" ? row.parent_id : undefined,
                time: {
                  created: typeof row.time_created === "number" ? row.time_created : undefined,
                  updated: typeof row.time_updated === "number" ? row.time_updated : undefined,
                },
              };
            }
            return idx;
          },
        );
      } catch {
        return {};
      }
    },
  };
}
