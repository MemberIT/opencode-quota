import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectAttemptedWithNoErrors, visibleEntries } from "./helpers/provider-assertions.js";

type ResolvedCredential = {
  sourceId: string;
  label: string;
  providerId: string;
  origin: "native-integration" | "env";
  material: { type: "api-key"; apiKey: string };
};

type CredentialSource = {
  resolve: (providerId: string) => Promise<readonly ResolvedCredential[]>;
};

const mocks = vi.hoisted(() => ({
  queryZaiQuota: vi.fn(),
  resolveZaiAuthCached: vi.fn(),
}));

vi.mock("../src/lib/zai.js", () => ({ queryZaiQuota: mocks.queryZaiQuota }));
vi.mock("../src/lib/zai-auth.js", () => ({
  DEFAULT_ZAI_AUTH_CACHE_MAX_AGE_MS: 5_000,
  resolveZaiAuthCached: mocks.resolveZaiAuthCached,
  getZaiAuthDiagnostics: vi.fn(async () => ({
    state: "none",
    source: null,
    checkedPaths: [],
    authPaths: [],
  })),
}));

vi.mock("../src/lib/provider-availability.js", () => ({
  isCanonicalProviderAvailable: vi.fn(async () => true),
}));

import { zaiProvider } from "../src/providers/zai.js";

function credential(params: {
  sourceId: string;
  label: string;
  apiKey: string;
}): ResolvedCredential {
  return {
    sourceId: params.sourceId,
    label: params.label,
    providerId: "zai",
    origin: "native-integration",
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

const QUOTA_WINDOW = {
  fiveHour: { percentRemaining: 80, resetTimeIso: "2026-01-01T00:00:00.000Z" },
  weekly: { percentRemaining: 30, resetTimeIso: "2026-01-02T00:00:00.000Z" },
};

describe("zai GLM provider native credential labels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveZaiAuthCached.mockResolvedValue({ state: "none" });
  });

  it("keeps the provider display name for a generic connection label instead of showing it alone", async () => {
    mocks.queryZaiQuota.mockResolvedValueOnce({
      success: true,
      label: "Z.ai",
      windows: QUOTA_WINDOW,
    });
    const ctx = {
      credentialSource: sourceOf([
        credential({ sourceId: "opaque-a", label: "API key", apiKey: "k1" }),
      ]),
    };

    const out = await zaiProvider.fetch(ctx as never);

    expectAttemptedWithNoErrors(out);
    const groups = new Set(visibleEntries(out.entries, "zai").map((entry) => entry.group));
    expect(groups).toEqual(new Set(["Z.ai (API key)"]));
  });

  it("keeps the plain provider label when the connection label matches it", async () => {
    mocks.queryZaiQuota.mockResolvedValueOnce({
      success: true,
      label: "Z.ai",
      windows: QUOTA_WINDOW,
    });
    const ctx = {
      credentialSource: sourceOf([
        credential({ sourceId: "opaque-a", label: "Z.ai", apiKey: "k1" }),
      ]),
    };

    const out = await zaiProvider.fetch(ctx as never);

    expectAttemptedWithNoErrors(out);
    const groups = new Set(visibleEntries(out.entries, "zai").map((entry) => entry.group));
    expect(groups).toEqual(new Set(["Z.ai"]));
  });

  it("distinguishes two accounts by their connection labels", async () => {
    mocks.queryZaiQuota.mockResolvedValue({
      success: true,
      label: "Z.ai",
      windows: QUOTA_WINDOW,
    });
    const ctx = {
      credentialSource: sourceOf([
        credential({ sourceId: "opaque-a", label: "Work", apiKey: "k1" }),
        credential({ sourceId: "opaque-b", label: "Personal", apiKey: "k2" }),
      ]),
    };

    const out = await zaiProvider.fetch(ctx as never);

    expectAttemptedWithNoErrors(out);
    const groups = new Set(visibleEntries(out.entries, "zai").map((entry) => entry.group));
    expect(groups).toEqual(new Set(["Z.ai (Work)", "Z.ai (Personal)"]));
  });
});
