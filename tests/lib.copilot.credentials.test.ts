import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const httpMocks = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
}));

const fsMocks = vi.hoisted(() => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  readAuthFile: vi.fn(),
}));

vi.mock("fs", async (importOriginal) => {
  const mod = await importOriginal<typeof import("fs")>();
  return {
    ...mod,
    existsSync: fsMocks.existsSync,
    readFileSync: fsMocks.readFileSync,
  };
});

vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFile: authMocks.readAuthFile,
  readAuthFileCached: authMocks.readAuthFile,
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: httpMocks.fetchWithTimeout,
}));

import { queryCopilotQuota } from "../src/lib/copilot.js";

const WORK_ACCESS = "copilot-work-access-secret";
const HOME_ACCESS = "copilot-home-access-secret";
const V1_ACCESS = "copilot-v1-oauth-secret";
const PAT_TOKEN = "github_pat_should_not_win";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function copilotUser(remaining: number): Record<string, unknown> {
  return {
    copilot_plan: "pro",
    quota_reset_date_utc: "2026-02-01T00:00:00.000Z",
    quota_snapshots: {
      premium_interactions: {
        entitlement: 1000,
        remaining,
        quota_remaining: remaining,
        percent_remaining: remaining / 10,
        unlimited: false,
      },
    },
  };
}

function remainingForToken(token: string): number {
  if (token === WORK_ACCESS) return 900;
  if (token === HOME_ACCESS) return 400;
  return 10;
}

describe("queryCopilotQuota explicit OAuth credentials", () => {
  beforeEach(() => {
    fsMocks.existsSync.mockReturnValue(false);
    authMocks.readAuthFile.mockResolvedValue({
      "github-copilot": { type: "oauth", access: V1_ACCESS },
    });
    httpMocks.fetchWithTimeout.mockImplementation(
      async (
        _url: string,
        options: {
          request: { headers?: Record<string, string> };
          consume: (response: Response, signal: AbortSignal) => Promise<unknown>;
        },
      ) => {
        const authorization = options.request.headers?.Authorization ?? "";
        const token = authorization.replace(/^token\s+/u, "");
        return options.consume(
          jsonResponse(copilotUser(remainingForToken(token))),
          new AbortController().signal,
        );
      },
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns the injected account quota and does not use V1 OAuth or PAT", async () => {
    fsMocks.existsSync.mockReturnValue(true);
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ token: PAT_TOKEN, tier: "pro" }));

    const result = await queryCopilotQuota({
      accessToken: WORK_ACCESS,
      requestTimeoutMs: 5_000,
    });

    expect(result).toMatchObject({
      success: true,
      mode: "user_quota",
      percentRemaining: 90,
      total: 1000,
      used: 100,
    });
    expect(authMocks.readAuthFile).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(WORK_ACCESS);
    expect(JSON.stringify(result)).not.toContain(V1_ACCESS);
    expect(JSON.stringify(result)).not.toContain(PAT_TOKEN);
  });

  it("keeps two injected GitHub tokens on distinct remaining quotas", async () => {
    const work = await queryCopilotQuota({ accessToken: WORK_ACCESS });
    const home = await queryCopilotQuota({ accessToken: HOME_ACCESS });

    expect(work).toMatchObject({ success: true, percentRemaining: 90 });
    expect(home).toMatchObject({ success: true, percentRemaining: 40 });
    expect(JSON.stringify([work, home])).not.toContain(WORK_ACCESS);
    expect(JSON.stringify([work, home])).not.toContain(HOME_ACCESS);
  });

  it("isolates an injected-account API failure without leaking the token", async () => {
    httpMocks.fetchWithTimeout.mockImplementationOnce(
      async (
        _url: string,
        options: {
          consume: (response: Response, signal: AbortSignal) => Promise<unknown>;
        },
      ) =>
        options.consume(
          jsonResponse({ message: `bad token ${WORK_ACCESS}` }, 401),
          new AbortController().signal,
        ),
    );

    const result = await queryCopilotQuota({ accessToken: WORK_ACCESS });

    expect(result).toMatchObject({ success: false });
    if (result && !result.success) {
      expect(result.error).toMatch(/401|GitHub Copilot API error/i);
    }
    expect(JSON.stringify(result)).not.toContain(WORK_ACCESS);
  });
});
