import type { Plugin } from "@opencode/plugin";

import {
  type CredentialMaterial,
  type CredentialOrigin,
  type CredentialSource,
  credentialSecretFingerprint,
  integrationMatchesProvider,
  isExpiredOAuth,
  opaqueCredentialSourceId,
  type ResolvedCredential,
  sanitizeCredentialLabel,
} from "../lib/credential-source.js";
import { sanitizeSingleLineDisplayText } from "../lib/display-sanitize.js";

type V2Connection =
  | { type: "credential"; id: string; label: string }
  | { type: "env"; name: string };

type V2CredentialValue =
  | { type: "key"; key: string; metadata?: Record<string, unknown> }
  | {
      type: "oauth";
      methodID: string;
      refresh: string;
      access: string;
      expires: number;
      metadata?: Record<string, unknown>;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asMetadata(value: unknown): Record<string, unknown> | undefined {
  const record = asRecord(value);
  return record ?? undefined;
}

function asConnection(value: unknown): V2Connection | null {
  const record = asRecord(value);
  if (!record) return null;
  if (record.type === "credential" && typeof record.id === "string") {
    return {
      type: "credential",
      id: record.id,
      label: typeof record.label === "string" ? record.label : "",
    };
  }
  if (record.type === "env" && typeof record.name === "string") {
    return { type: "env", name: record.name };
  }
  return null;
}

function asCredentialValue(value: unknown): V2CredentialValue | null {
  const record = asRecord(value);
  if (!record) return null;
  if (record.type === "key" && typeof record.key === "string" && record.key.trim().length > 0) {
    return { type: "key", key: record.key.trim(), metadata: asMetadata(record.metadata) };
  }
  if (
    record.type === "oauth" &&
    typeof record.access === "string" &&
    record.access.trim().length > 0 &&
    typeof record.methodID === "string" &&
    typeof record.refresh === "string" &&
    typeof record.expires === "number"
  ) {
    return {
      type: "oauth",
      methodID: record.methodID,
      refresh: record.refresh,
      access: record.access.trim(),
      expires: record.expires,
      metadata: asMetadata(record.metadata),
    };
  }
  return null;
}

function toMaterial(value: V2CredentialValue): CredentialMaterial {
  if (value.type === "key") {
    return { type: "api-key", apiKey: value.key, metadata: value.metadata };
  }
  if (isExpiredOAuth(value.expires) && value.refresh.trim().length === 0) {
    return { type: "invalid", error: "Credential expired" };
  }
  return {
    type: "oauth",
    access: value.access,
    refresh: value.refresh,
    expires: value.expires,
    metadata: value.metadata,
  };
}

function originFor(connection: V2Connection): CredentialOrigin {
  return connection.type === "credential" ? "native-integration" : "env";
}

function labelFor(connection: V2Connection, integrationName: string): string {
  if (connection.type === "credential") {
    return sanitizeCredentialLabel(connection.label, integrationName);
  }
  const integrationLabel = sanitizeCredentialLabel(integrationName, connection.name);
  const envLabel = sanitizeCredentialLabel(connection.name, "env");
  return `${integrationLabel} (${envLabel})`;
}

export function createV2CredentialSource(
  integration: Plugin.Context["integration"],
): CredentialSource {
  return {
    async resolve(providerId: string): Promise<readonly ResolvedCredential[]> {
      let listed: unknown;
      try {
        listed = await integration.list();
      } catch {
        throw new Error("Failed to list integrations");
      }

      const payload = asRecord(listed);
      const integrations = Array.isArray(payload?.data) ? payload.data : [];
      const resolved: ResolvedCredential[] = [];
      const seenSecrets = new Set<string>();
      const seenConnections = new Set<string>();

      const matching = integrations.flatMap((item) => {
        const record = asRecord(item);
        if (!record || typeof record.id !== "string") return [];
        if (!integrationMatchesProvider(record.id, providerId)) return [];
        const name = typeof record.name === "string" ? record.name : record.id;
        const connections = Array.isArray(record.connections)
          ? record.connections
              .map(asConnection)
              .filter((connection): connection is V2Connection => connection !== null)
          : [];
        return connections.map((connection) => ({
          connection,
          integrationName: name,
          native: connection.type === "credential",
        }));
      });

      matching.sort((left, right) => Number(right.native) - Number(left.native));

      for (const item of matching) {
        const connectionId =
          item.connection.type === "credential"
            ? `credential:${item.connection.id}`
            : `env:${item.connection.name}`;
        if (seenConnections.has(connectionId)) continue;
        seenConnections.add(connectionId);

        let value: V2CredentialValue | null = null;
        try {
          value = asCredentialValue(await integration.connection.resolve(item.connection));
        } catch {
          resolved.push({
            sourceId: opaqueCredentialSourceId({
              providerId,
              secret:
                item.connection.type === "credential" ? item.connection.id : item.connection.name,
              kind: "api-key",
            }),
            label: labelFor(item.connection, item.integrationName),
            providerId,
            origin: originFor(item.connection),
            material: {
              type: "invalid",
              error: sanitizeSingleLineDisplayText("Failed to resolve credential"),
            },
          });
          continue;
        }
        if (!value) continue;

        const material = toMaterial(value);
        const fingerprint = credentialSecretFingerprint(material);
        if (fingerprint && seenSecrets.has(fingerprint)) continue;
        if (fingerprint) seenSecrets.add(fingerprint);

        const secret =
          material.type === "api-key"
            ? material.apiKey
            : material.type === "oauth"
              ? material.access
              : item.connection.type === "credential"
                ? item.connection.id
                : item.connection.name;

        resolved.push({
          sourceId: opaqueCredentialSourceId({
            providerId,
            secret,
            kind: material.type === "oauth" ? "oauth" : "api-key",
          }),
          label: labelFor(item.connection, item.integrationName),
          providerId,
          origin: originFor(item.connection),
          material,
          ...(value.metadata ? { metadata: value.metadata } : {}),
        });
      }

      return resolved;
    },
  };
}
