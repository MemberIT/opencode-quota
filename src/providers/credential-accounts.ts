import { createHash } from "node:crypto";

import {
  mapCredentialAccounts,
  type ResolvedCredential,
  resolveNativeOrLocalCredentials,
  resolveProviderCredentialSnapshot,
} from "../lib/credential-source.js";
import type {
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
} from "../lib/entries.js";
import { attemptedErrorResult, attemptedResult, notAttemptedResult } from "./result-helpers.js";

export async function injectedCredentials(
  ctx: QuotaProviderContext,
  providerId: string,
  cacheContext: QuotaProviderCacheContext | undefined,
  mode: "authoritative" | "local-if-empty",
): Promise<readonly ResolvedCredential[] | undefined> {
  if (mode === "local-if-empty") {
    return resolveNativeOrLocalCredentials(ctx, providerId, cacheContext);
  }
  return resolveProviderCredentialSnapshot(ctx, providerId, cacheContext);
}

export async function isAvailableFromCredentials(
  ctx: QuotaProviderContext,
  providerId: string,
  mode: "authoritative" | "local-if-empty",
): Promise<boolean | undefined> {
  if (!ctx.credentialSource) return undefined;
  const snapshot = await ctx.credentialSource.resolve(providerId);
  if (mode === "local-if-empty" && snapshot.length === 0) return undefined;
  return snapshot.length > 0;
}

/**
 * Single-account display label for native credentials: the provider display
 * name, qualified by the connection label only when they differ.
 */
export function composeAccountLabel(providerLabel: string, credentialLabel: string): string {
  return credentialLabel === providerLabel
    ? providerLabel
    : `${providerLabel} (${credentialLabel})`;
}

export function stampCredentialSourceId(
  result: QuotaProviderResult,
  credential: ResolvedCredential,
): QuotaProviderResult {
  return {
    ...result,
    entries: result.entries.map((entry) => {
      const nestedSourceId = entry.accounting.sourceId;
      const sourceId =
        nestedSourceId === undefined
          ? credential.sourceId
          : createHash("sha256")
              .update(`credential-entry-v1\0${credential.sourceId}\0${nestedSourceId}`)
              .digest("hex");
      return {
        ...entry,
        accounting: {
          ...entry.accounting,
          sourceId,
        },
      };
    }),
  };
}

async function fetchOneCredential(params: {
  credential: ResolvedCredential;
  queryApiKey?: (apiKey: string, label: string) => Promise<QuotaProviderResult>;
  queryOAuth?: (
    access: string,
    label: string,
    oauth: { refresh?: string; expires?: number; metadata?: Readonly<Record<string, unknown>> },
  ) => Promise<QuotaProviderResult>;
}): Promise<QuotaProviderResult> {
  const { credential } = params;
  if (credential.material.type === "invalid") {
    return attemptedErrorResult(credential.label, credential.material.error);
  }
  if (credential.material.type === "api-key") {
    if (!params.queryApiKey) {
      return attemptedErrorResult(credential.label, "Unsupported credential type");
    }
    return stampCredentialSourceId(
      await params.queryApiKey(credential.material.apiKey, credential.label),
      credential,
    );
  }
  if (!params.queryOAuth) {
    return attemptedErrorResult(credential.label, "Unsupported credential type");
  }
  return stampCredentialSourceId(
    await params.queryOAuth(credential.material.access, credential.label, {
      refresh: credential.material.refresh,
      expires: credential.material.expires,
      metadata: credential.material.metadata ?? credential.metadata,
    }),
    credential,
  );
}

export async function fetchInjectedCredentials(params: {
  ctx: QuotaProviderContext;
  cacheContext?: QuotaProviderCacheContext;
  providerId: string;
  mode: "authoritative" | "local-if-empty";
  queryApiKey?: (apiKey: string, label: string) => Promise<QuotaProviderResult>;
  queryOAuth?: (
    access: string,
    label: string,
    oauth: { refresh?: string; expires?: number; metadata?: Readonly<Record<string, unknown>> },
  ) => Promise<QuotaProviderResult>;
}): Promise<QuotaProviderResult | undefined> {
  const snapshot = await injectedCredentials(
    params.ctx,
    params.providerId,
    params.cacheContext,
    params.mode,
  );
  if (!snapshot) return undefined;
  if (snapshot.length === 0) return notAttemptedResult();

  const results = await mapCredentialAccounts(snapshot, (credential) =>
    fetchOneCredential({
      credential,
      queryApiKey: params.queryApiKey,
      queryOAuth: params.queryOAuth,
    }),
  );
  if (results.length === 1) return results[0];
  return attemptedResult(
    results.flatMap((result) => result.entries),
    results.flatMap((result) => result.errors),
  );
}
