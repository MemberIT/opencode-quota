import { afterEach, describe, expect, it, vi } from "vitest";

import type { CredentialSource, ResolvedCredential } from "../src/lib/credential-source.js";
import { createV2CredentialSource } from "../src/v2/credentials.js";

type ConnectionInfo =
  | { type: "credential"; id: string; label: string }
  | { type: "env"; name: string };

type CredentialValue =
  | { type: "key"; key: string; metadata?: Record<string, unknown> }
  | {
      type: "oauth";
      methodID: string;
      refresh: string;
      access: string;
      expires: number;
      metadata?: Record<string, unknown>;
    };

type IntegrationInfo = {
  id: string;
  name: string;
  methods: unknown[];
  connections: ConnectionInfo[];
};

function createIntegration(params: {
  integrations: IntegrationInfo[];
  values?: Record<string, CredentialValue | undefined>;
  resolve?: (connection: ConnectionInfo) => Promise<CredentialValue | undefined>;
  listError?: Error;
  active?: (integrationID: string) => ConnectionInfo | undefined;
}) {
  const values = params.values ?? {};
  return {
    list: vi.fn(async () => {
      if (params.listError) throw params.listError;
      return { data: params.integrations };
    }),
    connection: {
      active: vi.fn(async (integrationID: string) => {
        if (params.active) return params.active(integrationID);
        return params.integrations.find((item) => item.id === integrationID)?.connections[0];
      }),
      resolve: vi.fn(async (connection: ConnectionInfo) => {
        if (params.resolve) return params.resolve(connection);
        return values[connection.type === "credential" ? connection.id : `env:${connection.name}`];
      }),
    },
  };
}

