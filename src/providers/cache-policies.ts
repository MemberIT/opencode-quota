import {
  DEFAULT_ALIBABA_AUTH_CACHE_MAX_AGE_MS,
  resolveAlibabaCodingPlanAuthCached,
} from "../lib/alibaba-auth.js";
import { resolveAnthropicAuthIdentity } from "../lib/anthropic.js";
import { resolveChutesApiKey } from "../lib/chutes-config.js";
import { resolveCopilotAuthIdentity } from "../lib/copilot.js";
import {
  deriveCredentialSnapshotIdentity,
  nativeCredentialModeForProvider,
} from "../lib/credential-source.js";
import { resolveDeepSeekApiKey } from "../lib/deepseek-auth.js";
import type { QuotaProviderCachePolicy, QuotaProviderContext } from "../lib/entries.js";
import { resolveGoogleAntigravityAuthIdentity } from "../lib/google.js";
import { resolveGoogleAgyAuthIdentity } from "../lib/google-agy.js";
import { resolveGeminiCliAuthIdentity } from "../lib/google-gemini-cli.js";
import { resolveKiloApiKey } from "../lib/kilo-config.js";
import {
  DEFAULT_KIMI_AUTH_CACHE_MAX_AGE_MS,
  resolveKimiCodePlanCnAuthCached,
  resolveKimiCodePlanGlobalAuthCached,
} from "../lib/kimi-auth.js";
import {
  DEFAULT_MIMO_CONFIG_CACHE_MAX_AGE_MS,
  resolveMimoConfigCached,
} from "../lib/mimo-config.js";
import {
  DEFAULT_MINIMAX_AUTH_CACHE_MAX_AGE_MS,
  resolveMiniMaxAuthCached,
  resolveMiniMaxChinaAuthCached,
} from "../lib/minimax-auth.js";
import { resolveNanoGptApiKey } from "../lib/nanogpt-config.js";
import { resolveOllamaCloudApiKey } from "../lib/ollama-cloud-config.js";
import { resolveOpenAIAuthIdentity } from "../lib/openai.js";
import {
  DEFAULT_OPENCODE_GO_AUTH_CACHE_MAX_AGE_MS,
  resolveOpenCodeGoAuthCached,
} from "../lib/opencode-go-auth.js";
import {
  DEFAULT_OPENCODE_ZEN_CONFIG_CACHE_MAX_AGE_MS,
  resolveOpenCodeZenConfigCached,
} from "../lib/opencode-zen-config.js";
import { resolveOpenRouterAuthIdentity } from "../lib/openrouter.js";
import type { CanonicalQuotaProviderId } from "../lib/provider-registration.js";
import type {
  QuotaProviderDefinition,
  RemoteApiQuotaProviderDefinition,
} from "../lib/quota-providers.js";
import { resolveQuotaProviderApiKey } from "../lib/quota-providers-remote.js";
import {
  composeResolvedAuthIdentities,
  deriveResolvedAuthIdentity,
  type ResolvedAuthIdentity,
} from "../lib/resolved-auth-identity.js";
import { resolveSyntheticApiKey } from "../lib/synthetic-config.js";
import { resolveXaiAuthIdentity } from "../lib/xai.js";
import { DEFAULT_ZAI_AUTH_CACHE_MAX_AGE_MS, resolveZaiAuthCached } from "../lib/zai-auth.js";
import { DEFAULT_ZHIPU_AUTH_CACHE_MAX_AGE_MS, resolveZhipuAuthCached } from "../lib/zhipu-auth.js";

const UNCACHED = { kind: "uncached" } as const satisfies QuotaProviderCachePolicy;

type ResolvedCredential = {
  credential: string;
  principalKind?: "stable-id" | "credential";
  qualifiers?: readonly string[];
};

