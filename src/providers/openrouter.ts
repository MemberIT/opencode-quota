/**
 * OpenRouter provider wrapper.
 */

import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
} from "../lib/entries.js";
import { hasOpenRouterApiKeyConfigured, queryOpenRouterQuota } from "../lib/openrouter.js";
import { modelProviderMatchesRuntimeId } from "../lib/provider-model-matching.js";
import { fetchInjectedCredentials, isAvailableFromCredentials } from "./credential-accounts.js";
import { attemptedResult, mapNullableProviderResult } from "./result-helpers.js";

function mapOpenRouterSuccess(success: {
  entries: QuotaProviderResult["entries"];
  rowErrors?: string[];
}) {
  return attemptedResult(
    success.entries,
    success.rowErrors?.map((message) => ({ label: "OpenRouter", message })) ?? [],
    { singleWindowShowRight: true },
  );
}

export const openRouterProvider: QuotaProvider = {
  id: "openrouter",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    const fromSource = await isAvailableFromCredentials(ctx, "openrouter", "authoritative");
    if (fromSource !== undefined) return fromSource;
    return await hasOpenRouterApiKeyConfigured();
  },

  matchesCurrentModel(model: string): boolean {
    return modelProviderMatchesRuntimeId(model, "openrouter");
  },

  async fetch(
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ): Promise<QuotaProviderResult> {
    const injected = await fetchInjectedCredentials({
      ctx,
      cacheContext,
      providerId: "openrouter",
      mode: "authoritative",
      queryApiKey: async (apiKey, label) =>
        mapNullableProviderResult(
          await queryOpenRouterQuota({
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
            apiKey,
          }),
          { errorLabel: label, onSuccess: mapOpenRouterSuccess },
        ),
    });
    if (injected) return injected;

    const result = await queryOpenRouterQuota({
      requestTimeoutMs: ctx.config?.requestTimeoutMs,
    });

    return mapNullableProviderResult(result, {
      errorLabel: "OpenRouter",
      onSuccess: mapOpenRouterSuccess,
    });
  },
};
