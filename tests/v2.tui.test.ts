import type { Plugin } from "@opencode/plugin/tui";
import type { KeymapLayer, Route, SlotClaim } from "@opencode/plugin/tui/context";
import type * as Solid from "solid-js";
import { createRoot, createSignal, onCleanup } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupV2Tui } from "../src/v2/tui.js";

// Node selects Solid's SSR entry; the TUI is a client owner with live effects.
vi.mock("solid-js", () => vi.importActual<typeof Solid>("solid-js/dist/solid.js"));
vi.mock("@opentui/solid", () => ({
  useTerminalDimensions: () => () => ({ width: 80, height: 24 }),
}));
vi.mock("@opentui/solid/jsx-runtime", () => ({
  Fragment: Symbol.for("Fragment"),
  jsx: element,
  jsxs: element,
}));

type Node = { type: unknown; props: Record<string, unknown> };
type HostEvent = { type: string; data: unknown; location: { directory: string } };
function element(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
  const input = {
    ...props,
    ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}),
  };
  return typeof type === "function" ? type(input) : { type, props: input };
}
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "function") return text(node());
  if (Array.isArray(node)) return node.map(text).join("\n");
  if (typeof node === "object") {
    const rendered = node as Node;
    return text(rendered.props?.children);
  }
  return String(node);
}
function clickable(node: unknown): (() => void) | undefined {
  if (typeof node === "function") return clickable(node());
  if (Array.isArray(node)) return node.map(clickable).find(Boolean);
  if (!node || typeof node !== "object") return undefined;
  const props = (node as Node).props;
  return typeof props?.onMouseDown === "function"
    ? (props.onMouseDown as () => void)
    : clickable(props?.children);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function settle() {
  for (let index = 0; index < 12; index++) await Promise.resolve();
}
const firstSnapshot = {
  enabled: true,
  title: "Quota remaining",
  lines: ["Kimi global: 80%", "Kimi CN: 45%"],
  refreshIntervalMs: 60_000,
};
const output = {
  state: "output" as const,
  command: "quota" as const,
  title: "OpenCode Quota",
  output: "Kimi global: 80%\nKimi CN: 45%",
  dialogSize: "xlarge" as const,
};
const cleanups: Array<() => void> = [];

function host() {
  const [route, navigate] = createSignal<Route>({ type: "session", sessionID: "session-a" });
  const layers = new Set<() => KeymapLayer>();
  const slots = new Set<SlotClaim>();
  const mounted = new Map<SlotClaim, () => void>();
  const memories = new Map<string, Record<string, unknown>>();
  const eventHandlers = new Map<string, Set<(event: HostEvent) => void>>();
  const rpcHandlers = new Map<string, Set<(event: HostEvent) => void>>();
  const subscribe = (
    handlers: typeof eventHandlers,
    name: string,
    handler: (event: HostEvent) => void,
  ) => {
    const listeners = handlers.get(name) ?? new Set();
    listeners.add(handler);
    handlers.set(name, listeners);
    return () => listeners.delete(handler);
  };
  const emit = (
    handlers: typeof eventHandlers,
    name: string,
    data: unknown,
    directory = "/project",
  ) => {
    for (const listener of handlers.get(name) ?? []) {
      listener({ type: name, data, location: { directory } });
    }
  };
  const snapshot = vi.fn().mockResolvedValue(firstSnapshot);
  const command = vi.fn().mockResolvedValue(output);
  let dialog: (() => unknown) | undefined;
  let closeDialog: (() => void) | undefined;
  const clear = () => {
    const close = closeDialog;
    dialog = undefined;
    closeDialog = undefined;
    close?.();
  };
  const api = {
    location: { directory: "/project" },
    theme: { text: { base: "base", muted: "muted" } },
    client: {
      rpc: vi.fn(() => ({
        snapshot,
        command,
        events: {
          on: (name: string, handler: (event: HostEvent) => void) =>
            subscribe(rpcHandlers, name, handler),
        },
      })),
      session: { prompt: vi.fn(), command: vi.fn() },
    },
    data: {
      on: (name: string, handler: (event: HostEvent) => void) =>
        subscribe(eventHandlers, name, handler),
      location: { default: () => ({ directory: "/project" }) },
    },
    storage: {
      // OpenCode 2.0.12 prefixes the plugin ID before validating durable file keys.
      store: (key: string): never => {
        throw new TypeError(`Invalid storage segment: plugin.@slkiser/opencode-quota.${key}`);
      },
      memory: (key: string, options: { initial: Record<string, unknown> }) => {
        const scopedKey = `plugin.@slkiser/opencode-quota.${key}`;
        const state = memories.get(scopedKey) ?? { ...options.initial };
        memories.set(scopedKey, state);
        return [
          state,
          (mutate: (draft: Record<string, unknown>) => void) => mutate(state),
        ] as const;
      },
    },
    keymap: {
      layer: (input: () => KeymapLayer) => {
        layers.add(input);
        onCleanup(() => layers.delete(input));
      },
    },
    ui: {
      router: { current: route },
      slot: (claim: SlotClaim) => {
        slots.add(claim);
        if (claim.append === "app") {
          createRoot((dispose) => {
            mounted.set(claim, dispose);
            claim.render({});
          });
        }
        return () => {
          slots.delete(claim);
          mounted.get(claim)?.();
          mounted.delete(claim);
        };
      },
      toast: { show: vi.fn() },
      dialog: {
        set: vi.fn(),
        show: (render: () => unknown, onClose?: () => void) => {
          clear();
          dialog = render;
          closeDialog = onClose;
        },
        clear,
        prompt: vi.fn().mockResolvedValue("2026-09-01 2026-09-22"),
      },
    },
  };
  const commands = () => [...layers].flatMap((layer) => layer().commands ?? []);
  const run = (name: string, args?: string) => {
    const selected = commands().find((item) => item.slash?.name === name);
    if (!selected) throw new Error(`Missing slash command: ${name}`);
    return selected.run(args);
  };
  // Only the host services exercised by this adapter exist in the in-memory fixture.
  const context = api as unknown as Plugin.Context;
  return {
    api: context,
    snapshot,
    command,
    client: api.client,
    toast: api.ui.toast.show,
    prompt: api.ui.dialog.prompt,
    layers,
    slots,
    commands,
    run,
    navigate,
    remountApp: () => {
      for (const claim of slots) {
        if (claim.append !== "app") continue;
        mounted.get(claim)?.();
        createRoot((dispose) => {
          mounted.set(claim, dispose);
          claim.render({});
        });
      }
    },
    closeDialog: clear,
    dialogText: () => text(dialog?.()),
    sidebar: () => {
      const claim = [...slots].find((item) => item.append === "sidebar.content");
      const current = route();
      return claim?.render({
        sessionID: current.type === "session" ? current.sessionID : "",
      } as never);
    },
    event: (name: string, data: unknown, directory?: string) =>
      emit(eventHandlers, name, data, directory),
    rpcEvent: (name: string, data: unknown, directory?: string) =>
      emit(rpcHandlers, name, data, directory),
    listeners: () =>
      [...eventHandlers.values(), ...rpcHandlers.values()].reduce(
        (count, entries) => count + entries.size,
        0,
      ),
  };
}
async function start(app: { api: Plugin.Context }) {
  const stop = await setupV2Tui(app.api);
  cleanups.push(stop);
  await settle();
  return stop;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("React", { createElement: element });
});
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  vi.clearAllTimers();
});

