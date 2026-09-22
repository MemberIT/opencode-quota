import type { QuotaToastError } from "../lib/entries.js";
import type { GoogleAccountError } from "../lib/types.js";

export type GoogleAccountLabelStyle = "fixedGmailHint" | "domainHint";

function getGoogleAccountLocalPart(email: string): string {
  const [local = email] = email.split("@");
  return local || email;
}

export function formatGoogleAccountLabel(
  email: string | undefined,
  _style: GoogleAccountLabelStyle,
): string {
  if (!email) return "Unknown";

  return `${getGoogleAccountLocalPart(email).slice(0, 3)}…`;
}

export function createGoogleAccountLabelMap(
  emails: readonly (string | undefined)[],
  style: GoogleAccountLabelStyle,
): ReadonlyMap<string, string> {
  const uniqueEmails = [...new Set(emails.filter((email): email is string => Boolean(email)))];
  const labels = new Map(
    uniqueEmails.map((email) => [email, formatGoogleAccountLabel(email, style)]),
  );
  const emailsByLabel = new Map<string, string[]>();

  for (const email of uniqueEmails) {
    const label = labels.get(email)!;
    emailsByLabel.set(label, [...(emailsByLabel.get(label) ?? []), email]);
  }

  for (const collidingEmails of emailsByLabel.values()) {
    if (collidingEmails.length < 2) continue;

    const localParts = collidingEmails.map(getGoogleAccountLocalPart);
    const distinctLocalParts = [...new Set(localParts)];
    const maxLength = Math.max(...distinctLocalParts.map((local) => local.length));
    let prefixLength = distinctLocalParts.length === 1 ? maxLength : 4;
    while (
      prefixLength <= maxLength &&
      new Set(distinctLocalParts.map((local) => local.slice(0, prefixLength))).size <
        distinctLocalParts.length
    ) {
      prefixLength += 1;
    }

    const emailsByPrefix = new Map<string, string[]>();
    collidingEmails.forEach((email, index) => {
      const local = localParts[index]!;
      const prefix = local.slice(0, Math.min(prefixLength, local.length));
      emailsByPrefix.set(prefix, [...(emailsByPrefix.get(prefix) ?? []), email]);
    });
    for (const [prefix, matchingEmails] of emailsByPrefix) {
      matchingEmails.forEach((email, index) => {
        labels.set(email, `${prefix}…${matchingEmails.length > 1 ? ` ${index + 1}` : ""}`);
      });
    }
  }

  return labels;
}

export function formatGoogleAccountErrors(
  errors: readonly GoogleAccountError[] | undefined,
  style: GoogleAccountLabelStyle,
  labels?: ReadonlyMap<string, string>,
): QuotaToastError[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((error) => ({
    label:
      (error.email && labels?.get(error.email)) ?? formatGoogleAccountLabel(error.email, style),
    message: error.error,
  }));
}

export type InjectedGoogleQuotaAccount = {
  email?: string;
  refreshToken?: string;
  projectId?: string;
  accessToken?: string;
  expiresAt?: number;
};

function metadataString(
  metadata: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function injectedGoogleAccount(
  access: string,
  label: string,
  oauth: {
    refresh?: string;
    expires?: number;
    metadata?: Readonly<Record<string, unknown>>;
  },
): InjectedGoogleQuotaAccount {
  const parts = (oauth.refresh ?? "").split("|");
  const refreshToken = parts[0]?.trim() || oauth.refresh;
  const projectId =
    metadataString(oauth.metadata, "projectId") ??
    metadataString(oauth.metadata, "managedProjectId") ??
    metadataString(oauth.metadata, "quotaProjectId") ??
    (parts[2]?.trim() || parts[1]?.trim());
  const email =
    metadataString(oauth.metadata, "email") ??
    metadataString(oauth.metadata, "accountEmail") ??
    label;
  return {
    accessToken: access,
    ...(refreshToken ? { refreshToken } : {}),
    ...(projectId ? { projectId } : {}),
    ...(email ? { email } : {}),
    ...(typeof oauth.expires === "number" ? { expiresAt: oauth.expires } : {}),
  };
}
