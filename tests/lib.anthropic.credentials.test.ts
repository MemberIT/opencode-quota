import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const httpMocks = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  readAuthFileCached: vi.fn(),
}));

vi.mock("child_process", () => ({
  execFile: vi.fn((_file: string, _args: string[], callback: (...args: unknown[]) => void) => {
    const error = Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    callback(error, "", "");
  }),
}));

vi.mock("fs/promises", () => ({
  readFile: vi.fn(async () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }),
}));

vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFileCached: authMocks.readAuthFileCached,
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: httpMocks.fetchWithTimeout,
}));

import {
  clearAnthropicDiagnosticsCacheForTests,
  queryAnthropicQuota,
} from "../src/lib/anthropic.js";

const WORK_ACCESS = "access-work-secret";
const HOME_ACCESS = "access-home-secret";
const V1_ACCESS = "v1-auth-json-secret";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function utilizationForToken(token: string): { five: number; seven: number } {
  if (token === WORK_ACCESS) return { five: 10, seven: 20 };
  if (token === HOME_ACCESS) return { five: 60, seven: 80 };
  return { five: 99, seven: 99 };
}

describe("queryAnthropicQuota explicit OAuth credentials", () => {
  beforeEach(() => {
    clearAnthropicDiagnosticsCacheForTests();
    authMocks.readAuthFileCached.mockResolvedValue({
      anthropic: { type: "oauth", access: V1_ACCESS, expires: Date.now() + 60_000 },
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
        const token = authorization.replace(/^Bearer\s+/u, "");
        const utilization = utilizationForToken(token);
        return options.consume(
          jsonResponse({
            five_hour: { utilization: utilization.five },
            seven_day: { utilization: utilization.seven },
          }),
          new AbortController().signal,
        );
      },
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns the injected account windows and ignores V1 auth.json tokens", async () => {
    const result = await queryAnthropicQuota({
      accessToken: WORK_ACCESS,
      requestTimeoutMs: 5_000,
    });

    expect(result).toMatchObject({
      success: true,
      five_hour: { percentRemaining: 90 },
      seven_day: { percentRemaining: 80 },
    });
    expect(authMocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(WORK_ACCESS);
    expect(JSON.stringify(result)).not.toContain(V1_ACCESS);
  });

  it("keeps two injected access tokens on distinct quota windows", async () => {
    const work = await queryAnthropicQuota({ accessToken: WORK_ACCESS });
    const home = await queryAnthropicQuota({ accessToken: HOME_ACCESS });

    expect(work).toMatchObject({
      success: true,
      five_hour: { percentRemaining: 90 },
    });
    expect(home).toMatchObject({
      success: true,
      five_hour: { percentRemaining: 40 },
    });
    expect(JSON.stringify([work, home])).not.toContain(WORK_ACCESS);
    expect(JSON.stringify([work, home])).not.toContain(HOME_ACCESS);
  });

  it("surfaces an injected-account API error without leaking the access token", async () => {
    httpMocks.fetchWithTimeout.mockImplementationOnce(
      async (
        _url: string,
        options: {
          consume: (response: Response, signal: AbortSignal) => Promise<unknown>;
        },
      ) =>
        options.consume(
          jsonResponse({ error: { message: `rate limited token=${WORK_ACCESS}` } }, 429),
          new AbortController().signal,
        ),
    );

    const result = await queryAnthropicQuota({ accessToken: WORK_ACCESS });

    expect(result).toMatchObject({ success: false });
    if (result && !result.success) {
      expect(result.error).toMatch(/429|rate limited/i);
    }
    expect(JSON.stringify(result)).not.toContain(WORK_ACCESS);
  });
});