function withCredentialSnapshot(
  providerId: CanonicalQuotaProviderId,
  resolveIdentity: Extract<QuotaProviderCachePolicy, { kind: "resolved-auth" }>["resolveIdentity"],
  options: { fallbackOnEmpty?: boolean } = {},
): QuotaProviderCachePolicy {
  return {
    kind: "resolved-auth",
    async resolveIdentity(ctx, cacheContext) {
      const snapshot = cacheContext.credentialSnapshot;
      const mode = nativeCredentialModeForProvider(providerId);
      if (
        snapshot &&
        mode !== "local-estimate" &&
        (snapshot.length > 0 || options.fallbackOnEmpty !== true)
      ) {
        return deriveCredentialSnapshotIdentity(providerId, snapshot);
      }
      return resolveIdentity(ctx, cacheContext);
    },
  };
}

function resolvedCredentialPolicy(
  providerId: CanonicalQuotaProviderId,
  resolve: () => Promise<ResolvedCredential | null>,
): QuotaProviderCachePolicy {
  return withCredentialSnapshot(providerId, async () => {
    const resolved = await resolve();
    if (!resolved) return null;
    return deriveResolvedAuthIdentity({
      providerId,
      principal: {
        kind: resolved.principalKind ?? "credential",
        value: resolved.credential,
      },
      qualifiers: resolved.qualifiers,
    });
  });
}

export async function resolveQuotaProviderDefinitionAuthIdentity(
  definition: QuotaProviderDefinition,
): Promise<ResolvedAuthIdentity | null> {
  if (definition.mode === "local-estimate") {
    return deriveResolvedAuthIdentity({
      providerId: `quota-providers:${definition.id}`,
      principal: { kind: "stable-id", value: "local-estimate" },
    });
  }

  const resolved = await resolveQuotaProviderApiKey(definition as RemoteApiQuotaProviderDefinition);
  return deriveResolvedAuthIdentity({
    providerId: `quota-providers:${definition.id}`,
    principal: resolved.key
      ? { kind: "credential", value: resolved.key }
      : { kind: "stable-id", value: "missing-credential" },
    qualifiers: [definition.providerId],
  });
}

const quotaProvidersCachePolicy: QuotaProviderCachePolicy = {
  kind: "resolved-auth",
  async resolveIdentity(_ctx, cacheContext) {
    const definitions = cacheContext.runtimeEligibleQuotaProviders;
    if (!definitions || definitions.length === 0) return null;

    const identities = await Promise.all(
      definitions.map(resolveQuotaProviderDefinitionAuthIdentity),
    );
    if (identities.some((identity) => identity === null)) return null;

    return composeResolvedAuthIdentities({
      providerId: "quota-providers",
      identities: identities as ResolvedAuthIdentity[],
    });
  },
};

