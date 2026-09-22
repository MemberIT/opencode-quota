import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const fetchResponse = vi.fn();
  return {
    readAuthFileCached: vi.fn(),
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
    getCachedAccessToken: vi.fn(),
    makeAccountCacheKey: vi.fn(({ projectId }: { projectId: string }) => `cache-${projectId}`),
    setCachedAccessToken: vi.fn(async () => undefined),
    resolveAgyClientCredentials: vi.fn(),
    inspectAgyCompanionPresence: vi.fn(),
    clearAgyCompanionCacheForTests: vi.fn(),
  };
});

vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFileCached: mocks.readAuthFileCached,
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
}));

vi.mock("../src/lib/google-token-cache.js", () => ({
  getCachedAccessToken: mocks.getCachedAccessToken,
  makeAccountCacheKey: mocks.makeAccountCacheKey,
  setCachedAccessToken: mocks.setCachedAccessToken,
}));

vi.mock("../src/lib/google-agy-companion.js", () => ({
  inspectAgyCompanionPresence: mocks.inspectAgyCompanionPresence,
  resolveAgyClientCredentials: mocks.resolveAgyClientCredentials,
  clearAgyCompanionCacheForTests: mocks.clearAgyCompanionCacheForTests,
}));

import { queryGoogleAgyQuota } from "../src/lib/google-agy.js";

const ALICE_REFRESH = "alice-agy-refresh-secret";
const BOB_REFRESH = "bob-agy-refresh-secret";

function mockJsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function summaryResponse(geminiWeekly: number) {
  return {
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          {
            bucketId: "gemini-weekly",
            displayName: "Weekly",
            window: "WEEKLY",
            remainingFraction: geminiWeekly,
            resetTime: "2026-06-22T00:00:00Z",
          },
        ],
      },
    ],
  };
}

describe("queryGoogleAgyQuota explicit account credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAuthFileCached.mockResolvedValue({
      "google-agy": {
        type: "oauth",
        refresh: `${BOB_REFRESH}|proj-bob`,
        email: "bob@example.com",
      },
    });
    mocks.getCachedAccessToken.mockResolvedValue({ accessToken: "cached-access-token" });
    mocks.resolveAgyClientCredentials.mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    mocks.fetchResponse.mockImplementation(async (_url: string, init: RequestInit) => {
      const project = JSON.parse(String(init.body ?? "{}")).project;
      return mockJsonResponse(summaryResponse(project === "proj-alice" ? 0.9 : 0.1));
    });
  });

  it("queries only the injected AGY account instead of every V1 auth.json account", async () => {
    const result = await queryGoogleAgyQuota(undefined, {
      requestTimeoutMs: 5_000,
      accounts: [
        {
          refreshToken: ALICE_REFRESH,
          projectId: "proj-alice",
          email: "alice@example.com",
          accessToken: "alice-agy-access-secret",
          expiresAt: Date.now() + 60_000,
        },
      ],
    });

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) throw new Error("expected success");
    expect([...new Set(result.buckets.map((bucket) => bucket.accountEmail))]).toEqual([
      "alice@example.com",
    ]);
    expect(result.buckets[0]?.percentRemaining).toBe(90);
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(ALICE_REFRESH);
    expect(JSON.stringify(result)).not.toContain("alice-agy-access-secret");
    expect(JSON.stringify(result)).not.toContain(BOB_REFRESH);
  });
});
