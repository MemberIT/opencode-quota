/** @jsxImportSource @opentui/solid */

import type { Plugin } from "@opencode/plugin/tui";
import type { JSX } from "@opentui/solid";
import { useTerminalDimensions } from "@opentui/solid";
import { createEffect, createSignal, Show } from "solid-js";
import type {
  QuotaDialogCommandOutputResult,
  QuotaDialogCommandSpec,
} from "../lib/quota-command-catalog.js";
import { QUOTA_DIALOG_COMMANDS } from "../lib/quota-command-catalog.js";
import { getSidebarBodyLineColor } from "../lib/tui-line-style.js";
import type {
  QuotaRpcCommandOutput,
  QuotaRpcNotification,
  QuotaRpcOutputEvent,
  QuotaRpcRefresh,
  QuotaRpcSnapshot,
} from "./rpc.js";
import { quotaRpc } from "./rpc.js";

const REFRESH_INTERVAL_MS = 60_000;
const EVENT_REFRESH_DELAY_MS = 150;

type Scope = {
  sessionID?: string;
  location: NonNullable<Plugin.Context["location"]>;
};
type SidebarState = {
  sessionID?: string;
  status: "loading" | "ready" | "error";
  snapshot?: QuotaRpcSnapshot;
};
type DialogState = {
  title: string;
  output: string;
  size: "medium" | "large" | "xlarge";
};

