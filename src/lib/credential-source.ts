import { createHash } from "node:crypto";

import { sanitizeSingleLineDisplayText } from "./display-sanitize.js";
import { mapWithConcurrency } from "./map-with-concurrency.js";
import {
  composeResolvedAuthIdentities,
  deriveResolvedAuthIdentity,
  type ResolvedAuthIdentity,
} from "./resolved-auth-identity.js";

type CredentialRequestContext = {
  credentialSource?: CredentialSource;
};

type CredentialCacheContext = {
  credentialSnapshot?: readonly ResolvedCredential[];
};

export const CREDENTIAL_FANOUT_CONCURRENCY = 3;

export type CredentialOrigin = "native-integration" | "env" | "config" | "auth.json";

export type CredentialMetadata = Readonly<Record<string, unknown>>;

export type OAuthCredentialDetails = {
  refresh?: string;
  expires?: number;
  metadata?: CredentialMetadata;
};

export type CredentialMaterial =
  | { type: "api-key"; apiKey: string; metadata?: CredentialMetadata }
  | ({ type: "oauth"; access: string } & OAuthCredentialDetails)
  | { type: "invalid"; error: string };

export interface ResolvedCredential {
  sourceId: string;
  label: string;
  providerId: string;
  origin: CredentialOrigin;
  material: CredentialMaterial;
  metadata?: CredentialMetadata;
}

export interface CredentialSource {
  resolve(providerId: string): Promise<readonly ResolvedCredential[]>;
}

/**
 * OpenCode integration ids that map onto a canonical quota provider.
 * Unlisted providers match `integration.id === providerId`.
 */
export const INTEGRATION_AUTH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["anthropic"],
  copilot: ["copilot", "github-copilot", "github"],
  openai: ["openai", "chatgpt", "codex"],
  openrouter: ["openrouter"],
  kilo: ["kilo"],
  synthetic: ["synthetic"],
  chutes: ["chutes"],
  zai: ["zai", "zai-coding-plan", "glm"],
  zhipu: ["zhipu", "zhipu-coding-plan", "zhipuai-coding-plan", "glm-coding-plan"],
  nanogpt: ["nanogpt"],
  "minimax-coding-plan": ["minimax", "minimax-coding-plan"],
  "minimax-china-coding-plan": ["minimax-china", "minimax-china-coding-plan"],
  "kimi-code-plan-global": ["kimi-code-plan-global"],
  "kimi-code-plan-cn": ["kimi-code-plan-cn", "kimi-for-coding", "kimi-code", "kimi"],
  deepseek: ["deepseek"],
  xai: ["xai"],
  "opencode-go": ["opencode-go", "opencode"],
  "ollama-cloud": ["ollama-cloud"],
  "alibaba-coding-plan": ["alibaba", "alibaba-coding-plan"],
  "google-antigravity": ["google-antigravity", "antigravity"],
  "google-agy": ["google-agy", "opencode-agy-auth", "google-agy-auth"],
  "google-gemini-cli": ["google-gemini-cli", "gemini-cli", "opencode-gemini-auth", "gemini"],
};

export type NativeCredentialProviderMode = "authoritative" | "local-if-empty" | "local-estimate";

/**
 * Only these families consume `credentialSnapshot` in provider fetches.
 * Every other provider retains its native V1/local credential identity.
 */
export const NATIVE_CREDENTIAL_PROVIDER_MODES: Readonly<
  Record<string, NativeCredentialProviderMode>
> = {
  anthropic: "local-if-empty",
  copilot: "local-if-empty",
  openai: "authoritative",
  openrouter: "authoritative",
  kilo: "authoritative",
  synthetic: "authoritative",
  chutes: "authoritative",
  "google-antigravity": "local-if-empty",
  "google-gemini-cli": "local-if-empty",
  "google-agy": "local-if-empty",
  zai: "authoritative",
  zhipu: "authoritative",
  nanogpt: "authoritative",
  "minimax-coding-plan": "authoritative",
  "minimax-china-coding-plan": "authoritative",
  "kimi-code-plan-global": "authoritative",
  "kimi-code-plan-cn": "authoritative",
  deepseek: "authoritative",
  xai: "authoritative",
  "opencode-go": "authoritative",
  "ollama-cloud": "authoritative",
  "alibaba-coding-plan": "local-estimate",
};

