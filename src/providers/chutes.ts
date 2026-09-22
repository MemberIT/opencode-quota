/**
 * Chutes AI provider wrapper.
 */

import {
  getChutesKeyDiagnostics,
  hasChutesApiKeyConfigured,
  queryChutesQuota,
} from "../lib/chutes.js";
import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
} from "../lib/entries.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import { modelProviderIncludesAny } from "../lib/provider-model-matching.js";
import { fetchInjectedCredentials, isAvailableFromCredentials } from "./credential-accounts.js";
import { attemptedResult, mapNullableProviderResult, withStatusDetails } from "./result-helpers.js";

function mapChutesSuccess(result: { percentRemaining: number; resetTimeIso?: string }) {
  return attemptedResult([
    {
      accounting: {
        resultType: "quota",
        acquisitionMethod: "remote_api",
        ownership: "maintained",
        authority: "provider_reported",
      },
      name: "Chutes",
      percentRemaining: result.percentRemaining,
      resetTimeIso: result.resetTimeIso,
    },
  ]);
}

export const chutesProvider: QuotaProvider = {
  id: "chutes",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    const fromSource = await isAvailableFromCredentials(ctx, "chutes", "authoritative");
    if (fromSource !== undefined) return fromSource;
    const providerAvailable = await isCanonicalProviderAvailable({
      ctx,
      providerId: "chutes",
      fallbackOnError: false,
    });
    if (providerAvailable) return true;

    return await hasChutesApiKeyConfigured();
  },

  matchesCurrentModel(model: string): boolean {
    return modelProviderIncludesAny(model, ["chutes"]);
  },

  async fetch(
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ): Promise<QuotaProviderResult> {
    const injected = await fetchInjectedCredentials({
      ctx,
      cacheContext,
      providerId: "chutes",
      mode: "authoritative",
      queryApiKey: async (apiKey, label) =>
        mapNullableProviderResult(
          await queryChutesQuota({ requestTimeoutMs: ctx.config?.requestTimeoutMs, apiKey }),
          { errorLabel: label, onSuccess: mapChutesSuccess },
        ),
    });
    if (injected) return injected;

    const diagnostics = await getChutesKeyDiagnostics().catch(() => ({
      configured: false,
      source: null,
      checkedPaths: [],
    }));
    const result = await queryChutesQuota({ requestTimeoutMs: ctx.config?.requestTimeoutMs });
    const providerResult = mapNullableProviderResult(result, {
      errorLabel: "Chutes",
      onSuccess: mapChutesSuccess,
    });
    const detail = `configured=${diagnostics.configured ? "true" : "false"}${diagnostics.source ? ` source=${diagnostics.source}` : ""}${diagnostics.checkedPaths.length > 0 ? ` checked=${diagnostics.checkedPaths.join(" | ")}` : ""}`;
    return withStatusDetails(providerResult, [{ key: "chutes api key", value: detail }]);
  },
};
