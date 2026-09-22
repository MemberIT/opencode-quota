import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QUOTA_DIALOG_COMMANDS } from "../src/lib/quota-dialog-commands.js";
import { DEFAULT_CONFIG } from "../src/lib/types.js";
import { setupV2Server } from "../src/v2/server.js";

const TEST_DIRECTORY = "/tmp/opencode-quota-v2-server-tests";

type CommandDefinition = {
  name: string;
  description?: string;
  execute: (input: {
    sessionID: string;
    prompt: { text: string };
    delivery: "steer" | "queue";
  }) => Promise<void>;
};

type ToolDefinition = {
  name: string;
  description: string;
  input: unknown;
  output?: unknown;
  execute: (
    input: Record<string, unknown>,
    context: {
      sessionID: string;
      signal: AbortSignal;
      progress: (update: unknown) => Promise<void>;
    },
  ) => Promise<{ content?: unknown; output?: unknown; metadata?: unknown }>;
};

type RpcHandlers = {
  snapshot: (
    input: { sessionID?: string },
    context: { signal: AbortSignal; error: (...args: unknown[]) => unknown },
  ) => Promise<unknown>;
  command: (
    input: { command: string; args?: string; sessionID?: string },
    context: { signal: AbortSignal; error: (...args: unknown[]) => unknown },
  ) => Promise<unknown>;
};

const mocks = vi.hoisted(() => ({
  createV2CredentialSource: vi.fn(),
  createV2TokenStorage: vi.fn(),
  resolveQuotaRuntimeContext: vi.fn(),
  collectQuotaRenderData: vi.fn(),
  buildSidebarQuotaPanelLines: vi.fn(),
  buildQuotaDialogCommandOutput: vi.fn(),
  createQuotaToastRuntime: vi.fn(),
  disposeQuotaTelemetryOwner: vi.fn(),
  reconcileDetectedProvidersInGlobalConfig: vi.fn(),
}));

vi.mock("../src/v2/credentials.js", () => ({
  createV2CredentialSource: mocks.createV2CredentialSource,
}));

vi.mock("../src/lib/opencode-storage-v2.js", () => ({
  createV2TokenStorage: mocks.createV2TokenStorage,
}));

vi.mock("../src/lib/quota-runtime-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/quota-runtime-context.js")>()),
  resolveQuotaRuntimeContext: mocks.resolveQuotaRuntimeContext,
}));

vi.mock("../src/lib/quota-render-data.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/quota-render-data.js")>()),
  collectQuotaRenderData: mocks.collectQuotaRenderData,
}));

vi.mock("../src/lib/tui-sidebar-format.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/tui-sidebar-format.js")>()),
  buildSidebarQuotaPanelLines: mocks.buildSidebarQuotaPanelLines,
}));

vi.mock("../src/lib/quota-dialog-commands.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/quota-dialog-commands.js")>()),
  buildQuotaDialogCommandOutput: mocks.buildQuotaDialogCommandOutput,
}));

vi.mock("../src/lib/quota-toast-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/quota-toast-runtime.js")>()),
  createQuotaToastRuntime: mocks.createQuotaToastRuntime,
}));

vi.mock("../src/lib/quota-telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/quota-telemetry.js")>()),
  disposeQuotaTelemetryOwner: mocks.disposeQuotaTelemetryOwner,
}));

vi.mock("../src/lib/opencode-config-providers.js", () => ({
  reconcileDetectedProvidersInGlobalConfig: mocks.reconcileDetectedProvidersInGlobalConfig,
}));

function createEventStream() {
  let deliver: ((event: unknown) => void) | undefined;
  let subscribedSignal: AbortSignal | undefined;

  const subscribe = vi.fn((options?: { signal?: AbortSignal }) => {
    subscribedSignal = options?.signal;
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    deliver = (event) => {
      queue.push(event);
      wake?.();
    };
    const onAbort = () => wake?.();
    options?.signal?.addEventListener("abort", onAbort);

    return {
      async *[Symbol.asyncIterator]() {
        try {
          while (!options?.signal?.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              continue;
            }
            yield queue.shift();
          }
        } finally {
          options?.signal?.removeEventListener("abort", onAbort);
        }
      },
    };
  });

  return {
    subscribe,
    emit: async (event: unknown) => {
      deliver?.(event);
      await Promise.resolve();
      await Promise.resolve();
    },
    getSignal: () => subscribedSignal,
  };
}

