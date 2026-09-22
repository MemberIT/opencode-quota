import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const fetchResponse = vi.fn();
  return {
    readFile: vi.fn(),
    existsSync: vi.fn(() => true),
    fetchResponse,
    fetchWithTimeout: vi.fn(
      async (
        url: string,
        options: {
          request: RequestInit;
          consume: (response: Response, signal: AbortSignal) => Promise<unknown>;
        },
      ) => {
        const response = await fetchResponse(url, options.request);
        return options.consume(response as Response, new AbortController().signal);
      },
    ),
    getCachedAccessToken: vi.fn(async () => null),
    makeAccountCacheKey: vi.fn(({ projectId }: { projectId: string }) => `cache-${projectId}`),
    setCachedAccessToken: vi.fn(async () => undefined),
    resolveAntigravityClientCredentials: vi.fn(),
    inspectAntigravityCompanionPresence: vi.fn(async () => ({ state: "present" })),
  };
});

vi.mock("fs/promises", () => ({
  readFile: mocks.readFile,
}));

vi.mock("fs", () => ({
  existsSync: mocks.existsSync,
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
}));

vi.mock("../src/lib/google-token-cache.js", () => ({
  getCachedAccessToken: mocks.getCachedAccessToken,
  makeAccountCacheKey: mocks.makeAccountCacheKey,
  setCachedAccessToken: mocks.setCachedAccessToken,
  getGoogleTokenCachePath: () => "/tmp/opencode-quota-google-cache.json",
}));

vi.mock("../src/lib/google-antigravity-companion.js", () => ({
  resolveAntigravityClientCredentials: mocks.resolveAntigravityClientCredentials,
  inspectAntigravityCompanionPresence: mocks.inspectAntigravityCompanionPresence,
}));

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirCandidates: () => ({
    dataDirs: ["/tmp/opencode-quota-data"],
    configDirs: ["/tmp/opencode-quota-config"],
    cacheDirs: ["/tmp/opencode-quota-cache"],
    stateDirs: ["/tmp/opencode-quota-state"],
  }),
  getOpencodeRuntimeDirs: () => ({
    dataDir: "/tmp/opencode-quota-data",
    configDir: "/tmp/opencode-quota-config",
    cacheDir: "/tmp/opencode-quota-cache",
    stateDir: "/tmp/opencode-quota-state",
  }),
}));

import { queryGoogleQuota } from "../src/lib/google.js";

const ALICE_REFRESH = "alice-refresh-secret";
const BOB_REFRESH = "bob-refresh-secret";
const ALICE_ACCESS = "alice-access-secret";
const BOB_ACCESS = "bob-access-secret";

function mockJsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function quotaModels(fraction: number) {
  return {
    models: {
      "claude-opus-4-6-thinking": {
        quotaInfo: { remainingFraction: fraction, resetTime: "2026-01-01T01:00:00Z" },
      },
    },
  };
}

function localAccountsFile() {
  return JSON.stringify({
    version: 1,
    accounts: [
      {
        email: "bob@example.com",
        refreshToken: BOB_REFRESH,
        projectId: "proj-bob",
        addedAt: 0,
        lastUsed: 0,
      },
    ],
  });
}

describe("queryGoogleQuota explicit account credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.existsSync.mockReturnValue(true);
    mocks.readFile.mockResolvedValue(localAccountsFile());
    mocks.getCachedAccessToken.mockResolvedValue(null);
    mocks.resolveAntigravityClientCredentials.mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
      resolvedPath: "/plugins/opencode-antigravity-auth/dist/src/constants.js",
    });
    mocks.fetchResponse.mockImplementation(async (url: string, init: RequestInit) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        const body = String(init.body ?? "");
        const refresh = new URLSearchParams(body).get("refresh_token");
        return mockJsonResponse({
          access_token: refresh === ALICE_REFRESH ? ALICE_ACCESS : BOB_ACCESS,
          expires_in: 3600,
        });
      }
      const project = JSON.parse(String(init.body ?? "{}")).project;
      return mockJsonResponse(quotaModels(project === "proj-alice" ? 0.75 : 0.1));
    });
  });

  it("queries only the injected account and does not fan out local V1 accounts", async () => {
    const result = await queryGoogleQuota(["CLAUDE"], {
      requestTimeoutMs: 5_000,
      accounts: [
        {
          email: "alice@example.com",
          refreshToken: ALICE_REFRESH,
          projectId: "proj-alice",
          accessToken: ALICE_ACCESS,
          expiresAt: Date.now() + 60_000,
        },
      ],
    });

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) throw new Error("expected success");
    expect(result.models).toEqual([
      expect.objectContaining({
        displayName: "Claude",
        accountEmail: "alice@example.com",
        percentRemaining: 75,
      }),
    ]);
    expect(result.models.some((model) => model.accountEmail === "bob@example.com")).toBe(false);
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(ALICE_REFRESH);
    expect(JSON.stringify(result)).not.toContain(ALICE_ACCESS);
    expect(JSON.stringify(result)).not.toContain(BOB_REFRESH);
  });

  it("keeps a sibling injected account failure isolated", async () => {
    mocks.fetchResponse.mockImplementation(async (url: string, init: RequestInit) => {
      if (String(url).includes("oauth2.googleapis.com/token")) {
        const body = String(init.body ?? "");
        const refresh = new URLSearchParams(body).get("refresh_token");
        if (refresh === BOB_REFRESH) {
          return mockJsonResponse({ error: "invalid_grant" }, 400);
        }
        return mockJsonResponse({ access_token: ALICE_ACCESS, expires_in: 3600 });
      }
      return mockJsonResponse(quotaModels(0.75));
    });

    const result = await queryGoogleQuota(["CLAUDE"], {
      accounts: [
        {
          email: "alice@example.com",
          refreshToken: ALICE_REFRESH,
          projectId: "proj-alice",
        },
        {
          email: "bob@example.com",
          refreshToken: BOB_REFRESH,
          projectId: "proj-bob",
        },
      ],
    });

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) throw new Error("expected success");
    expect(result.models.map((model) => model.accountEmail)).toEqual(["alice@example.com"]);
    expect(result.errors).toEqual([
      expect.objectContaining({
        email: "bob@example.com",
        error: expect.stringMatching(/revoked|invalid|Token/i),
      }),
    ]);
    expect(JSON.stringify(result)).not.toContain(ALICE_REFRESH);
    expect(JSON.stringify(result)).not.toContain(BOB_REFRESH);
  });
});