export function setupV2Tui(context: Plugin.Context): () => void {
  const rpc = context.client.rpc(quotaRpc);
  // 2.0.12 rejects scoped plugin IDs in durable storage keys; memory supports
  // the same namespace and retains this preference only within the current TUI.
  const [settings, updateSettings] = context.storage.memory("quota-sidebar", {
    initial: { collapsed: false },
  });
  const [sidebar, setSidebar] = createSignal<SidebarState>({ status: "loading" });
  const [dialog, setDialog] = createSignal<DialogState | undefined>(undefined);
  const disposers: Array<() => void> = [];
  let disposed = false;
  let scope: Scope | undefined;
  let scopeVersion = 0;
  let commandVersion = 0;
  let snapshotController: AbortController | undefined;
  let commandController: AbortController | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let eventTimer: NodeJS.Timeout | undefined;
  let refreshIntervalMs = REFRESH_INTERVAL_MS;
  let queued = false;
  let dialogOwner: object | undefined;
  let promptOwner: number | undefined;

  const closeOwnedDialog = () => {
    if (!dialogOwner && promptOwner === undefined) return;
    context.ui.dialog.clear();
    dialogOwner = undefined;
    promptOwner = undefined;
  };

  const showDialog = (state: DialogState) => {
    if (disposed) return;
    const owner = {};
    dialogOwner = owner;
    setDialog(state);
    context.ui.dialog.show(
      () => {
        const dimensions = useTerminalDimensions();
        return (
          <box gap={1} width="100%" paddingLeft={2} paddingRight={2} paddingBottom={1}>
            <text fg={context.theme.text.base} wrapMode="word">
              <b>{dialog()?.title}</b>
            </text>
            <scrollbox
              width="100%"
              minHeight={1}
              maxHeight={Math.max(1, Math.min(28, Math.floor(dimensions().height * 0.7) - 5))}
              focused
            >
              <text fg={context.theme.text.base} wrapMode="word" width="100%">
                {dialog()?.output || "No output."}
              </text>
            </scrollbox>
            <text fg={context.theme.text.muted}>esc closes</text>
          </box>
        );
      },
      () => {
        if (dialogOwner !== owner) return;
        dialogOwner = undefined;
        commandVersion += 1;
        commandController?.abort();
        commandController = undefined;
      },
    );
    // Showing a dialog resets its presentation; set the size afterwards.
    context.ui.dialog.set({ size: state.size });
  };

  const showOutput = (result: QuotaDialogCommandOutputResult) => {
    if (result.state === "noop") {
      closeOwnedDialog();
      return;
    }
    showDialog({ title: result.title, output: result.output, size: result.dialogSize });
  };

  const reload = async () => {
    if (disposed || !scope?.sessionID) return;
    if (snapshotController) {
      queued = true;
      return;
    }
    clearTimeout(refreshTimer);
    const controller = new AbortController();
    snapshotController = controller;
    const version = scopeVersion;
    const request = scope;
    try {
      // The server validates this result against quotaRpc; JSON Schema lacks TS inference.
      const next = (await rpc.snapshot(
        { sessionID: request.sessionID },
        { location: request.location, signal: controller.signal },
      )) as QuotaRpcSnapshot;
      if (disposed || version !== scopeVersion) return;
      refreshIntervalMs = next.refreshIntervalMs;
      setSidebar({ sessionID: request.sessionID, status: "ready", snapshot: next });
    } catch {
      if (disposed || version !== scopeVersion) return;
      setSidebar({ sessionID: request.sessionID, status: "error" });
    } finally {
      if (!disposed && snapshotController === controller) {
        snapshotController = undefined;
        if (queued) {
          queued = false;
          void reload();
        } else {
          refreshTimer = setTimeout(() => void reload(), refreshIntervalMs);
        }
      }
    }
  };

  const scheduleRefresh = () => {
    if (disposed || !scope?.sessionID) return;
    if (snapshotController) {
      queued = true;
      return;
    }
    if (eventTimer) return;
    eventTimer = setTimeout(() => {
      eventTimer = undefined;
      void reload();
    }, EVENT_REFRESH_DELAY_MS);
  };

  const matchesLocation = (location: Plugin.Context["location"]) => {
    const current = scope?.location ?? context.location ?? context.data.location.default();
    return (
      !location ||
      (location.directory === current.directory && location.workspaceID === current.workspaceID)
    );
  };

  const toggleCollapsed = () => {
    if (disposed) return;
    updateSettings((draft) => {
      draft.collapsed = !draft.collapsed;
    });
  };

  const runCommand = async (spec: QuotaDialogCommandSpec, input?: string) => {
    if (disposed) return;
    const route = context.ui.router.current();
    const sessionID = route.type === "session" ? route.sessionID : undefined;
    if (spec.requiresSession && !sessionID) {
      context.ui.toast.show({ message: "Open a session to run this command.", variant: "info" });
      return;
    }
    closeOwnedDialog();
    const version = ++commandVersion;
    const currentScopeVersion = scopeVersion;
    commandController?.abort();
    commandController = undefined;
    const current = () =>
      !disposed && version === commandVersion && currentScopeVersion === scopeVersion;
    let args = input?.trim();
    try {
      if (spec.acceptsArguments && input === undefined) {
        promptOwner = version;
        const value = await context.ui.dialog.prompt({
          title: spec.title,
          placeholder:
            spec.id === "tokens_between" ? "YYYY-MM-DD YYYY-MM-DD" : "Optional arguments",
          description:
            spec.id === "tokens_between"
              ? "Enter start and end dates, inclusive."
              : "Leave blank to run with no options.",
        });
        if (promptOwner === version) promptOwner = undefined;
        if (!current() || value === undefined) return;
        args = value.trim();
      }
      if (!current()) return;
      const controller = new AbortController();
      commandController = controller;
      showDialog({
        title: spec.title,
        output: "Loading deterministic quota output…",
        size: spec.dialogSize,
      });
      // The native RPC host validates the shared command output schema before returning it.
      const result = (await rpc.command(
        { command: spec.id, ...(args ? { args } : {}), ...(sessionID ? { sessionID } : {}) },
        {
          location: scope?.location ?? context.location ?? context.data.location.default(),
          signal: controller.signal,
        },
      )) as QuotaRpcCommandOutput;
      if (!current()) return;
      commandController = undefined;
      if (result.state === "noop") {
        closeOwnedDialog();
      } else {
        setDialog({ title: result.title, output: result.output, size: result.dialogSize });
        context.ui.dialog.set({ size: result.dialogSize });
      }
      scheduleRefresh();
    } catch {
      if (!current()) return;
      commandController = undefined;
      if (promptOwner === version) promptOwner = undefined;
      const message = "OpenCode Quota command failed. Check that the server plugin is available.";
      if (dialogOwner) {
        setDialog({ title: spec.title, output: message, size: spec.dialogSize });
      } else {
        showDialog({ title: spec.title, output: message, size: spec.dialogSize });
      }
      context.ui.toast.show({ title: spec.title, message, variant: "error" });
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    scopeVersion += 1;
    commandVersion += 1;
    snapshotController?.abort();
    commandController?.abort();
    clearTimeout(refreshTimer);
    clearTimeout(eventTimer);
    closeOwnedDialog();
    for (const dispose of disposers.splice(0).reverse()) dispose();
  };

  try {
    disposers.push(
      rpc.events.on("notification", (event) => {
        // The host validates emitted data against quotaRpc.events.notification.
        const notification = event.data as QuotaRpcNotification;
        if (!disposed && matchesLocation(event.location)) context.ui.toast.show(notification);
      }),
    );
    disposers.push(
      rpc.events.on("refresh", (event) => {
        if (!matchesLocation(event.location)) return;
        // The host validates emitted data against quotaRpc.events.refresh.
        const refresh = event.data as QuotaRpcRefresh;
        if (refresh.sessionID && refresh.sessionID !== scope?.sessionID) return;
        scheduleRefresh();
      }),
    );
    disposers.push(
      rpc.events.on("output", (event) => {
        if (disposed || !matchesLocation(event.location)) return;
        // The host validates emitted data against quotaRpc.events.output.
        const output = event.data as QuotaRpcOutputEvent;
        if (output.sessionID && output.sessionID !== scope?.sessionID) return;
        commandVersion += 1;
        commandController?.abort();
        commandController = undefined;
        showOutput(output);
      }),
    );
    for (const type of [
      "session.step.ended",
      "session.step.failed",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.compaction.ended",
      "session.compaction.failed",
      "session.model.selected",
    ] as const) {
      disposers.push(
        context.data.on(type, (event) => {
          if (matchesLocation(event.location) && event.data.sessionID === scope?.sessionID) {
            scheduleRefresh();
          }
        }),
      );
    }

    // Keymap layers require the host's Solid/Keymap owner. The app slot is mounted
    // under that owner even when setup itself runs from async plugin discovery.
    disposers.push(
      context.ui.slot({
        append: "app",
        render() {
          if (disposed) return null;
          createEffect(() => {
            const route = context.ui.router.current();
            const sessionID = route.type === "session" ? route.sessionID : undefined;
            const location = context.location ?? context.data.location.default();
            if (
              scope?.sessionID === sessionID &&
              scope?.location.directory === location.directory &&
              scope?.location.workspaceID === location.workspaceID
            )
              return;
            scopeVersion += 1;
            commandVersion += 1;
            snapshotController?.abort();
            commandController?.abort();
            snapshotController = undefined;
            commandController = undefined;
            clearTimeout(refreshTimer);
            clearTimeout(eventTimer);
            eventTimer = undefined;
            queued = false;
            refreshIntervalMs = REFRESH_INTERVAL_MS;
            scope = { sessionID, location: { ...location } };
            closeOwnedDialog();
            setSidebar({ sessionID, status: "loading" });
            void reload();
          });
          context.keymap.layer(() => ({
            mode: "global",
            commands: [
              ...QUOTA_DIALOG_COMMANDS.map((spec) => ({
                id: `opencode-quota.${spec.id}`,
                title: spec.title,
                description: spec.description,
                group: "OpenCode Quota",
                palette: true as const,
                slash: {
                  name: spec.slashName,
                  ...(spec.acceptsArguments ? { arguments: true as const } : {}),
                },
                enabled: () =>
                  !disposed &&
                  (!spec.requiresSession || context.ui.router.current().type === "session"),
                run: (input?: string) => runCommand(spec, input),
              })),
              {
                id: "opencode-quota.sidebar.toggle",
                title: "Toggle quota sidebar",
                group: "OpenCode Quota",
                palette: true,
                enabled: () => !disposed && context.ui.router.current().type === "session",
                run: toggleCollapsed,
              },
            ],
          }));
          return null;
        },
      }),
    );
    disposers.push(
      context.ui.slot({
        append: "sidebar.content",
        render: (input): JSX.Element => (
          <Show
            when={
              !disposed &&
              sidebar().sessionID === input.sessionID &&
              sidebar().snapshot?.enabled !== false
            }
          >
            <box gap={0} minWidth={0}>
              <text fg={context.theme.text.base} onMouseDown={() => void toggleCollapsed()}>
                <b>{`${settings.collapsed ? "▶" : "▼"} ${sidebar().snapshot?.title ?? "Quota"}`}</b>
              </text>
              <Show when={!settings.collapsed}>
                <box gap={0} minWidth={0}>
                  <Show
                    when={sidebar().status === "ready"}
                    fallback={
                      <text fg={context.theme.text.muted} wrapMode="word">
                        {sidebar().status === "error"
                          ? "Quota unavailable. Try /quota_status."
                          : "Loading quota…"}
                      </text>
                    }
                  >
                    {(sidebar().snapshot?.lines.length
                      ? (sidebar().snapshot?.lines ?? [])
                      : ["No quota data available."]
                    ).map((line) => (
                      <text
                        fg={getSidebarBodyLineColor(line, {
                          text: context.theme.text.base,
                          textMuted: context.theme.text.muted,
                        })}
                        wrapMode="word"
                      >
                        {line || " "}
                      </text>
                    ))}
                  </Show>
                </box>
              </Show>
            </box>
          </Show>
        ),
      }),
    );
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
