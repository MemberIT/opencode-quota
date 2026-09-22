import type { Plugin } from "@opencode/plugin";

import { findGitWorktreeRoot, getEffectiveConfigRoot } from "../lib/config-file-utils.js";
import type { CredentialSource } from "../lib/credential-source.js";
import { sanitizeDisplayText } from "../lib/display-sanitize.js";
import type { OpenCodeTokenStorage } from "../lib/opencode-storage.js";
import { createV2TokenStorage } from "../lib/opencode-storage-v2.js";
import {
  buildQuotaDialogCommandOutput,
  isQuotaDialogCommand,
  type NativeQuotaTuiDiagnostics,
  QUOTA_DIALOG_COMMANDS,
  type QuotaDialogCommandId,
  type QuotaDialogCommandOutputResult,
} from "../lib/quota-dialog-commands.js";
import { collectQuotaRenderData } from "../lib/quota-render-data.js";
import {
  type QuotaRuntimeClient,
  type ResolveQuotaRuntimeContextParams,
  resolveQuotaRuntimeContext,
} from "../lib/quota-runtime-context.js";
import type { SessionTokenError } from "../lib/quota-status.js";
import { disposeQuotaTelemetryOwner } from "../lib/quota-telemetry.js";
import { createQuotaToastRuntime, type QuotaToastRuntime } from "../lib/quota-toast-runtime.js";
import { buildSidebarQuotaPanelLines } from "../lib/tui-sidebar-format.js";
import { createV2CredentialSource } from "./credentials.js";
import {
  type QuotaRpcCommandInput,
  type QuotaRpcNotification,
  type QuotaRpcSnapshot,
  type QuotaRpcSnapshotInput,
  quotaRpc,
} from "./rpc.js";

const TUI_SNAPSHOT_REFRESH_INTERVAL_MS = 60_000;
const SNAPSHOT_TITLE = "Quota";

type RuntimeInjection = {
  client: QuotaRuntimeClient;
  roots: ResolveQuotaRuntimeContextParams["roots"];
  credentialSource: CredentialSource;
  tokenStorage: OpenCodeTokenStorage;
};

const PUBLIC_RPC_FAILURE = "Quota request failed";
const PUBLIC_UNKNOWN_COMMAND = "Unknown quota command";
const SAFE_LOG_KEYS: Record<string, true> = {
  detected: true,
  configLoaded: true,
  minIntervalMs: true,
  showOnIdle: true,
  showOnQuestion: true,
  showOnCompact: true,
  showOnBothFail: true,
};

function sanitizeLogExtra(extra: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(SAFE_LOG_KEYS)) {
    const value = extra[key];
    if (typeof value === "number" && Number.isFinite(value)) sanitized[key] = value;
    else if (typeof value === "boolean") sanitized[key] = value;
  }
  return sanitized;
}

async function disposeOwned(owned: ReadonlyArray<{ dispose: () => Promise<void> }>): Promise<void> {
  for (const registration of [...owned].reverse()) {
    try {
      await registration.dispose();
    } catch {
      // Continue releasing the remaining registrations.
    }
  }
}

function createHostClient(ctx: Plugin.Context): QuotaRuntimeClient {
  return {
    config: {
      providers: async () => {
        const listed = await ctx.provider.list();
        const ids = new Set<string>();
        for (const provider of listed.data) {
          ids.add(provider.id);
          if (provider.canonical) ids.add(provider.canonical);
          if (provider.integrationID) ids.add(provider.integrationID);
        }
        return {
          data: {
            providers: [...ids].map((id) => ({ id })),
          },
        };
      },
    },
    session: {
      get: async ({ path }: { path: { id: string } }) => {
        const session = await ctx.session.get({ sessionID: path.id });
        return { data: session };
      },
    },
  } as QuotaRuntimeClient;
}

