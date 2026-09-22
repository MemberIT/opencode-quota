import { beforeEach, describe, expect, it, vi } from "vitest";

import { projectQuotaProviderResults } from "../src/lib/quota-accounting-projection.js";
import { expectAttemptedWithNoErrors, visibleEntries } from "./helpers/provider-assertions.js";
import { createProviderAvailabilityContext } from "./helpers/provider-test-harness.js";

type CredentialOrigin = "native-integration" | "env" | "config" | "auth.json";

type ResolvedCredential = {
  sourceId: string;
  label: string;
  providerId: string;
  origin: CredentialOrigin;
  material:
    | { type: "api-key"; apiKey: string }
    | { type: "oauth"; access: string; refresh?: string; expires?: number }
    | { type: "invalid"; error: string };
};

type CredentialSource = {
  resolve: (providerId: string) => Promise<readonly ResolvedCredential[]>;
};

const authMocks = vi.hoisted(() => ({
  resolveKimiCodePlanGlobalAuthCached: vi.fn(),
  resolveKimiCodePlanCnAuthCached: vi.fn(),
  getKimiCodePlanGlobalAuthDiagnostics: vi.fn(async () => ({
    state: "none",
    source: null,
    checkedPaths: [],
    authPaths: [],
  })),
  getKimiCodePlanCnAuthDiagnostics: vi.fn(async () => ({
    state: "none",
    source: null,
    checkedPaths: [],
    authPaths: [],
  })),
}));

const queryKimiQuota = vi.hoisted(() => vi.fn());

vi.mock("../src/lib/kimi-auth.js", () => ({
  resolveKimiCodePlanGlobalAuthCached: authMocks.resolveKimiCodePlanGlobalAuthCached,
  resolveKimiCodePlanCnAuthCached: authMocks.resolveKimiCodePlanCnAuthCached,
  getKimiCodePlanGlobalAuthDiagnostics: authMocks.getKimiCodePlanGlobalAuthDiagnostics,
  getKimiCodePlanCnAuthDiagnostics: authMocks.getKimiCodePlanCnAuthDiagnostics,
  DEFAULT_KIMI_AUTH_CACHE_MAX_AGE_MS: 5_000,
}));

vi.mock("../src/lib/kimi.js", () => ({
  queryKimiQuota,
}));

vi.mock("../src/lib/provider-availability.js", () => ({
  isCanonicalProviderAvailable: vi.fn(async () => true),
}));

import { kimiCodePlanCnProvider, kimiCodePlanGlobalProvider } from "../src/providers/kimi-code.js";

function apiKeyCredential(params: {
  sourceId: string;
  label: string;
  providerId: string;
  apiKey: string;
  origin?: ResolvedCredential["origin"];
}): ResolvedCredential {
  return {
    sourceId: params.sourceId,
    label: params.label,
    providerId: params.providerId,
    origin: params.origin ?? "native-integration",
    material: { type: "api-key", apiKey: params.apiKey },
  };
}

function sourceOf(credentials: ResolvedCredential[]): CredentialSource {
  return {
    resolve: vi.fn(async (providerId: string) =>
      credentials.filter((item) => item.providerId === providerId),
    ),
  };
}

function ctxWithSource(source: CredentialSource, providerIds: string[]) {
  return {
    ...createProviderAvailabilityContext({ providerIds }),
    credentialSource: source,
    config: {
      googleModels: [],
      requestTimeoutMs: 5_000,
    },
  };
}