export const PROVIDER_CACHE_POLICIES = {
  anthropic: withCredentialSnapshot(
    "anthropic",
    (ctx) => resolveAnthropicAuthIdentity({ binaryPath: ctx.config.anthropicBinaryPath }),
    { fallbackOnEmpty: true },
  ),
  copilot: withCredentialSnapshot("copilot", () => resolveCopilotAuthIdentity(), {
    fallbackOnEmpty: true,
  }),
  openai: withCredentialSnapshot("openai", () => resolveOpenAIAuthIdentity()),
  openrouter: withCredentialSnapshot("openrouter", () => resolveOpenRouterAuthIdentity()),
  kilo: resolvedCredentialPolicy("kilo", async () => {
    const resolved = await resolveKiloApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  cursor: UNCACHED,
  "qwen-code": UNCACHED,
  "alibaba-coding-plan": resolvedCredentialPolicy("alibaba-coding-plan", async () => {
    const resolved = await resolveAlibabaCodingPlanAuthCached({
      maxAgeMs: DEFAULT_ALIBABA_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured"
      ? { credential: resolved.apiKey, qualifiers: [resolved.tier] }
      : null;
  }),
  synthetic: resolvedCredentialPolicy("synthetic", async () => {
    const resolved = await resolveSyntheticApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  chutes: resolvedCredentialPolicy("chutes", async () => {
    const resolved = await resolveChutesApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  "google-antigravity": withCredentialSnapshot(
    "google-antigravity",
    () => resolveGoogleAntigravityAuthIdentity(),
    { fallbackOnEmpty: true },
  ),
  "google-gemini-cli": withCredentialSnapshot(
    "google-gemini-cli",
    (ctx) => resolveGeminiCliAuthIdentity(ctx.client),
    { fallbackOnEmpty: true },
  ),
  "google-agy": withCredentialSnapshot(
    "google-agy",
    (ctx) => resolveGoogleAgyAuthIdentity(ctx.client),
    { fallbackOnEmpty: true },
  ),
  zai: resolvedCredentialPolicy("zai", async () => {
    const resolved = await resolveZaiAuthCached({ maxAgeMs: DEFAULT_ZAI_AUTH_CACHE_MAX_AGE_MS });
    return resolved.state === "configured" ? { credential: resolved.apiKey } : null;
  }),
  zhipu: resolvedCredentialPolicy("zhipu", async () => {
    const resolved = await resolveZhipuAuthCached({
      maxAgeMs: DEFAULT_ZHIPU_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured" ? { credential: resolved.apiKey } : null;
  }),
  nanogpt: resolvedCredentialPolicy("nanogpt", async () => {
    const resolved = await resolveNanoGptApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  "minimax-coding-plan": resolvedCredentialPolicy("minimax-coding-plan", async () => {
    const resolved = await resolveMiniMaxAuthCached({
      maxAgeMs: DEFAULT_MINIMAX_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured"
      ? { credential: resolved.apiKey, qualifiers: [resolved.endpoint] }
      : null;
  }),
  "minimax-china-coding-plan": resolvedCredentialPolicy("minimax-china-coding-plan", async () => {
    const resolved = await resolveMiniMaxChinaAuthCached({
      maxAgeMs: DEFAULT_MINIMAX_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured"
      ? { credential: resolved.apiKey, qualifiers: [resolved.endpoint] }
      : null;
  }),
  "kimi-code-plan-global": resolvedCredentialPolicy("kimi-code-plan-global", async () => {
    const resolved = await resolveKimiCodePlanGlobalAuthCached({
      maxAgeMs: DEFAULT_KIMI_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured" ? { credential: resolved.apiKey } : null;
  }),
  "kimi-code-plan-cn": resolvedCredentialPolicy("kimi-code-plan-cn", async () => {
    const resolved = await resolveKimiCodePlanCnAuthCached({
      maxAgeMs: DEFAULT_KIMI_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured" ? { credential: resolved.apiKey } : null;
  }),
  deepseek: resolvedCredentialPolicy("deepseek", async () => {
    const resolved = await resolveDeepSeekApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  xai: withCredentialSnapshot("xai", () => resolveXaiAuthIdentity()),
  xiaomi: resolvedCredentialPolicy("xiaomi", async () => {
    const resolved = await resolveMimoConfigCached({
      maxAgeMs: DEFAULT_MIMO_CONFIG_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured" ? { credential: resolved.config.cookie } : null;
  }),
  "opencode-go": resolvedCredentialPolicy("opencode-go", async () => {
    const resolved = await resolveOpenCodeGoAuthCached({
      maxAgeMs: DEFAULT_OPENCODE_GO_AUTH_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured" ? { credential: resolved.apiKey } : null;
  }),
  opencode: resolvedCredentialPolicy("opencode", async () => {
    const resolved = await resolveOpenCodeZenConfigCached({
      maxAgeMs: DEFAULT_OPENCODE_ZEN_CONFIG_CACHE_MAX_AGE_MS,
    });
    return resolved.state === "configured"
      ? {
          credential: resolved.config.workspaceId,
          principalKind: "stable-id",
        }
      : null;
  }),
  "ollama-cloud": resolvedCredentialPolicy("ollama-cloud", async () => {
    const resolved = await resolveOllamaCloudApiKey();
    return resolved ? { credential: resolved.key } : null;
  }),
  "quota-providers": withCredentialSnapshot("quota-providers", (ctx, cacheContext) =>
    quotaProvidersCachePolicy.kind === "resolved-auth"
      ? quotaProvidersCachePolicy.resolveIdentity(ctx, cacheContext)
      : Promise.resolve(null),
  ),
} satisfies Record<CanonicalQuotaProviderId, QuotaProviderCachePolicy>;