describe("native V2 quota TUI", () => {
  it("consumes every quota command as local dialog output without invoking a model", async () => {
    const app = host();
    await start(app);
    const names = [
      "quota",
      "quota_status",
      "quota_announcements",
      "pricing_refresh",
      "tokens_today",
      "tokens_daily",
      "tokens_weekly",
      "tokens_monthly",
      "tokens_all",
      "tokens_session",
      "tokens_session_all",
      "tokens_between",
    ];
    for (const name of names) {
      app.command.mockResolvedValueOnce({ ...output, command: name, output: `Report for ${name}` });
      await app.run(name, name === "tokens_between" ? "2026-09-01 2026-09-22" : undefined);
      await settle();
      expect(app.dialogText()).toContain(`Report for ${name}`);
    }
    expect(app.command).toHaveBeenLastCalledWith(
      { command: "tokens_between", args: "2026-09-01 2026-09-22", sessionID: "session-a" },
      expect.objectContaining({ location: { directory: "/project" } }),
    );
    expect(app.client.session.prompt).not.toHaveBeenCalled();
    expect(app.client.session.command).not.toHaveBeenCalled();
  });

  it("retains collapse across hot reload, resets for a new TUI, and offers a keyboard toggle", async () => {
    const app = host();
    const stop = await start(app);
    expect(text(app.sidebar())).toContain("Kimi CN: 45%");
    const toggle = clickable(app.sidebar());
    expect(toggle).toBeTypeOf("function");
    toggle?.();
    await settle();
    expect(text(app.sidebar())).toContain("Quota remaining");
    expect(text(app.sidebar())).not.toContain("Kimi CN: 45%");
    stop();
    await start(app);
    expect(text(app.sidebar())).not.toContain("Kimi CN: 45%");
    const newTui = host();
    await start(newTui);
    expect(text(newTui.sidebar())).toContain("Kimi CN: 45%");
    const keyboardToggle = app
      .commands()
      .find((item) => !item.slash && item.palette && /sidebar/i.test(item.title ?? ""));
    expect(keyboardToggle).toBeDefined();
    await keyboardToggle?.run();
    expect(text(app.sidebar())).toContain("Kimi CN: 45%");
  });

  it("coalesces a burst of real step/compaction and RPC refresh events, retaining one pending reload", async () => {
    const app = host();
    await start(app);
    const pending = deferred<typeof firstSnapshot>();
    app.snapshot.mockReturnValueOnce(pending.promise);
    app.event("session.step.ended", { sessionID: "session-a" });
    app.event("session.compaction.ended", { sessionID: "session-a" });
    app.rpcEvent("refresh", { sessionID: "session-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.snapshot).toHaveBeenCalledTimes(2);
    app.event("session.execution.succeeded", { sessionID: "session-a" });
    app.rpcEvent("refresh", { sessionID: "session-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.snapshot).toHaveBeenCalledTimes(2);
    app.snapshot.mockResolvedValueOnce({ ...firstSnapshot, lines: ["Latest quota"] });
    pending.resolve({ ...firstSnapshot, lines: ["Intermediate quota"] });
    await settle();
    expect(app.snapshot).toHaveBeenCalledTimes(3);
    expect(text(app.sidebar())).toContain("Latest quota");
  });

  it("filters foreign location/session refreshes and consumes notification/output RPC events", async () => {
    const app = host();
    await start(app);
    app.rpcEvent("refresh", { sessionID: "another-session" });
    app.event("session.step.ended", { sessionID: "session-a" }, "/elsewhere");
    app.rpcEvent("notification", {
      title: "Quota",
      message: "Below 10%",
      variant: "warning",
      sessionID: "session-a",
    });
    app.rpcEvent("notification", { message: "Wrong project", variant: "info" }, "/elsewhere");
    app.rpcEvent("output", output);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.snapshot).toHaveBeenCalledTimes(1);
    expect(app.toast).toHaveBeenCalledTimes(1);
    expect(app.toast).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Below 10%", variant: "warning", sessionID: "session-a" }),
    );
    expect(app.dialogText()).toContain("Kimi CN: 45%");
  });

  it("drops stale snapshot and command results after a route change", async () => {
    const app = host();
    const oldSnapshot = deferred<typeof firstSnapshot>();
    const oldOutput = deferred<typeof output>();
    app.snapshot.mockReturnValueOnce(oldSnapshot.promise);
    app.command.mockReturnValueOnce(oldOutput.promise);
    await start(app);
    const commandRun = app.run("quota");
    app.snapshot.mockResolvedValueOnce({ ...firstSnapshot, lines: ["Session B quota"] });
    app.navigate({ type: "session", sessionID: "session-b" });
    await settle();
    oldSnapshot.resolve({ ...firstSnapshot, lines: ["Stale session A"] });
    oldOutput.resolve({ ...output, output: "Stale command A" });
    await commandRun;
    await settle();
    expect(text(app.sidebar())).toContain("Session B quota");
    expect(text(app.sidebar())).not.toContain("Stale session A");
    expect(app.dialogText()).not.toContain("Stale command A");
    expect(app.snapshot).toHaveBeenLastCalledWith({ sessionID: "session-b" }, expect.any(Object));
  });

  it("does not resurrect a dismissed loading dialog or overwrite a newer command", async () => {
    const app = host();
    await start(app);
    const oldOutput = deferred<typeof output>();
    app.command.mockReturnValueOnce(oldOutput.promise);
    const oldRun = app.run("quota");
    app.closeDialog();
    oldOutput.resolve(output);
    await oldRun;
    expect(app.dialogText()).toBe("");
    const slow = deferred<typeof output>();
    app.command.mockReturnValueOnce(slow.promise);
    const slowRun = app.run("quota");
    app.command.mockResolvedValueOnce({
      ...output,
      command: "tokens_today",
      output: "Latest token report",
    });
    await app.run("tokens_today");
    slow.resolve(output);
    await slowRun;
    expect(app.dialogText()).toContain("Latest token report");
    expect(app.dialogText()).not.toContain("Kimi CN: 45%");
  });

  it("keeps commands and RPC subscriptions alive when the app slot remounts without plugin unload", async () => {
    const app = host();
    const stop = await start(app);
    app.remountApp();
    app.remountApp();
    await settle();
    await app.run("quota");
    expect(app.dialogText()).toContain("Kimi CN: 45%");
    app.rpcEvent("notification", { message: "After remount", variant: "info" });
    expect(app.toast).toHaveBeenCalledTimes(1);
    expect(app.toast).toHaveBeenCalledWith(expect.objectContaining({ message: "After remount" }));
    app.snapshot.mockResolvedValueOnce({ ...firstSnapshot, lines: ["Refreshed after remount"] });
    app.rpcEvent("refresh", { sessionID: "session-a" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(text(app.sidebar())).toContain("Refreshed after remount");
    app.snapshot.mockResolvedValueOnce({ ...firstSnapshot, lines: ["Session B after remount"] });
    app.navigate({ type: "session", sessionID: "session-b" });
    await settle();
    expect(text(app.sidebar())).toContain("Session B after remount");
    expect(app.layers.size).toBe(1);
    stop();
    app.rpcEvent("notification", { message: "After unload", variant: "info" });
    expect(app.toast).toHaveBeenCalledTimes(1);
    expect(app.layers.size).toBe(0);
  });

  it("releases subscriptions, slots, keymaps and timers and ignores pending results after reload", async () => {
    const app = host();
    const pending = deferred<typeof firstSnapshot>();
    const pendingCommand = deferred<typeof output>();
    app.snapshot.mockReturnValueOnce(pending.promise);
    app.command.mockReturnValueOnce(pendingCommand.promise);
    const stop = await start(app);
    const oldRun = app.run("quota");
    stop();
    stop();
    expect(app.listeners()).toBe(0);
    expect(app.slots.size).toBe(0);
    expect(app.layers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await start(app);
    pending.resolve({ ...firstSnapshot, lines: ["Disposed quota"] });
    pendingCommand.resolve({ ...output, output: "Disposed command" });
    await oldRun;
    await settle();
    expect(text(app.sidebar())).not.toContain("Disposed quota");
    expect(app.dialogText()).not.toContain("Disposed command");
    app.rpcEvent("notification", { message: "Once after reload", variant: "info" });
    expect(app.toast).toHaveBeenCalledTimes(1);
    expect(app.layers.size).toBe(1);
    expect([...app.slots].filter((claim) => claim.append === "sidebar.content")).toHaveLength(1);
  });

  it("prompts for missing date range arguments and cancellation never invokes a command", async () => {
    const app = host();
    await start(app);
    await app.run("tokens_between");
    expect(app.command).toHaveBeenCalledWith(
      { command: "tokens_between", args: "2026-09-01 2026-09-22", sessionID: "session-a" },
      expect.any(Object),
    );
    app.command.mockClear();
    app.prompt.mockResolvedValueOnce(undefined);
    await app.run("tokens_between");
    expect(app.command).not.toHaveBeenCalled();
  });

  it("disables session-only commands on home while retaining history reports", async () => {
    const app = host();
    await start(app);
    app.navigate({ type: "home" });
    await settle();
    const session = app.commands().find((command) => command.slash?.name === "tokens_session");
    const enabled = typeof session?.enabled === "function" ? session.enabled() : session?.enabled;
    expect(enabled).toBe(false);
    await app.run("tokens_session");
    expect(app.command).not.toHaveBeenCalled();
    await app.run("tokens_today");
    expect(app.dialogText()).toContain("Kimi CN: 45%");
    expect(app.command).toHaveBeenLastCalledWith({ command: "tokens_today" }, expect.any(Object));
  });

  it("shows safe errors, recovers on refresh and uses the server refresh interval", async () => {
    const app = host();
    app.snapshot.mockRejectedValueOnce(new Error("credential=SECRET"));
    app.command.mockRejectedValueOnce(new Error("access_token=SECRET"));
    await start(app);
    expect(text(app.sidebar())).toMatch(/unavailable|failed/i);
    expect(text(app.sidebar())).not.toContain("SECRET");
    await app.run("quota");
    expect(app.dialogText()).toMatch(/failed|unavailable/i);
    expect(app.dialogText()).not.toContain("SECRET");
    expect(JSON.stringify(app.toast.mock.calls)).not.toContain("SECRET");
    app.snapshot.mockResolvedValue({ ...firstSnapshot, lines: [], refreshIntervalMs: 2_000 });
    app.rpcEvent("refresh", {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(text(app.sidebar())).toMatch(/no quota|no connected|no data/i);
    const calls = app.snapshot.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.snapshot.mock.calls.length).toBeGreaterThan(calls);
  });
});