describe("kimi providers with injected credentialSource", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMocks.resolveKimiCodePlanCnAuthCached.mockResolvedValue({ state: "none" });
    authMocks.resolveKimiCodePlanGlobalAuthCached.mockResolvedValue({ state: "none" });
  });

  it("fans out two CN keys onto the China endpoint and keeps secrets out of the result", async () => {
    const source = sourceOf([
      apiKeyCredential({
        sourceId: "opaque-work",
        label: "Work",
        providerId: "kimi-code-plan-cn",
        apiKey: "sk-work-secret",
      }),
      apiKeyCredential({
        sourceId: "opaque-home",
        label: "Home",
        providerId: "kimi-code-plan-cn",
        apiKey: "sk-home-secret",
      }),
    ]);
    queryKimiQuota.mockImplementation(
      async (options: { apiKey: string; endpoint: string; label?: string }) => ({
        success: true,
        label: options.label ?? (options.apiKey === "sk-work-secret" ? "Work" : "Home"),
        windows: [
          {
            label: "Weekly limit",
            used: options.apiKey === "sk-work-secret" ? 10 : 2,
            limit: 100,
            percentRemaining: options.apiKey === "sk-work-secret" ? 90 : 98,
          },
        ],
      }),
    );

    const out = await kimiCodePlanCnProvider.fetch(
      ctxWithSource(source, ["kimi-code-plan-cn"]) as never,
    );

    expectAttemptedWithNoErrors(out);
    expect(queryKimiQuota).toHaveBeenCalledTimes(2);
    expect(queryKimiQuota.mock.calls.map((call) => call[0].endpoint)).toEqual(["china", "china"]);
    expect(queryKimiQuota.mock.calls.map((call) => call[0].apiKey).sort()).toEqual([
      "sk-home-secret",
      "sk-work-secret",
    ]);
    expect(authMocks.resolveKimiCodePlanCnAuthCached).not.toHaveBeenCalled();
    expect(visibleEntries(out.entries, "kimi-code-plan-cn")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          group: "Kimi Code (CN) (Work)",
          right: "10/100",
          percentRemaining: 90,
        }),
        expect.objectContaining({
          group: "Kimi Code (CN) (Home)",
          right: "2/100",
          percentRemaining: 98,
        }),
      ]),
    );
    expect(out.entries.map((entry) => entry.accounting.sourceId).sort()).toEqual([
      "opaque-home",
      "opaque-work",
    ]);
    expect(
      projectQuotaProviderResults([out], "singleWindow", "summary")
        .map((entry) => entry.name)
        .sort(),
    ).toEqual(["[Kimi Code] (CN) (Home) Weekly", "[Kimi Code] (CN) (Work) Weekly"]);
    expect(JSON.stringify(out)).not.toContain("sk-work-secret");
    expect(JSON.stringify(out)).not.toContain("sk-home-secret");
  });

  it("keeps the global provider on the global endpoint", async () => {
    const source = sourceOf([
      apiKeyCredential({
        sourceId: "opaque-global",
        label: "Global",
        providerId: "kimi-code-plan-global",
        apiKey: "sk-global-secret",
      }),
    ]);
    queryKimiQuota.mockResolvedValue({
      success: true,
      label: "Global",
      windows: [{ label: "Weekly limit", used: 1, limit: 10, percentRemaining: 90 }],
    });

    const out = await kimiCodePlanGlobalProvider.fetch(
      ctxWithSource(source, ["kimi-code-plan-global"]) as never,
    );

    expectAttemptedWithNoErrors(out);
    expect(queryKimiQuota).toHaveBeenCalledTimes(1);
    expect(queryKimiQuota.mock.calls[0]?.[0]).toMatchObject({
      apiKey: "sk-global-secret",
      endpoint: "global",
    });
    expect(authMocks.resolveKimiCodePlanGlobalAuthCached).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toContain("sk-global-secret");
  });

  it("keeps successful accounts when a sibling hits a rate limit", async () => {
    const source = sourceOf([
      apiKeyCredential({
        sourceId: "opaque-ok",
        label: "Home",
        providerId: "kimi-code-plan-cn",
        apiKey: "sk-ok-secret",
      }),
      apiKeyCredential({
        sourceId: "opaque-limited",
        label: "Work",
        providerId: "kimi-code-plan-cn",
        apiKey: "sk-limited-secret",
      }),
    ]);
    queryKimiQuota.mockImplementation(async (options: { apiKey: string; label?: string }) => {
      if (options.apiKey === "sk-limited-secret") {
        return { success: false, error: "Kimi API error 429: rate limited" };
      }
      return {
        success: true,
        label: options.label ?? "Home",
        windows: [{ label: "Weekly limit", used: 1, limit: 10, percentRemaining: 90 }],
      };
    });

    const out = await kimiCodePlanCnProvider.fetch(
      ctxWithSource(source, ["kimi-code-plan-cn"]) as never,
    );

    expect(out.attempted).toBe(true);
    expect(visibleEntries(out.entries, "kimi-code-plan-cn")).toEqual([
      expect.objectContaining({ group: "Kimi Code (CN) (Home)", right: "1/10" }),
    ]);
    expect(out.errors).toEqual([
      expect.objectContaining({
        label: "Kimi Code (CN) (Work)",
        message: expect.stringMatching(/429|rate limited/i),
      }),
    ]);
    expect(JSON.stringify(out)).not.toContain("sk-ok-secret");
    expect(JSON.stringify(out)).not.toContain("sk-limited-secret");
  });

  it("does not send oauth access tokens to the Kimi usage API", async () => {
    const source: CredentialSource = {
      resolve: async () => [
        {
          sourceId: "opaque-oauth",
          label: "OAuth",
          providerId: "kimi-code-plan-cn",
          origin: "native-integration",
          material: {
            type: "oauth",
            access: "access-secret-token",
            refresh: "refresh-secret-token",
            expires: Date.now() + 60_000,
          },
        },
      ],
    };

    const out = await kimiCodePlanCnProvider.fetch(
      ctxWithSource(source, ["kimi-code-plan-cn"]) as never,
    );

    expect(queryKimiQuota).not.toHaveBeenCalled();
    expect(out.attempted).toBe(true);
    expect(out.entries).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("access-secret-token");
    expect(JSON.stringify(out)).not.toContain("refresh-secret-token");
  });

  it("is available from injected credentials even when V1 auth is missing", async () => {
    const source = sourceOf([
      apiKeyCredential({
        sourceId: "opaque-work",
        label: "Work",
        providerId: "kimi-code-plan-cn",
        apiKey: "sk-work-secret",
      }),
    ]);

    await expect(
      kimiCodePlanCnProvider.isAvailable(ctxWithSource(source, ["kimi-code-plan-cn"]) as never),
    ).resolves.toBe(true);
    expect(authMocks.resolveKimiCodePlanCnAuthCached).not.toHaveBeenCalled();
  });

  it("falls back to V1 auth when credentialSource is omitted", async () => {
    authMocks.resolveKimiCodePlanCnAuthCached.mockResolvedValue({
      state: "configured",
      apiKey: "sk-v1-secret",
    });
    queryKimiQuota.mockResolvedValue({
      success: true,
      label: "Kimi Code (CN)",
      windows: [{ label: "Weekly limit", used: 1, limit: 10, percentRemaining: 90 }],
    });

    const out = await kimiCodePlanCnProvider.fetch(
      createProviderAvailabilityContext({ providerIds: ["kimi-code-plan-cn"] }),
    );

    expect(authMocks.resolveKimiCodePlanCnAuthCached).toHaveBeenCalled();
    expect(queryKimiQuota).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "sk-v1-secret", endpoint: "china" }),
    );
    expectAttemptedWithNoErrors(out);
  });
});
