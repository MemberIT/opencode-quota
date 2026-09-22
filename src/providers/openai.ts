/**
 * OpenAI (Plus/Pro) provider wrapper.
 */

import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
} from "../lib/entries.js";
import {
  DEFAULT_OPENAI_AUTH_CACHE_MAX_AGE_MS,
  hasOpenAIOAuthCached,
  queryOpenAIQuota,
  resolveOpenAIOAuth,
} from "../lib/openai.js";
import { readAuthFileCached } from "../lib/opencode-auth.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import { modelProviderIncludesAny } from "../lib/provider-model-matching.js";
import { fetchInjectedCredentials, isAvailableFromCredentials } from "./credential-accounts.js";
import {
  attemptedResult,
  groupedPercentWindowEntries,
  mapNullableProviderResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

function mapOpenAISuccess(result: {
  label: string;
  windows: {
    hourly?: { percentRemaining: number; resetTimeIso?: string };
    weekly?: { percentRemaining: number; resetTimeIso?: string };
    monthly?: { percentRemaining: number; resetTimeIso?: string };
    codeReview?: { percentRemaining: number; resetTimeIso?: string };
  };
}) {
  return attemptedResult(
    groupedPercentWindowEntries({
      group: result.label,
      accounting: {
        resultType: "rate_limit",
        acquisitionMethod: "remote_api",
        ownership: "maintained",
        authority: "provider_reported",
      },
      windows: [
        { window: result.windows.hourly, suffix: "5h", label: "5h:" },
        { window: result.windows.weekly, suffix: "Weekly", label: "Weekly:" },
        { window: result.windows.monthly, suffix: "Monthly", label: "Monthly:" },
        { window: result.windows.codeReview, suffix: "Code Review", label: "Code Review:" },
      ],
    }),
    [],
    { singleWindowDisplayName: result.label },
  );
}

export const openaiProvider: QuotaProvider = {
  id: "openai",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    const fromSource = await isAvailableFromCredentials(ctx, "openai", "authoritative");
    if (fromSource !== undefined) return fromSource;
    const availableByProviderId = await isCanonicalProviderAvailable({
      ctx,
      providerId: "openai",
      fallbackOnError: true,
    });

    if (availableByProviderId) {
      return true;
    }

    return hasOpenAIOAuthCached({ maxAgeMs: DEFAULT_OPENAI_AUTH_CACHE_MAX_AGE_MS });
  },

  matchesCurrentModel(model: string): boolean {
    return modelProviderIncludesAny(model, ["openai", "chatgpt", "codex"]);
  },

  async fetch(
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ): Promise<QuotaProviderResult> {
    const injected = await fetchInjectedCredentials({
      ctx,
      cacheContext,
      providerId: "openai",
      mode: "authoritative",
      queryOAuth: async (access, label) =>
        mapNullableProviderResult(
          await queryOpenAIQuota({
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
            accessToken: access,
          }),
          { errorLabel: label, onSuccess: mapOpenAISuccess },
        ),
      queryApiKey: async (apiKey, label) =>
        mapNullableProviderResult(
          await queryOpenAIQuota({
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
            accessToken: apiKey,
          }),
          { errorLabel: label, onSuccess: mapOpenAISuccess },
        ),
    });
    if (injected) return injected;

    const auth = resolveOpenAIOAuth(await readAuthFileCached({ maxAgeMs: 5_000 }));
    const result = await queryOpenAIQuota({ requestTimeoutMs: ctx.config?.requestTimeoutMs });
    const providerResult = mapNullableProviderResult(result, {
      errorLabel: "OpenAI",
      onSuccess: mapOpenAISuccess,
    });
    const configured = auth.state === "configured";
    const expiresAt = configured ? auth.expiresAt : undefined;
    return withStatusDetails(
      providerResult,
      statusDetailsFromRecord({
        auth_configured: configured ? "true" : "false",
        auth_source: configured ? auth.sourceKey : "(none)",
        token_status: !configured
          ? "(none)"
          : expiresAt && expiresAt < Date.now()
            ? "expired"
            : "valid",
        token_expires_at: expiresAt ? new Date(expiresAt).toISOString() : "(none)",
      }),
    );
  },
};
