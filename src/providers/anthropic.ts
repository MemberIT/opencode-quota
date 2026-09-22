/**
 * Anthropic Claude provider wrapper.
 *
 * Normalizes Claude CLI-exposed quota windows into generic toast entries.
 */

import {
  type AnthropicQuotaResult,
  getAnthropicDiagnostics,
  hasAnthropicCredentialsConfigured,
  queryAnthropicQuota,
} from "../lib/anthropic.js";
import { sanitizeDisplayText } from "../lib/display-sanitize.js";
import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
  QuotaToastEntry,
} from "../lib/entries.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import { fetchInjectedCredentials, isAvailableFromCredentials } from "./credential-accounts.js";
import {
  attemptedErrorResult,
  attemptedResult,
  mapNullableProviderResult,
  notAttemptedResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

export function getAnthropicNoDataMessage(): string {
  return "Quota unavailable via local Claude CLI or OAuth credentials";
}

function mapAnthropicQuota(
  result: AnthropicQuotaResult,
  group: string,
  acquisitionMethod: QuotaToastEntry["accounting"]["acquisitionMethod"],
): QuotaProviderResult {
  const accounting = {
    resultType: "quota" as const,
    acquisitionMethod,
    ownership: "maintained" as const,
    authority: "provider_reported" as const,
  };
  const entries: QuotaToastEntry[] = [
    {
      accounting: { ...accounting },
      name: `${group} 5h`,
      group,
      label: "5h:",
      percentRemaining: result.five_hour.percentRemaining,
      resetTimeIso: result.five_hour.resetTimeIso,
    },
    {
      accounting: { ...accounting },
      name: `${group} Weekly`,
      group,
      label: "Weekly:",
      percentRemaining: result.seven_day.percentRemaining,
      resetTimeIso: result.seven_day.resetTimeIso,
    },
  ];

  if (result.extra_usage) {
    entries.push({
      accounting: { ...accounting },
      name: `${group} Usage Credits`,
      group: `${group} Usage Credits`,
      label: "Monthly:",
      percentRemaining: result.extra_usage.percentRemaining,
    });
  }

  if (result.fable_weekly) {
    entries.push({
      accounting: { ...accounting },
      name: `${group} Fable Weekly`,
      group,
      label: "Fable:",
      semantic: {
        metric: { kind: "named", name: "Fable weekly" },
        prominence: "primary",
      },
      percentRemaining: result.fable_weekly.percentRemaining,
      resetTimeIso: result.fable_weekly.resetTimeIso,
    });
  }

  return attemptedResult(entries);
}

export const anthropicProvider: QuotaProvider = {
  id: "anthropic",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    const fromSource = await isAvailableFromCredentials(ctx, "anthropic", "local-if-empty");
    if (fromSource !== undefined) return fromSource;

    const providerAvailable = await isCanonicalProviderAvailable({
      ctx,
      providerId: "anthropic",
      fallbackOnError: false,
    });
    if (!providerAvailable) {
      return false;
    }

    return await hasAnthropicCredentialsConfigured({
      binaryPath: ctx.config?.anthropicBinaryPath,
    });
  },

  matchesCurrentModel(model: string): boolean {
    return model.toLowerCase().startsWith("anthropic/");
  },

  async fetch(
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ): Promise<QuotaProviderResult> {
    const injected = await fetchInjectedCredentials({
      ctx,
      cacheContext,
      providerId: "anthropic",
      mode: "local-if-empty",
      queryOAuth: async (access, label) =>
        mapNullableProviderResult(
          await queryAnthropicQuota({
            accessToken: access,
            requestTimeoutMs: ctx.config?.requestTimeoutMs,
          }),
          {
            errorLabel: label,
            onSuccess: (result) => mapAnthropicQuota(result, label, "remote_api"),
          },
        ),
    });
    if (injected) return injected;

    const options = {
      binaryPath: ctx.config?.anthropicBinaryPath,
      requestTimeoutMs: ctx.config?.requestTimeoutMs,
    };
    let statusDetails;
    let acquisitionMethod: QuotaToastEntry["accounting"]["acquisitionMethod"] = "local_cli";
    try {
      const diagnostics = await getAnthropicDiagnostics(options);
      const quota = diagnostics.quotaSupported ? diagnostics.quota : undefined;
      if (diagnostics.quotaSupported && diagnostics.quotaSource !== "claude-auth-status-json") {
        acquisitionMethod = "remote_api";
      }
      statusDetails = statusDetailsFromRecord({
        cli_installed: diagnostics.installed ? "true" : "false",
        cli_version: diagnostics.version ?? "(none)",
        auth_status: diagnostics.authStatus,
        quota_supported: diagnostics.quotaSupported ? "true" : "false",
        quota_source: diagnostics.quotaSource === "none" ? "(none)" : diagnostics.quotaSource,
        oauth_credential_source: diagnostics.oauthCredentialSource ?? "(none)",
        checked_commands: diagnostics.checkedCommands.join(" | ") || "(none)",
        message: diagnostics.message,
        five_hour_remaining: quota
          ? `${quota.five_hour.percentRemaining}% reset_at=${quota.five_hour.resetTimeIso ?? "(none)"}`
          : undefined,
        seven_day_remaining: quota
          ? `${quota.seven_day.percentRemaining}% reset_at=${quota.seven_day.resetTimeIso ?? "(none)"}`
          : undefined,
        fable_weekly_remaining: quota?.fable_weekly
          ? `${quota.fable_weekly.percentRemaining}% reset_at=${quota.fable_weekly.resetTimeIso ?? "(none)"}`
          : undefined,
      });
    } catch (error) {
      statusDetails = statusDetailsFromRecord({
        cli_installed: "false",
        message: `failed to probe Claude CLI: ${sanitizeDisplayText(error instanceof Error ? error.message : String(error))}`,
      });
    }

    const result = await queryAnthropicQuota(options);
    if (!result) {
      return withStatusDetails(notAttemptedResult(), statusDetails);
    }

    if (!result.success) {
      return withStatusDetails(attemptedErrorResult("Claude", result.error), statusDetails);
    }

    return withStatusDetails(mapAnthropicQuota(result, "Claude", acquisitionMethod), statusDetails);
  },
};