export function nativeCredentialModeForProvider(
  providerId: string,
): NativeCredentialProviderMode | undefined {
  return NATIVE_CREDENTIAL_PROVIDER_MODES[providerId];
}

export function integrationIdsForProvider(providerId: string): readonly string[] {
  return INTEGRATION_AUTH_ALIASES[providerId] ?? [providerId];
}

export function integrationMatchesProvider(integrationId: string, providerId: string): boolean {
  return integrationIdsForProvider(providerId).includes(integrationId);
}

export function opaqueCredentialSourceId(params: {
  providerId: string;
  secret: string;
  kind: "api-key" | "oauth";
}): string {
  return createHash("sha256")
    .update(`cred-v1\0${params.providerId}\0${params.kind}\0${params.secret}`)
    .digest("hex");
}

export function credentialSecretFingerprint(material: CredentialMaterial): string | null {
  if (material.type === "api-key") {
    return createHash("sha256").update(`api-key\0${material.apiKey}`).digest("hex");
  }
  if (material.type === "oauth") {
    return createHash("sha256").update(`oauth\0${material.access}`).digest("hex");
  }
  return null;
}

export function sanitizeCredentialLabel(label: string, fallback: string): string {
  const sanitized = sanitizeSingleLineDisplayText(label);
  if (sanitized.length > 0) return sanitized;
  const sanitizedFallback = sanitizeSingleLineDisplayText(fallback);
  return sanitizedFallback.length > 0 ? sanitizedFallback : "Credential";
}

export function isExpiredOAuth(expires: number | undefined, nowMs = Date.now()): boolean {
  if (expires === undefined) return false;
  const expiresMs = expires < 1_000_000_000_000 ? expires * 1000 : expires;
  return expiresMs <= nowMs;
}

/**
 * `undefined` means no injected source (V1 fallback).
 * An array, including empty, means the source is authoritative for this request.
 */
export async function resolveProviderCredentialSnapshot(
  ctx: CredentialRequestContext,
  providerId: string,
  cacheContext?: CredentialCacheContext,
): Promise<readonly ResolvedCredential[] | undefined> {
  if (cacheContext?.credentialSnapshot) return cacheContext.credentialSnapshot;
  if (!ctx.credentialSource) return undefined;
  return ctx.credentialSource.resolve(providerId);
}

/** Local CLI/external providers keep their V1 path when native integrations are empty. */
export async function resolveNativeOrLocalCredentials(
  ctx: CredentialRequestContext,
  providerId: string,
  cacheContext?: CredentialCacheContext,
): Promise<readonly ResolvedCredential[] | undefined> {
  const snapshot = await resolveProviderCredentialSnapshot(ctx, providerId, cacheContext);
  if (!snapshot || snapshot.length === 0) return undefined;
  return snapshot;
}

export async function deriveCredentialSnapshotIdentity(
  providerId: string,
  snapshot: readonly ResolvedCredential[],
): Promise<ResolvedAuthIdentity | null> {
  if (snapshot.length === 0) return null;

  const identities = await Promise.all(
    snapshot.map((credential) =>
      deriveResolvedAuthIdentity({
        providerId,
        principal: {
          kind: "stable-id",
          value:
            credential.material.type === "invalid"
              ? `invalid:${credential.sourceId}`
              : credential.sourceId,
        },
      }),
    ),
  );
  if (identities.some((identity) => identity === null)) return null;
  if (identities.length === 1) return identities[0]!;
  return composeResolvedAuthIdentities({
    providerId,
    identities: identities as ResolvedAuthIdentity[],
  });
}

export async function mapCredentialAccounts<T>(
  credentials: readonly ResolvedCredential[],
  map: (credential: ResolvedCredential, index: number) => Promise<T>,
): Promise<T[]> {
  return mapWithConcurrency(credentials, CREDENTIAL_FANOUT_CONCURRENCY, map);
}
