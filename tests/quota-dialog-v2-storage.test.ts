import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  setPricingSnapshotAutoRefresh: vi.fn(),
  setPricingSnapshotSelection: vi.fn(),
  maybeRefreshPricingSnapshot: vi.fn(),
  resolveQuotaRuntimeContext: vi.fn(),
}));

vi.mock("../src/lib/modelsdev-pricing.js", () => ({
  getPricingSnapshotMeta: vi.fn(() => ({ source: "bundled", generatedAt: 0, units: "USD" })),
  getPricingSnapshotSource: vi.fn(() => "bundled"),
  getRuntimePricingRefreshStatePath: vi.fn(() => "/tmp/refresh.json"),
  getRuntimePricingSnapshotPath: vi.fn(() => "/tmp/pricing.json"),
  maybeRefreshPricingSnapshot: mocks.maybeRefreshPricingSnapshot,
  setPricingSnapshotAutoRefresh: mocks.setPricingSnapshotAutoRefresh,
  setPricingSnapshotSelection: mocks.setPricingSnapshotSelection,
}));

vi.mock("../src/lib/quota-runtime-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/quota-runtime-context.js")>();
  return { ...actual, resolveQuotaRuntimeContext: mocks.resolveQuotaRuntimeContext };
});

async function importNodeSqlite(): Promise<typeof import("node:sqlite") | null> {
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  }
}

describe("V2 token command storage diagnostics", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("reports an unavailable token history instead of presenting a missing V2 schema as zero usage", async () => {
    const sqlite = await importNodeSqlite();
    if (!sqlite) {
      console.warn("Skipping V2 command diagnostic fixture because node:sqlite is unavailable.");
      return;
    }

    const dir = await mkdtemp(join(tmpdir(), "opencode-v2-command-"));
    dirs.push(dir);
    const dbPath = join(dir, "opencode.db");
    const writer = new sqlite.DatabaseSync(dbPath);
    writer.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    writer.close();

    const { createV2TokenStorage } = await import("../src/lib/opencode-storage-v2.js");
    const tokenStorage = createV2TokenStorage({ dbPath });
    mocks.resolveQuotaRuntimeContext.mockResolvedValue({
      client: {},
      roots: { workspaceRoot: process.cwd(), configRoot: process.cwd() },
      config: {
        enabled: true,
        pricingSnapshot: { autoRefresh: false, source: "bundled" },
      },
      configMeta: {
        source: "files",
        paths: [],
        globalConfigPaths: [],
        workspaceConfigPaths: [],
        settingSources: {},
        configIssues: [],
      },
      providers: [],
      resolveRuntimeProviderIds: vi.fn(),
      session: {},
      tokenStorage,
    });

    const { buildQuotaDialogCommandOutput } = await import("../src/lib/quota-dialog-commands.js");
    const result = await buildQuotaDialogCommandOutput({
      command: "tokens_all",
      client: {} as never,
      roots: {
        workspaceRoot: process.cwd(),
        configRoot: process.cwd(),
        fallbackDirectory: process.cwd(),
      },
      tokenStorage,
    });

    expect(result).toEqual(
      expect.objectContaining({
        state: "output",
        output: expect.stringContaining("storage_status: missing_schema"),
      }),
    );
    expect(result.state === "output" && result.output).toContain(dbPath);
  });
});
