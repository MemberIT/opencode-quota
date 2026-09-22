/**
 * xAI SuperGrok provider wrapper.
 */

import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderMatchContext,
  QuotaProviderResult,
} from "../lib/entries.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import { modelProviderMatchesRuntimeId } from "../lib/provider-model-matching.js";
import {
  DEFAULT_XAI_AUTH_CACHE_MAX_AGE_MS,
  hasXaiOAuthCached,
  periodKindLabel,
  queryXaiQuota,
  type XaiResult,
} from "../lib/xai.js";
import { fetchInjectedCredentials, isAvailableFromCredentials } from "./credential-accounts.js";
import { attemptedResult, mapNullableProviderResult } from "./result-helpers.js";

function mapXaiSuccess(result: Extract<NonNullable<XaiResult>, { success: true }>) {
  const period = periodKindLabel(result.window.kind);
  return attemptedResult(
    [
      {
        accounting: {
          resultType: "quota" as const,
          acquisitionMethod: "remote_api" as const,
          ownership: "maintained" as const,
          authority: "provider_reported" as const,
        },
        name: `${result.label} ${period}`,
        group: result.label,
        label: `${period}:`,
        percentRemaining: result.window.percentRemaining,
        resetTimeIso: result.window.resetTimeIso,
        ...(result.window.fixedWindow ? { fixedWindow: result.window.fixedWindow } : {}),
      },
    ],
    [],
    { singleWindowDisplayName: result.label },
  );
}

export const xaiProvider: QuotaProvider = {
  id: "xai",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    const fromSource = await isAvailableFromCredentials(ctx, "xai", "authoritative");
    if (fromSource !== undefined) return fromSource;
    const providerAvailable = await isCanonicalProviderAvailable({
      ctx,
      providerId: "xai",
      fallbackOnError: false,
    });
    if (providerAvailable) return hasXaiOAuthCached({ maxAgeMs: 0 });

    return hasXaiOAuthCached({ maxAgeMs: DEFAULT_XAI_AUTH_CACHE_MAX_AGE_MS });
  },

  matchesCurrentModel(model: string, context?: QuotaProviderMatchContext): boolean {
    if (context?.currentProviderID) {
      return context.currentProviderID.trim().toLowerCase() === "xai";
    }
    return modelProviderMatchesRuntimeId(model, "xai");
  },

  async fetch(
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ): Promise<QuotaProviderResult> {
    const injected = await fetchInjectedCredentials({
      ctx,
      cacheContext,
      providerId: "xai",
      mode: "authoritative",
      queryOAuth: async (access, label) =>
        mapNullableProviderResult(
          await queryXaiQuota({
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
            accessToken: access,
          }),
          { errorLabel: label, onSuccess: mapXaiSuccess },
        ),
      queryApiKey: async (apiKey, label) =>
        mapNullableProviderResult(
          await queryXaiQuota({
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
            accessToken: apiKey,
          }),
          { errorLabel: label, onSuccess: mapXaiSuccess },
        ),
    });
    if (injected) return injected;

    const result = await queryXaiQuota({ requestTimeoutMs: ctx.config?.requestTimeoutMs });
    return mapNullableProviderResult(result, {
      errorLabel: "xAI",
      onSuccess: mapXaiSuccess,
    });
  },
};