function createRegistration(label: string) {
  return {
    label,
    dispose: vi.fn(async () => undefined),
  };
}

function createV2Context(options?: { failAt?: "command" | "tool" | "hook" }) {
  const events = createEventStream();
  const commands: CommandDefinition[] = [];
  const tools: ToolDefinition[] = [];
  const toolHooks: Array<{
    name: string;
    callback: (event: Record<string, unknown>) => Promise<void> | void;
  }> = [];
  let rpcHandlers: RpcHandlers | undefined;
  const rpcEvents = { emit: vi.fn(async () => undefined) };
  const rpcRegistration = createRegistration("rpc");
  const commandRegistration = createRegistration("command");
  const toolRegistration = createRegistration("tool");
  const hookRegistration = createRegistration("hook");

  const session = {
    get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID,
      parentID: sessionID.startsWith("sub-") ? "parent" : undefined,
      model: { id: "gpt-5", providerID: "openai" },
    })),
    prompt: vi.fn(async () => {
      throw new Error("session.prompt would invoke the LLM");
    }),
    synthetic: vi.fn(async () => ({ type: "synthetic", text: "ok" })),
  };

  const integration = {
    list: vi.fn(async () => []),
    connection: {
      active: vi.fn(),
      resolve: vi.fn(),
    },
  };

  const context = {
    app: { version: "2.0.12" },
    location: {
      directory: TEST_DIRECTORY,
      project: { id: "project-1", directory: TEST_DIRECTORY, canonical: TEST_DIRECTORY },
    },
    options: {},
    integration,
    session,
    command: {
      transform: vi.fn(
        async (callback: (editor: { add: (definition: CommandDefinition) => void }) => void) => {
          if (options?.failAt === "command") throw new Error("command transform failed");
          callback({ add: (definition) => commands.push(definition) });
          return commandRegistration;
        },
      ),
      reload: vi.fn(async () => undefined),
    },
    tool: {
      transform: vi.fn(
        async (callback: (editor: { add: (definition: ToolDefinition) => void }) => void) => {
          if (options?.failAt === "tool") throw new Error("tool transform failed");
          callback({ add: (definition) => tools.push(definition) });
          return toolRegistration;
        },
      ),
      hook: vi.fn(
        async (
          name: string,
          callback: (event: Record<string, unknown>) => Promise<void> | void,
        ) => {
          if (options?.failAt === "hook") throw new Error("tool hook failed");
          toolHooks.push({ name, callback });
          return hookRegistration;
        },
      ),
      reload: vi.fn(async () => undefined),
    },
    rpc: Object.assign(vi.fn(), {
      register: vi.fn(async (_definition: unknown, handlers: RpcHandlers) => {
        rpcHandlers = handlers;
        return { ...rpcRegistration, events: rpcEvents };
      }),
    }),
    event: {
      subscribe: events.subscribe,
    },
  };

  return {
    context,
    events,
    commands,
    tools,
    toolHooks,
    rpcEvents,
    getRpcHandlers: () => rpcHandlers,
    registrations: {
      rpc: rpcRegistration,
      command: commandRegistration,
      tool: toolRegistration,
      hook: hookRegistration,
    },
    session,
    integration,
  };
}

const QUOTA_OUTPUT = {
  state: "output" as const,
  command: "quota" as const,
  title: "OpenCode Quota",
  output: "quota report",
  dialogSize: "xlarge" as const,
};

const STATUS_OUTPUT = {
  state: "output" as const,
  command: "quota_status" as const,
  title: "OpenCode Quota Status",
  output: "status report",
  dialogSize: "xlarge" as const,
};

