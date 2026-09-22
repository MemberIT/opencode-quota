import { access, readdir, readFile, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deriveCredentialSnapshotIdentity } from "../src/lib/credential-source.js";
import type { QuotaProvider, QuotaProviderContext } from "../src/lib/entries.js";
import { __resetQuotaStateForTests, fetchQuotaProviderResult } from "../src/lib/quota-state.js";

type ResolvedCredential = {
  sourceId: string;
  label: string;
  providerId: string;
  origin: "native-integration";
  material: { type: "api-key"; apiKey: string } | { type: "invalid"; error: string };
};

type CredentialSource = {
  resolve: (providerId: string) => Promise<readonly ResolvedCredential[]>;
};

const TEST_RUNTIME_ROOT = "/tmp/opencode-quota-state-credentials-tests";
const POSIX_IDENTITY_STORAGE = process.platform !== "win32" && typeof process.getuid === "function";
const TEST_ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirCandidates: () => ({
    dataDirs: [`${TEST_RUNTIME_ROOT}/data`],
    configDirs: [`${TEST_RUNTIME_ROOT}/config`],
    cacheDirs: [`${TEST_RUNTIME_ROOT}/cache`],
    stateDirs: [`${TEST_RUNTIME_ROOT}/state`],
  }),
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${TEST_RUNTIME_ROOT}/data`,
    configDir: `${TEST_RUNTIME_ROOT}/config`,
    cacheDir: `${TEST_RUNTIME_ROOT}/cache`,
    stateDir: `${TEST_RUNTIME_ROOT}/state`,
  }),
}));

function apiKeyCredential(params: { sourceId: string; apiKey: string }): ResolvedCredential {
  return {
    sourceId: params.sourceId,
    label: "Work",
    providerId: "kimi-code-plan-cn",
    origin: "native-integration",
    material: { type: "api-key", apiKey: params.apiKey },
  };
}

function createTestContext(credentialSource: CredentialSource): QuotaProviderContext {
  return {
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: {} }),
      },
    },
    resolveRuntimeProviderIds: async () => new Set<string>(),
    config: {
      googleModels: [],
      cursorPlan: "none",
      enabledProviders: "auto",
    },
    credentialSource,
  } as unknown as QuotaProviderContext;
}

describe("quota-state credential snapshots", () => {
  beforeEach(async () => {
    __resetQuotaStateForTests();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  afterEach(async () => {
    __resetQuotaStateForTests();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  it("changes the opaque cache identity when an invalid account joins a valid snapshot", async () => {
    const valid = [apiKeyCredential({ sourceId: "opaque-a", apiKey: "sk-account-one" })];
    const partial = [
      ...valid,
      {
        sourceId: "opaque-invalid-b",
        label: "Unavailable account",
        providerId: "kimi-code-plan-cn",
        origin: "native-integration" as const,
        material: { type: "invalid" as const, error: "Credential unavailable" },
      },
    ];

    const validIdentity = await deriveCredentialSnapshotIdentity("kimi-code-plan-cn", valid);
    const partialIdentity = await deriveCredentialSnapshotIdentity("kimi-code-plan-cn", partial);

    if (!POSIX_IDENTITY_STORAGE) {
      expect(validIdentity).toBeNull();
      expect(partialIdentity).toBeNull();
      return;
    }
    expect(validIdentity).not.toBeNull();
    expect(partialIdentity).not.toBe(validIdentity);
  });

  it("resolves one credential snapshot per fetch and reuses it for identity and query", async () => {
    const first = [apiKeyCredential({ sourceId: "opaque-a", apiKey: "sk-account-one" })];
    const rotated = [apiKeyCredential({ sourceId: "opaque-b", apiKey: "sk-account-two" })];
    let resolveCount = 0;
    const credentialSource: CredentialSource = {
      resolve: vi.fn(async () => {
        resolveCount += 1;
        return resolveCount === 1 ? first : rotated;
      }),
    };

    const provider = {
      id: "kimi-code-plan-cn",
      isAvailable: vi.fn(),
      cachePolicy: {
        kind: "resolved-auth" as const,
        resolveIdentity: async (
          _ctx: QuotaProviderContext,
          cacheContext: { credentialSnapshot?: readonly ResolvedCredential[] },
        ) => cacheContext.credentialSnapshot?.[0]?.sourceId ?? null,
      },
      fetch: vi.fn(
        async (
          _ctx: QuotaProviderContext,
          cacheContext?: { credentialSnapshot?: readonly ResolvedCredential[] },
        ) => {
          const snapshot = cacheContext?.credentialSnapshot?.[0];
          return {
            attempted: true,
            entries: [
              {
                accounting: TEST_ACCOUNTING,
                name: snapshot?.label ?? "missing",
                percentRemaining: snapshot?.sourceId === "opaque-a" ? 80 : 20,
              },
            ],
            errors: [],
          };
        },
      ),
    } as unknown as QuotaProvider;

    const ctx = createTestContext(credentialSource);
    const firstResult = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(firstResult.entries[0]).toMatchObject({ name: "Work", percentRemaining: 80 });
    expect(JSON.stringify(firstResult)).not.toContain("sk-account-one");
    expect(JSON.stringify(firstResult)).not.toContain("sk-account-two");
    expect(credentialSource.resolve).toHaveBeenCalledTimes(1);
  });

  it("misses cache after the injected credentials rotate", async () => {
    let current = [apiKeyCredential({ sourceId: "opaque-a", apiKey: "sk-account-one" })];
    const credentialSource: CredentialSource = {
      resolve: vi.fn(async () => current),
    };
    const provider = {
      id: "kimi-code-plan-cn",
      isAvailable: vi.fn(),
      cachePolicy: {
        kind: "resolved-auth" as const,
        resolveIdentity: async (
          _ctx: QuotaProviderContext,
          cacheContext: { credentialSnapshot?: readonly ResolvedCredential[] },
        ) => cacheContext.credentialSnapshot?.[0]?.sourceId ?? null,
      },
      fetch: vi.fn(
        async (
          _ctx: QuotaProviderContext,
          cacheContext?: { credentialSnapshot?: readonly ResolvedCredential[] },
        ) => ({
          attempted: true,
          entries: [
            {
              accounting: TEST_ACCOUNTING,
              name: "Kimi Code (CN)",
              percentRemaining:
                cacheContext?.credentialSnapshot?.[0]?.sourceId === "opaque-a" ? 70 : 30,
            },
          ],
          errors: [],
        }),
      ),
    } as unknown as QuotaProvider;

    const ctx = createTestContext(credentialSource);
    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    current = [apiKeyCredential({ sourceId: "opaque-b", apiKey: "sk-account-two" })];
    const rotated = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]).toMatchObject({ percentRemaining: 70 });
    expect(cached.entries[0]).toMatchObject({ percentRemaining: 70 });
    expect(rotated.entries[0]).toMatchObject({ percentRemaining: 30 });
    expect(provider.fetch).toHaveBeenCalledTimes(POSIX_IDENTITY_STORAGE ? 2 : 3);
  });

  it("isolates cache files by opaque sourceId and never writes secrets", async () => {
    let current: ResolvedCredential[] = [
      apiKeyCredential({ sourceId: "opaque-a", apiKey: "sk-account-one" }),
    ];
    const credentialSource: CredentialSource = {
      resolve: async () => current,
    };
    const provider = {
      id: "kimi-code-plan-cn",
      isAvailable: vi.fn(),
      cachePolicy: {
        kind: "resolved-auth" as const,
        resolveIdentity: async (
          _ctx: QuotaProviderContext,
          cacheContext: { credentialSnapshot?: readonly ResolvedCredential[] },
        ) => cacheContext.credentialSnapshot?.[0]?.sourceId ?? null,
      },
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: "Kimi Code (CN)",
            percentRemaining: current[0]?.sourceId === "opaque-a" ? 70 : 30,
          },
        ],
        errors: [],
      })),
    } as unknown as QuotaProvider;

    const ctx = createTestContext(credentialSource);
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    current = [apiKeyCredential({ sourceId: "opaque-b", apiKey: "sk-account-two" })];
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    if (!POSIX_IDENTITY_STORAGE) return;

    const cacheDir = `${TEST_RUNTIME_ROOT}/cache/quota-provider-state`;
    await expect(access(cacheDir)).resolves.toBeUndefined();
    const cacheFiles = await readdir(cacheDir);
    expect(cacheFiles.length).toBeGreaterThanOrEqual(2);
    const persisted = (
      await Promise.all(cacheFiles.map((file) => readFile(`${cacheDir}/${file}`, "utf8")))
    ).join("\n");
    expect(persisted).not.toContain("sk-account-one");
    expect(persisted).not.toContain("sk-account-two");
    expect(cacheFiles.join("\n")).not.toContain("sk-account-one");
    expect(cacheFiles.join("\n")).not.toContain("sk-account-two");
  });
});