export async function setupV2Server(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const owned: Array<{ dispose: () => Promise<void> }> = [];
  const abort = new AbortController();
  let cleaned = false;
  let quotaToastRuntime: QuotaToastRuntime | undefined;

  const directory = ctx.location.directory || process.cwd();
  const workspaceRoot = findGitWorktreeRoot(directory) ?? directory;
  const roots = {
    workspaceRoot,
    configRoot: getEffectiveConfigRoot(workspaceRoot),
    fallbackDirectory: directory,
  };
  const client = createHostClient(ctx);
  const credentialSource = createV2CredentialSource(ctx.integration);
  const tokenStorage = createV2TokenStorage();
  const injection: RuntimeInjection = { client, roots, credentialSource, tokenStorage };

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    abort.abort();
    quotaToastRuntime?.dispose();
    await disposeOwned(owned);
    disposeQuotaTelemetryOwner(client);
  };

  let lastSessionTokenError: SessionTokenError | undefined;
  let emitNotification: ((payload: QuotaRpcNotification) => Promise<void>) | undefined;
  let emitRefresh: ((sessionID: string) => Promise<void>) | undefined;
  let emitOutput:
    | ((result: QuotaDialogCommandOutputResult, sessionID?: string) => Promise<void>)
    | undefined;

  const log = async (message: string, extra?: Record<string, unknown>) => {
    const line = `[opencode-quota] ${sanitizeDisplayText(message)}`;
    if (extra) console.info(line, sanitizeLogExtra(extra));
    else console.info(line);
  };

  async function resolveSessionMeta(sessionID: string) {
    try {
      const session = await ctx.session.get({ sessionID });
      const providerID = session.model?.providerID;
      if (!providerID) return { modelID: session.model?.id };
      try {
        const providers = await ctx.provider.list();
        const provider = providers.data.find((candidate) => candidate.id === providerID);
        return {
          modelID: session.model?.id,
          providerID: provider?.canonical ?? provider?.integrationID ?? providerID,
        };
      } catch {
        return { modelID: session.model?.id, providerID };
      }
    } catch {
      return {};
    }
  }

  async function isSubagentSession(sessionID: string) {
    try {
      const session = await ctx.session.get({ sessionID });
      return Boolean(session.parentID);
    } catch {
      return false;
    }
  }

  async function runDialogCommand(params: {
    command: QuotaDialogCommandId;
    args?: string;
    sessionID?: string;
  }) {
    if (cleaned) throw new Error(PUBLIC_RPC_FAILURE);
    let inventory: string[] = [];
    let discovery: NativeQuotaTuiDiagnostics["discovery"] = "unknown";
    try {
      const plugins = await ctx.plugin.list();
      inventory = plugins.data.flatMap((plugin) => (plugin.id ? [plugin.id] : []));
      if (plugins.data.some((plugin) => plugin.id === quotaRpc.id && plugin.features.tui)) {
        discovery = "automatic";
      }
    } catch {
      // Inventory is advisory; its absence is represented as unknown.
    }
    if (cleaned) throw new Error(PUBLIC_RPC_FAILURE);

    try {
      return await buildQuotaDialogCommandOutput({
        command: params.command,
        arguments: params.args,
        client,
        roots,
        sessionID: params.sessionID,
        resolveSessionMeta,
        lastSessionTokenError,
        setLastSessionTokenError: (error) => {
          lastSessionTokenError = error;
        },
        log,
        credentialSource,
        tokenStorage,
        tuiDiagnostics: {
          kind: "native",
          hostVersion: ctx.app.version,
          entrypoint: "./tui",
          discovery,
          inventory,
          clientLoad: "unknown",
        },
      });
    } catch {
      throw new Error(PUBLIC_RPC_FAILURE);
    }
  }

  async function snapshotHandler(input: QuotaRpcSnapshotInput): Promise<QuotaRpcSnapshot> {
    try {
      const runtime = await resolveQuotaRuntimeContext({
        ...injection,
        sessionID: input.sessionID,
        resolveSessionMeta,
        includeSessionMeta: (config) => config.onlyCurrentModel,
      });
      const enabled = runtime.config.enabled && runtime.config.tuiSidebarPanel.enabled;
      if (!enabled) {
        return {
          enabled: false,
          title: SNAPSHOT_TITLE,
          lines: [],
          refreshIntervalMs: TUI_SNAPSHOT_REFRESH_INTERVAL_MS,
        };
      }
      const collected = await collectQuotaRenderData({
        client: runtime.client,
        config: runtime.config,
        request: {
          sessionID: input.sessionID,
          sessionMeta: runtime.session.sessionMeta,
        },
        surfaceExplicitProviderIssues: false,
        formatStyle: runtime.config.tuiSidebarPanel.formatStyle ?? runtime.config.formatStyle,
        providers: runtime.providers,
        resolveRuntimeProviderIds: runtime.resolveRuntimeProviderIds,
        credentialSource,
        tokenStorage,
      });
      return {
        enabled: true,
        title: SNAPSHOT_TITLE,
        lines: collected.data
          ? buildSidebarQuotaPanelLines({
              data: collected.data,
              config: runtime.config,
            })
          : [],
        refreshIntervalMs: TUI_SNAPSHOT_REFRESH_INTERVAL_MS,
      };
    } catch {
      throw new Error(PUBLIC_RPC_FAILURE);
    }
  }

  async function commandHandler(input: QuotaRpcCommandInput) {
    if (!isQuotaDialogCommand(input.command)) {
      throw new Error(PUBLIC_UNKNOWN_COMMAND);
    }
    return await runDialogCommand({
      command: input.command,
      args: input.args,
      sessionID: input.sessionID,
    });
  }

  try {
    const rpcRegistration = await ctx.rpc.register(quotaRpc, {
      snapshot: async (input, context) => {
        if (cleaned || context.signal.aborted) throw new Error("Quota request cancelled");
        const snapshot = await snapshotHandler((input ?? {}) as QuotaRpcSnapshotInput);
        if (cleaned || context.signal.aborted) throw new Error("Quota request cancelled");
        return snapshot;
      },
      command: async (input, context) => {
        if (cleaned || context.signal.aborted) throw new Error("Quota request cancelled");
        const output = await commandHandler((input ?? {}) as QuotaRpcCommandInput);
        if (cleaned || context.signal.aborted) throw new Error("Quota request cancelled");
        return output;
      },
    });
    owned.push(rpcRegistration);
    emitNotification = async (payload) => {
      if (cleaned) return;
      await rpcRegistration.events.emit("notification", payload);
    };
    emitRefresh = async (sessionID) => {
      if (cleaned) return;
      await rpcRegistration.events.emit("refresh", { sessionID });
    };
    emitOutput = async (result, sessionID) => {
      if (cleaned) return;
      await rpcRegistration.events.emit("output", { ...result, sessionID });
    };

    quotaToastRuntime = createQuotaToastRuntime({
      client,
      roots: () => roots,
      resolveSessionMeta,
      isSubagentSession,
      reconcileDetectedProviders: async (providerIds) => {
        await log("Skipping V1 OpenCode provider config auto-setup on V2", {
          detected: providerIds.length,
        });
      },
      setSessionTokenError: (error) => {
        lastSessionTokenError = error;
      },
      showToast: async (body) => {
        await emitNotification?.({
          title: body.title,
          message: body.message,
          variant: body.variant,
          sessionID: body.sessionID,
        });
      },
      log,
      onInitialized: (extra) => {
        void log("plugin initialized", extra);
      },
      credentialSource,
      tokenStorage,
    });

    owned.push(
      await ctx.command.transform((editor) => {
        for (const spec of QUOTA_DIALOG_COMMANDS) {
          editor.add({
            name: spec.id,
            description: spec.description,
            execute: async ({ sessionID, prompt }) => {
              if (cleaned) return;
              const result = await runDialogCommand({
                command: spec.id,
                args: prompt.text,
                sessionID,
              });
              if (cleaned || result.state !== "output") return;
              await emitOutput?.(result, sessionID);
            },
          });
        }
      }),
    );

    owned.push(
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "quota_status",
          description:
            "Diagnostics for toast + TUI + pricing + local storage (includes unknown pricing report).",
          input: {
            type: "object",
            properties: {
              refreshGoogleTokens: {
                type: "boolean",
                description: "If true, refresh Google Antigravity access tokens before reporting",
              },
              skewMs: {
                type: "number",
                description: "Refresh tokens expiring within this window (ms). Default: 120000",
              },
              force: {
                type: "boolean",
                description: "If true, refresh even if cached token looks valid",
              },
            },
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const args = input as {
              refreshGoogleTokens?: boolean;
              skewMs?: number;
              force?: boolean;
            };
            const result = await runDialogCommand({
              command: "quota_status",
              args: JSON.stringify({
                refreshGoogleTokens: args.refreshGoogleTokens,
                skewMs: args.skewMs,
                force: args.force,
              }),
              sessionID: context.sessionID,
            });
            if (result.state !== "output") {
              return {
                content: "",
                output: result,
                metadata: { title: "OpenCode Quota Status" },
              };
            }
            return {
              content: result.output,
              output: result,
              metadata: { title: result.title },
            };
          },
        });
      }),
    );

    owned.push(
      await ctx.tool.hook("execute.after", async (event) => {
        if (cleaned || event.tool !== "question" || event.status !== "completed") return;
        await quotaToastRuntime?.handleTrigger({
          sessionID: event.sessionID,
          trigger: "question",
        });
      }),
    );

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          if (cleaned) return;
          try {
            if (event.type === "session.idle") {
              if (!event.data.sessionID) continue;
              await quotaToastRuntime?.handleTrigger({
                sessionID: event.data.sessionID,
                trigger: "session.idle",
              });
            } else if (event.type === "session.compaction.ended") {
              if (!event.data.sessionID) continue;
              await quotaToastRuntime?.handleTrigger({
                sessionID: event.data.sessionID,
                trigger: "session.compacted",
              });
            } else if (event.type === "session.step.ended") {
              if (!event.data.sessionID) continue;
              await emitRefresh?.(event.data.sessionID);
            }
          } catch {
            // Event handlers must not tear down the subscription.
          }
        }
      } catch {
        if (!abort.signal.aborted) {
          abort.abort();
        }
      }
    })();

    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