describe("native V2 server lifecycle and RPC", () => {
  const credentialSource = { resolve: vi.fn(async () => []) };
  const tokenStorage = { readSessionTokens: vi.fn(async () => undefined) };
  const handleTrigger = vi.fn(async () => undefined);
  let runtimeDependencies: Record<string, unknown> | undefined;

  beforeEach(() => {
    runtimeDependencies = undefined;
    mocks.createV2CredentialSource.mockReturnValue(credentialSource);
    mocks.createV2TokenStorage.mockReturnValue(tokenStorage);
    mocks.resolveQuotaRuntimeContext.mockResolvedValue({
      client: {},
      roots: {
        workspaceRoot: TEST_DIRECTORY,
        configRoot: TEST_DIRECTORY,
        fallbackDirectory: TEST_DIRECTORY,
      },
      config: {
        ...DEFAULT_CONFIG,
        enabled: true,
        tuiSidebarPanel: { enabled: true },
        minIntervalMs: 60_000,
      },
      configMeta: {},
      providers: [],
      resolveRuntimeProviderIds: vi.fn(),
      session: {},
    });
    mocks.collectQuotaRenderData.mockResolvedValue({
      data: { entries: [{ name: "Copilot", percentRemaining: 80 }], errors: [] },
      selection: {},
      availability: [],
      active: [],
      providerResults: [],
      attemptedAny: true,
      hasExplicitProviderIssues: false,
    });
    mocks.buildSidebarQuotaPanelLines.mockReturnValue(["Copilot  80%"]);
    mocks.buildQuotaDialogCommandOutput.mockImplementation(
      async ({ command }: { command: string }) =>
        command === "quota_status" ? STATUS_OUTPUT : QUOTA_OUTPUT,
    );
    mocks.createQuotaToastRuntime.mockImplementation((dependencies) => {
      runtimeDependencies = dependencies;
      return { handleTrigger, dispose: vi.fn() };
    });
    mocks.reconcileDetectedProvidersInGlobalConfig.mockResolvedValue({
      changed: false,
      addedProviderIds: [],
    });
    handleTrigger.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("registers native commands, quota_status tool, RPC, and event subscription through Plugin.Context", async () => {
    const host = createV2Context();

    const cleanup = await setupV2Server(host.context as never);

    expect(mocks.createV2CredentialSource).toHaveBeenCalledWith(host.integration);
    expect(mocks.createV2TokenStorage).toHaveBeenCalled();
    expect(host.context.command.transform).toHaveBeenCalledOnce();
    expect(host.context.tool.transform).toHaveBeenCalledOnce();
    expect(host.context.tool.hook).toHaveBeenCalledWith("execute.after", expect.any(Function));
    expect(host.context.rpc.register).toHaveBeenCalledWith(
      expect.objectContaining({ id: "@slkiser/opencode-quota" }),
      expect.objectContaining({ snapshot: expect.any(Function), command: expect.any(Function) }),
    );
    expect(host.context.event.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const commandNames = host.commands.map((command) => command.name);
    expect(commandNames).toEqual(QUOTA_DIALOG_COMMANDS.map((spec) => spec.id));
    expect(host.tools.map((tool) => tool.name)).toEqual(["quota_status"]);
    expect(typeof cleanup).toBe("function");
  });

  it("executes slash commands through RPC output without mutating the session transcript", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);

    const quota = host.commands.find((command) => command.name === "quota");
    expect(quota).toBeDefined();
    await quota!.execute({
      sessionID: "session-command",
      prompt: { text: "" },
      delivery: "steer",
    });

    expect(mocks.buildQuotaDialogCommandOutput).toHaveBeenCalledWith(
      expect.objectContaining({ command: "quota", sessionID: "session-command" }),
    );
    expect(host.session.prompt).not.toHaveBeenCalled();
    expect(host.session.synthetic).not.toHaveBeenCalled();
    expect(host.rpcEvents.emit).toHaveBeenCalledWith(
      "output",
      expect.objectContaining({ ...QUOTA_OUTPUT, sessionID: "session-command" }),
    );

    const statusTool = host.tools[0];
    const toolResult = await statusTool.execute(
      { refreshGoogleTokens: true },
      { sessionID: "session-tool", signal: new AbortController().signal, progress: vi.fn() },
    );
    expect(host.session.prompt).not.toHaveBeenCalled();
    expect(toolResult.content).toEqual("status report");
    expect(toolResult.output).toEqual(STATUS_OUTPUT);
    expect(toolResult.metadata).toEqual({ title: "OpenCode Quota Status" });
  });

  it("maps V2 session events and question-tool completion onto shared triggers and RPC refresh", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);
    await Promise.resolve();

    await host.events.emit({ type: "session.created", data: { sessionID: "ignored" } });
    await host.events.emit({ type: "session.idle", data: {} });
    expect(handleTrigger).not.toHaveBeenCalled();

    await host.events.emit({ type: "session.idle", data: { sessionID: "session-idle" } });
    await vi.waitFor(() =>
      expect(handleTrigger).toHaveBeenCalledWith({
        sessionID: "session-idle",
        trigger: "session.idle",
      }),
    );

    await host.events.emit({
      type: "session.compaction.ended",
      data: { sessionID: "session-compact", reason: "auto", text: "", recent: "" },
    });
    await vi.waitFor(() =>
      expect(handleTrigger).toHaveBeenCalledWith({
        sessionID: "session-compact",
        trigger: "session.compacted",
      }),
    );

    await host.events.emit({
      type: "session.step.ended",
      data: {
        sessionID: "session-step",
        assistantMessageID: "msg-1",
        finish: "stop",
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    await vi.waitFor(() =>
      expect(host.rpcEvents.emit).toHaveBeenCalledWith("refresh", { sessionID: "session-step" }),
    );

    const questionHook = host.toolHooks.find((hook) => hook.name === "execute.after");
    expect(questionHook).toBeDefined();
    await questionHook!.callback({
      tool: "bash",
      sessionID: "session-bash",
      status: "completed",
      result: {},
    });
    expect(handleTrigger).not.toHaveBeenCalledWith({
      sessionID: "session-bash",
      trigger: "question",
    });
    await questionHook!.callback({
      tool: "question",
      sessionID: "session-question",
      status: "completed",
      result: {},
    });
    expect(handleTrigger).toHaveBeenCalledWith({
      sessionID: "session-question",
      trigger: "question",
    });
  });

  it("exposes snapshot and command RPC without credentials and without duplicate output events", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);
    const handlers = host.getRpcHandlers();
    expect(handlers).toBeDefined();

    const snapshot = await handlers!.snapshot(
      { sessionID: "session-snap" },
      { signal: new AbortController().signal, error: vi.fn() },
    );
    expect(snapshot).toEqual({
      enabled: true,
      title: "Quota",
      lines: ["Copilot  80%"],
      refreshIntervalMs: 60_000,
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/credential|access_token|refresh_token|cookie/i);
    expect(mocks.resolveQuotaRuntimeContext).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialSource,
        tokenStorage,
        sessionID: "session-snap",
      }),
    );

    host.rpcEvents.emit.mockClear();
    const commandResult = await handlers!.command(
      { command: "quota", args: "--json", sessionID: "session-rpc" },
      { signal: new AbortController().signal, error: vi.fn() },
    );
    expect(commandResult).toEqual(QUOTA_OUTPUT);
    expect(host.session.prompt).not.toHaveBeenCalled();
    expect(host.session.synthetic).not.toHaveBeenCalled();
    expect(host.rpcEvents.emit).not.toHaveBeenCalledWith("output", expect.anything());
  });

  it("returns a generic RPC error without raw exception text, cause, or opaque secrets", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);
    mocks.buildQuotaDialogCommandOutput.mockRejectedValueOnce(
      new Error("request failed CANARY_OPAQUE_SECRET_xyz refresh_token=SECRET_TOKEN_VALUE"),
    );

    const handlers = host.getRpcHandlers()!;
    let thrown: unknown;
    try {
      await handlers.command(
        { command: "quota", sessionID: "session-secret" },
        { signal: new AbortController().signal, error: vi.fn() },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const err = thrown as Error;
    expect(err.message).toBe("Quota request failed");
    expect(err.cause).toBeUndefined();
    const serialized = JSON.stringify(err, Object.getOwnPropertyNames(err));
    expect(serialized).not.toContain("CANARY_OPAQUE_SECRET_xyz");
    expect(serialized).not.toContain("SECRET_TOKEN_VALUE");
    expect(String(thrown)).not.toContain("CANARY_OPAQUE_SECRET_xyz");
  });

  it("drops arbitrary strings from log extras even when keys are not token-like", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);
    const log = runtimeDependencies!.log as (
      message: string,
      extra?: Record<string, unknown>,
    ) => Promise<void>;
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      await log("collection failed", {
        details: "CANARY_OPAQUE_SECRET_xyz",
        error: "leak-me-please",
        detected: 2,
      });
      const serialized = JSON.stringify(info.mock.calls);
      expect(serialized).not.toContain("CANARY_OPAQUE_SECRET_xyz");
      expect(serialized).not.toContain("leak-me-please");
      expect(serialized).toContain('"detected":2');
    } finally {
      info.mockRestore();
    }
  });

  it("forwards toast notifications to RPC and ignores disabled command output", async () => {
    const host = createV2Context();
    await setupV2Server(host.context as never);
    expect(runtimeDependencies).toBeDefined();

    const showToast = runtimeDependencies!.showToast as (body: {
      title?: string;
      message: string;
      variant: "info" | "success" | "warning" | "error";
    }) => Promise<unknown>;
    await showToast({ title: "Quota", message: "80% remaining", variant: "info" });
    expect(host.rpcEvents.emit).toHaveBeenCalledWith(
      "notification",
      expect.objectContaining({
        title: "Quota",
        message: "80% remaining",
        variant: "info",
      }),
    );

    mocks.buildQuotaDialogCommandOutput.mockResolvedValueOnce({
      state: "noop",
      command: "quota",
      reason: "disabled",
    });
    const quota = host.commands.find((command) => command.name === "quota")!;
    await quota.execute({
      sessionID: "session-disabled",
      prompt: { text: "" },
      delivery: "steer",
    });
    expect(host.session.synthetic).not.toHaveBeenCalled();
  });

  it("aborts subscriptions, disposes registrations, and stays idempotent across reload", async () => {
    const first = createV2Context();
    const cleanup = await setupV2Server(first.context as never);
    const signal = first.events.getSignal();
    expect(signal?.aborted).toBe(false);

    await cleanup();
    await cleanup();
    expect(signal?.aborted).toBe(true);
    expect(first.registrations.rpc.dispose).toHaveBeenCalledOnce();
    expect(first.registrations.command.dispose).toHaveBeenCalledOnce();
    expect(first.registrations.tool.dispose).toHaveBeenCalledOnce();
    expect(first.registrations.hook.dispose).toHaveBeenCalledOnce();
    expect(mocks.disposeQuotaTelemetryOwner).toHaveBeenCalledOnce();

    const second = createV2Context();
    const secondCleanup = await setupV2Server(second.context as never);
    expect(second.context.event.subscribe).toHaveBeenCalledOnce();
    expect(second.commands).toHaveLength(QUOTA_DIALOG_COMMANDS.length);
    await secondCleanup();
    expect(second.events.getSignal()?.aborted).toBe(true);
  });

  it("releases partially owned registrations when setup fails", async () => {
    const host = createV2Context({ failAt: "hook" });

    await expect(setupV2Server(host.context as never)).rejects.toThrow("tool hook failed");
    expect(host.registrations.rpc.dispose).toHaveBeenCalled();
    expect(host.registrations.command.dispose).toHaveBeenCalled();
    expect(host.registrations.tool.dispose).toHaveBeenCalled();
    expect(host.events.getSignal()?.aborted ?? true).toBe(true);
  });
});