describe("createV2CredentialSource", () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  it("enumerates every saved connection, not only the active one", async () => {
    const work: ConnectionInfo = { type: "credential", id: "cred-work", label: "Work" };
    const home: ConnectionInfo = { type: "credential", id: "cred-home", label: "Home" };
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-cn",
          name: "Kimi Code (CN)",
          methods: [],
          connections: [work, home],
        },
      ],
      values: {
        "cred-work": { type: "key", key: "sk-work-secret" },
        "cred-home": { type: "key", key: "sk-home-secret" },
      },
      active: () => work,
    });

    const source = createV2CredentialSource(integration as never);
    const resolved = await source.resolve("kimi-code-plan-cn");

    expect(integration.connection.active).not.toHaveBeenCalled();
    expect(resolved).toHaveLength(2);
    expect(resolved.map((item) => item.label)).toEqual(["Work", "Home"]);
    expect(resolved.every((item) => item.origin === "native-integration")).toBe(true);
    expect(resolved.every((item) => item.material.type === "api-key")).toBe(true);
    expect(
      resolved.map((item) => item.material.type === "api-key" && item.material.apiKey),
    ).toEqual(["sk-work-secret", "sk-home-secret"]);
  });

  it("maps Kimi global and CN aliases onto the matching quota provider only", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-global",
          name: "Kimi Code",
          methods: [],
          connections: [{ type: "credential", id: "cred-global", label: "Global" }],
        },
        {
          id: "kimi-for-coding",
          name: "Kimi",
          methods: [],
          connections: [{ type: "credential", id: "cred-cn", label: "CN alias" }],
        },
      ],
      values: {
        "cred-global": { type: "key", key: "sk-global-secret" },
        "cred-cn": { type: "key", key: "sk-cn-secret" },
      },
    });
    const source = createV2CredentialSource(integration as never);

    const global = await source.resolve("kimi-code-plan-global");
    const cn = await source.resolve("kimi-code-plan-cn");

    expect(global).toHaveLength(1);
    expect(global[0]?.material).toEqual({ type: "api-key", apiKey: "sk-global-secret" });
    expect(cn).toHaveLength(1);
    expect(cn[0]?.material).toEqual({ type: "api-key", apiKey: "sk-cn-secret" });
  });

  it("dedups identical secrets with native-integration precedence over env aliases", async () => {
    const native: ConnectionInfo = { type: "credential", id: "cred-native", label: "Work" };
    const envAlias: ConnectionInfo = { type: "env", name: "KIMI_API_KEY" };
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-cn",
          name: "Kimi Code (CN)",
          methods: [],
          connections: [envAlias, native],
        },
      ],
      values: {
        "env:KIMI_API_KEY": { type: "key", key: "sk-shared-secret" },
        "cred-native": { type: "key", key: "sk-shared-secret" },
      },
    });

    const source = createV2CredentialSource(integration as never);
    const resolved = await source.resolve("kimi-code-plan-cn");

    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      label: "Work",
      origin: "native-integration",
      material: { type: "api-key", apiKey: "sk-shared-secret" },
    });
  });

  it("keeps distinct secrets even when one connection is an env alias", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "zai",
          name: "Z.ai",
          methods: [],
          connections: [
            { type: "credential", id: "cred-zai", label: "Z.ai" },
            { type: "env", name: "ZAI_API_KEY" },
          ],
        },
      ],
      values: {
        "cred-zai": { type: "key", key: "sk-native-zai" },
        "env:ZAI_API_KEY": { type: "key", key: "sk-env-zai" },
      },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve("zai");
    expect(resolved).toHaveLength(2);
    expect(
      resolved.map((item) => item.material.type === "api-key" && item.material.apiKey).sort(),
    ).toEqual(["sk-env-zai", "sk-native-zai"]);
    expect(resolved.find((item) => item.origin === "env")?.label).toContain("ZAI_API_KEY");
  });

  it("resolves an aliased credential connection only once", async () => {
    const shared: ConnectionInfo = { type: "credential", id: "cred-shared", label: "Shared" };
    const integration = createIntegration({
      integrations: [
        { id: "kimi-code-plan-cn", name: "Kimi Code (CN)", methods: [], connections: [shared] },
        { id: "kimi-for-coding", name: "Kimi", methods: [], connections: [shared] },
      ],
      values: { "cred-shared": { type: "key", key: "sk-shared" } },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve(
      "kimi-code-plan-cn",
    );
    expect(resolved).toHaveLength(1);
    expect(integration.connection.resolve).toHaveBeenCalledTimes(1);
  });

  it("sanitizes an unusable connection label and integration fallback", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-cn",
          name: "\u001b[31m\n",
          methods: [],
          connections: [{ type: "credential", id: "cred-control", label: "\u001b[0m\n" }],
        },
      ],
      values: { "cred-control": { type: "key", key: "sk-safe" } },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve(
      "kimi-code-plan-cn",
    );
    expect(resolved[0]?.label).toBe("Credential");
  });

  it("returns no credentials for empty, unmatched, or unsupported integrations", async () => {
    const integration = createIntegration({
      integrations: [
        { id: "kimi-code-plan-cn", name: "Kimi Code (CN)", methods: [], connections: [] },
        {
          id: "unknown-vendor",
          name: "Unknown",
          methods: [],
          connections: [{ type: "credential", id: "cred-x", label: "X" }],
        },
      ],
      values: { "cred-x": { type: "key", key: "sk-unused" } },
    });
    const source = createV2CredentialSource(integration as never);

    await expect(source.resolve("kimi-code-plan-cn")).resolves.toEqual([]);
    await expect(source.resolve("openai")).resolves.toEqual([]);
  });

  it("keeps expired oauth refresh material without leaking tokens in sourceId or label", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [{ type: "credential", id: "cred-oauth", label: "ChatGPT" }],
        },
      ],
      values: {
        "cred-oauth": {
          type: "oauth",
          methodID: "oauth",
          access: "access-secret-token",
          refresh: "refresh-secret-token",
          expires: 1,
          metadata: { projectId: "proj-123", email: "user@example.com" },
        },
      },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve("openai");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.material.type).toBe("oauth");
    expect(resolved[0]?.sourceId).not.toContain("access-secret-token");
    expect(resolved[0]?.sourceId).not.toContain("refresh-secret-token");
    expect(resolved[0]?.label).toBe("ChatGPT");
    expect(resolved[0]?.metadata).toEqual({ projectId: "proj-123", email: "user@example.com" });
    if (resolved[0]?.material.type === "oauth") {
      expect(resolved[0].material.refresh).toBe("refresh-secret-token");
      expect(resolved[0].material.expires).toBe(1);
      expect(resolved[0].material.metadata).toEqual({
        projectId: "proj-123",
        email: "user@example.com",
      });
    }
  });

  it("marks expired oauth without refresh as invalid without leaking tokens", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [{ type: "credential", id: "cred-oauth", label: "ChatGPT" }],
        },
      ],
      values: {
        "cred-oauth": {
          type: "oauth",
          methodID: "oauth",
          access: "access-secret-token",
          refresh: "",
          expires: 1,
        },
      },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve("openai");
    const serialized = JSON.stringify(
      resolved.map(({ material, ...rest }) => ({
        ...rest,
        materialType: material.type,
        error: material.type === "invalid" ? material.error : undefined,
      })),
    );
    expect(resolved[0]?.material.type).toBe("invalid");
    expect(serialized).not.toContain("access-secret-token");
    if (resolved[0]?.material.type === "invalid") {
      expect(resolved[0].material.error.toLowerCase()).toContain("expired");
    }
  });

  it("keeps usable oauth material without putting secrets into sourceId or label", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [{ type: "credential", id: "cred-oauth", label: "ChatGPT" }],
        },
      ],
      values: {
        "cred-oauth": {
          type: "oauth",
          methodID: "oauth",
          access: "access-secret-token",
          refresh: "refresh-secret-token",
          expires: Date.now() + 60_000,
        },
      },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve("openai");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.label).toBe("ChatGPT");
    expect(resolved[0]?.sourceId).not.toContain("access-secret-token");
    expect(resolved[0]?.sourceId).not.toContain("refresh-secret-token");
    expect(resolved[0]?.label).not.toContain("access-secret-token");
    expect(resolved[0]?.material).toMatchObject({
      type: "oauth",
      access: "access-secret-token",
    });
  });

  it("isolates a per-connection resolve failure without dropping siblings or leaking secrets", async () => {
    const good: ConnectionInfo = { type: "credential", id: "cred-good", label: "Good" };
    const bad: ConnectionInfo = { type: "credential", id: "cred-bad", label: "Bad" };
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-cn",
          name: "Kimi Code (CN)",
          methods: [],
          connections: [bad, good],
        },
      ],
      resolve: async (connection) => {
        if (connection.type === "credential" && connection.id === "cred-bad") {
          throw new Error("resolve failed for sk-leaked-secret");
        }
        return { type: "key", key: "sk-good-secret" };
      },
    });

    const source = createV2CredentialSource(integration as never);
    const resolved = await source.resolve("kimi-code-plan-cn");
    const publicView = resolved.map((item) => ({
      label: item.label,
      origin: item.origin,
      sourceId: item.sourceId,
      materialType: item.material.type,
      error: item.material.type === "invalid" ? item.material.error : undefined,
    }));

    expect(resolved.some((item) => item.material.type === "api-key")).toBe(true);
    expect(resolved.some((item) => item.material.type === "invalid")).toBe(true);
    expect(JSON.stringify(publicView)).not.toContain("sk-leaked-secret");
    expect(JSON.stringify(publicView)).not.toContain("sk-good-secret");
  });

  it("sanitizes list failures and never mutates process.env", async () => {
    process.env = { ...originalEnv, KIMI_API_KEY: "env-should-stay" };
    const envBefore = { ...process.env };
    const integration = createIntegration({
      integrations: [],
      listError: new Error("list failed token=sk-list-secret"),
    });
    const source: CredentialSource = createV2CredentialSource(integration as never);

    await expect(source.resolve("kimi-code-plan-cn")).rejects.toThrow(/list/i);
    try {
      await source.resolve("kimi-code-plan-cn");
    } catch (error) {
      expect(String(error)).not.toContain("sk-list-secret");
    }
    expect(process.env).toEqual(envBefore);
  });

  it("uses opaque sourceIds that stay stable for the same secret and change when it rotates", async () => {
    const connection: ConnectionInfo = { type: "credential", id: "cred-stable", label: "Work" };
    let currentKey = "sk-original-secret";
    const integration = createIntegration({
      integrations: [
        {
          id: "kimi-code-plan-cn",
          name: "Kimi Code (CN)",
          methods: [],
          connections: [connection],
        },
      ],
      resolve: async () => ({ type: "key", key: currentKey }),
    });
    const source = createV2CredentialSource(integration as never);

    const first = await source.resolve("kimi-code-plan-cn");
    const second = await source.resolve("kimi-code-plan-cn");
    currentKey = "sk-rotated-secret";
    const rotated = await source.resolve("kimi-code-plan-cn");

    expect(first[0]?.sourceId).toBe(second[0]?.sourceId);
    expect(first[0]?.sourceId).not.toBe(rotated[0]?.sourceId);
    expect(first[0]?.sourceId).not.toContain("sk-original-secret");
    expect(rotated[0]?.sourceId).not.toContain("sk-rotated-secret");
  });

  it("matches canonical integration ids for other registry providers", async () => {
    const integration = createIntegration({
      integrations: [
        {
          id: "deepseek",
          name: "DeepSeek",
          methods: [],
          connections: [{ type: "credential", id: "cred-ds", label: "DeepSeek" }],
        },
      ],
      values: { "cred-ds": { type: "key", key: "sk-deepseek" } },
    });

    const resolved = await createV2CredentialSource(integration as never).resolve("deepseek");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.providerId).toBe("deepseek");
    expect(resolved[0]?.material).toEqual({ type: "api-key", apiKey: "sk-deepseek" });
  });
});

describe("ResolvedCredential contract", () => {
  it("keeps CredentialSource host-neutral", async () => {
    const source: CredentialSource = {
      resolve: async () =>
        [
          {
            sourceId: "opaque-1",
            label: "Work",
            providerId: "kimi-code-plan-cn",
            origin: "native-integration",
            material: { type: "api-key", apiKey: "sk-test" },
          },
        ] satisfies ResolvedCredential[],
    };

    await expect(source.resolve("kimi-code-plan-cn")).resolves.toHaveLength(1);
  });
});
