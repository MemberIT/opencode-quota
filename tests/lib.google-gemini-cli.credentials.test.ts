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
    makeAccountCacheKey: vi.fn(() => "test-cache-key"),
    setCachedAccessToken: vi.fn(async () => undefined),
    resolveGeminiCliClientCredentials: vi.fn(),
    inspectGeminiCliCompanionPresence: vi.fn(),
    clearGeminiCliCompanionCacheForTests: vi.fn(),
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

vi.mock("../src/lib/google-gemini-cli-companion.js", () => ({
  inspectGeminiCliCompanionPresence: mocks.inspectGeminiCliCompanionPresence,
  resolveGeminiCliClientCredentials: mocks.resolveGeminiCliClientCredentials,
  clearGeminiCliCompanionCacheForTests: mocks.clearGeminiCliCompanionCacheForTests,
}));

import { queryGeminiCliQuota } from "../src/lib/google-gemini-cli.js";

const ALICE_REFRESH = "alice-gemini-refresh-secret";
const BOB_REFRESH = "bob-gemini-refresh-secret";

function mockJsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

describe("queryGeminiCliQuota explicit account credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAuthFileCached.mockResolvedValue({
      google: {
        type: "oauth",
        refresh: `${BOB_REFRESH}|proj-bob`,
        email: "bob@example.com",
      },
    });
    mocks.getCachedAccessToken.mockResolvedValue({ accessToken: "cached-access-token" });
    mocks.resolveGeminiCliClientCredentials.mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    mocks.fetchResponse.mockImplementation(async (_url: string, init: RequestInit) => {
      const project = JSON.parse(String(init.body ?? "{}")).project;
      return mockJsonResponse({
        buckets: [
          {
            modelId: "gemini-2.5-pro",
            remainingFraction: project === "proj-alice" ? 0.8 : 0.2,
            remainingAmount: project === "proj-alice" ? "80" : "20",
            tokenType: "REQUESTS",
            resetTime: "2026-01-01T12:00:00.000Z",
          },
        ],
      });
    });
  });

  it("queries only the injected Gemini CLI account instead of V1 auth.json fanout", async () => {
    const result = await queryGeminiCliQuota(undefined, {
      requestTimeoutMs: 5_000,
      accounts: [
        {
          refreshToken: ALICE_REFRESH,
          projectId: "proj-alice",
          email: "alice@example.com",
          accessToken: "alice-gemini-access-secret",
          expiresAt: Date.now() + 60_000,
        },
      ],
    });

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) throw new Error("expected success");
    expect(result.buckets.map((bucket) => bucket.accountEmail)).toEqual(["alice@example.com"]);
    expect(result.buckets[0]?.percentRemaining).toBe(80);
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(ALICE_REFRESH);
    expect(JSON.stringify(result)).not.toContain("alice-gemini-access-secret");
    expect(JSON.stringify(result)).not.toContain(BOB_REFRESH);
  });
});
