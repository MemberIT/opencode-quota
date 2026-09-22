import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedAuthIdentity } from "../src/lib/resolved-auth-identity.js";

const TEST_RUNTIME_ROOT = "/tmp/opencode-quota-cache-policy-credentials-tests";
const POSIX_IDENTITY_STORAGE = process.platform !== "win32" && typeof process.getuid === "function";
const copilotMocks = vi.hoisted(() => ({
  resolveCopilotAuthIdentity: vi.fn(),
}));
const zenMocks = vi.hoisted(() => ({
  resolveOpenCodeZenConfigCached: vi.fn(),
}));

vi.mock("../src/lib/copilot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/copilot.js")>()),
  resolveCopilotAuthIdentity: copilotMocks.resolveCopilotAuthIdentity,
}));

vi.mock("../src/lib/opencode-zen-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/opencode-zen-config.js")>()),
  resolveOpenCodeZenConfigCached: zenMocks.resolveOpenCodeZenConfigCached,
}));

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

import type { QuotaProvider, QuotaProviderContext } from "../src/lib/entries.js";
import { __resetQuotaStateForTests, fetchQuotaProviderResult } from "../src/lib/quota-state.js";
import { PROVIDER_CACHE_POLICIES } from "../src/providers/cache-policies.js";

const LOCAL_COPILOT_IDENTITY = "rai1_v1_copilot" as ResolvedAuthIdentity;

function createContext(
  credentialSource: QuotaProviderContext["credentialSource"] = {
    resolve: async () => [],
  },
): QuotaProviderContext {
  return {
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
      },
    },
    resolveRuntimeProviderIds: async () => new Set<string>(),
    credentialSource,
    config: {
      googleModels: [],
      cursorPlan: "none",
      enabledProviders: "auto",
    },
  } as unknown as QuotaProviderContext;
}

describe("local-if-empty provider cache identity", () => {
  beforeEach(async () => {
    __resetQuotaStateForTests();
    copilotMocks.resolveCopilotAuthIdentity.mockReset().mockResolvedValue(LOCAL_COPILOT_IDENTITY);
    zenMocks.resolveOpenCodeZenConfigCached.mockReset();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  afterEach(async () => {
    __resetQuotaStateForTests();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  it("uses the V1 principal and reuses the local quota result when native connections are empty", async () => {
    const provider = {
      id: "copilot",
      isAvailable: vi.fn(),
      cachePolicy: PROVIDER_CACHE_POLICIES.copilot,
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: {
              resultType: "quota" as const,
              acquisitionMethod: "remote_api" as const,
              ownership: "maintained" as const,
              authority: "provider_reported" as const,
            },
            name: "Copilot local account",
            percentRemaining: 75,
          },
        ],
        errors: [],
      })),
    } as unknown as QuotaProvider;
    const ctx = createContext();

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]).toMatchObject({ name: "Copilot local account", percentRemaining: 75 });
    expect(cached.entries[0]).toMatchObject({
      name: "Copilot local account",
      percentRemaining: 75,
    });
    expect(copilotMocks.resolveCopilotAuthIdentity).toHaveBeenCalled();
    expect(provider.fetch).toHaveBeenCalledTimes(POSIX_IDENTITY_STORAGE ? 1 : 2);
  });

  it("uses the changing local Zen principal instead of an unrelated native credential", async () => {
    let workspaceId = "local-workspace-a";
    zenMocks.resolveOpenCodeZenConfigCached.mockImplementation(async () => ({
      state: "configured",
      source: "local config",
      config: { workspaceId, authCookie: "local-cookie" },
    }));
    const credentialSource = {
      resolve: vi.fn(async () => [
        {
          sourceId: "native-opencode-key",
          label: "Unrelated native key",
          providerId: "opencode",
          origin: "native-integration" as const,
          material: { type: "api-key" as const, apiKey: "native-secret" },
        },
      ]),
    };
    const provider = {
      id: "opencode",
      isAvailable: vi.fn(),
      cachePolicy: PROVIDER_CACHE_POLICIES.opencode,
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: {
              resultType: "quota" as const,
              acquisitionMethod: "remote_api" as const,
              ownership: "maintained" as const,
              authority: "provider_reported" as const,
            },
            name: "OpenCode Zen local account",
            percentRemaining: workspaceId.endsWith("a") ? 80 : 20,
          },
        ],
        errors: [],
      })),
    } as unknown as QuotaProvider;
    const ctx = createContext(credentialSource);

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    workspaceId = "local-workspace-b";
    const rotated = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]).toMatchObject({ percentRemaining: 80 });
    expect(cached.entries[0]).toMatchObject({ percentRemaining: 80 });
    expect(rotated.entries[0]).toMatchObject({ percentRemaining: 20 });
    expect(credentialSource.resolve).not.toHaveBeenCalled();
    expect(provider.fetch).toHaveBeenCalledTimes(POSIX_IDENTITY_STORAGE ? 2 : 3);
  });

  it("keeps the configured remote custom-provider cache identity when an unrelated native source is present", async () => {
    const previousKey = process.env.CUSTOM_QUOTA_CACHE_KEY;
    process.env.CUSTOM_QUOTA_CACHE_KEY = "custom-v1-key";
    try {
      const credentialSource = {
        resolve: vi.fn(async () => [
          {
            sourceId: "unrelated-native-key",
            label: "Unrelated",
            providerId: "quota-providers",
            origin: "native-integration" as const,
            material: { type: "api-key" as const, apiKey: "native-secret" },
          },
        ]),
      };
      const provider = {
        id: "quota-providers",
        isAvailable: vi.fn(),
        cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
        fetch: vi.fn(async () => ({
          attempted: true,
          entries: [
            {
              accounting: {
                resultType: "quota" as const,
                acquisitionMethod: "remote_api" as const,
                ownership: "user_configured" as const,
                authority: "provider_reported" as const,
              },
              name: "Custom provider remote quota",
              percentRemaining: 65,
            },
          ],
          errors: [],
        })),
      } as unknown as QuotaProvider;
      const ctx = {
        ...createContext(credentialSource),
        resolveRuntimeProviderIds: async () => new Set(["custom-vendor"]),
        config: {
          googleModels: [],
          cursorPlan: "none",
          enabledProviders: "auto" as const,
          quotaProviders: [
            {
              id: "custom-remote",
              providerId: "custom-vendor",
              label: "Custom remote",
              mode: "remote-api" as const,
              modelIds: ["custom-vendor/model"],
              url: "https://quota.example.test",
              format: "quota-v1" as const,
              apiKeyEnv: "CUSTOM_QUOTA_CACHE_KEY",
            },
          ],
        },
      } as unknown as QuotaProviderContext;

      const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

      expect(first.entries[0]).toMatchObject({ name: "Custom provider remote quota" });
      expect(cached.entries[0]).toMatchObject({ name: "Custom provider remote quota" });
      expect(credentialSource.resolve).not.toHaveBeenCalled();
      expect(provider.fetch).toHaveBeenCalledTimes(POSIX_IDENTITY_STORAGE ? 1 : 2);
    } finally {
      if (previousKey === undefined) {
        delete process.env.CUSTOM_QUOTA_CACHE_KEY;
      } else {
        process.env.CUSTOM_QUOTA_CACHE_KEY = previousKey;
      }
    }
  });
});
