/**
 * OpenCode Quota Plugin
 *
 * Shows quota status in OpenCode without LLM invocation.
 *
 * @packageDocumentation
 */

import type { Plugin as V2Plugin } from "@opencode/plugin";
import type { Plugin as V1Plugin } from "@opencode-ai/plugin";

// The host selects an adapter before its SDK is loaded. A V1 installation
// must not execute V2 modules, and a V2 installation must not execute V1 modules.
export const QuotaToastPlugin: V1Plugin = async (...args) => {
  const { QuotaToastPlugin: server } = await import("./plugin.js");
  return server(...args);
};

const pluginModule = {
  id: "@slkiser/opencode-quota",
  server: QuotaToastPlugin,
  async setup(context: V2Plugin.Context) {
    const { setupV2Server } = await import("./v2/server.js");
    return setupV2Server(context);
  },
};

export default pluginModule;

export type {
  JsonV1Adapter,
  JsonV1Mapping,
  JsonV1Metric,
  JsonV1NumberSource,
  JsonV1Path,
  JsonV1TextSource,
  JsonV1TimestampEncoding,
  JsonV1TimestampSource,
  LocalEstimateQuotaProviderDefinition,
  LocalEstimateWindow,
  QuotaProviderDefinition,
  QuotaProviderRemoteFormat,
  RemoteApiQuotaProviderDefinition,
} from "./lib/quota-providers.js";

// Re-export types for consumers (types are erased at runtime, so safe to export)
export {
  QUOTA_PROVIDER_MODES,
  QUOTA_PROVIDER_REMOTE_FORMATS,
  QUOTA_PROVIDER_WINDOW_TYPES,
  validateQuotaProviders,
} from "./lib/quota-providers.js";
export type {
  CopilotEnterpriseUsageResult,
  CopilotOrganizationUsageResult,
  CopilotQuotaResult,
  GoogleModelId,
  GoogleModelQuota,
  GoogleQuotaResult,
  MaintainerAnnouncementsConfig,
  MiniMaxResult,
  MiniMaxResultEntry,
  PricingSnapshotSource,
  QuotaToastConfig,
  SessionTokenScope,
} from "./lib/types.js";
