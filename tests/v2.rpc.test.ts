import { describe, expect, it } from "vitest";

import { QUOTA_DIALOG_COMMANDS } from "../src/lib/quota-dialog-commands.js";
import {
  type QuotaRpcCommandInput,
  type QuotaRpcNotification,
  type QuotaRpcOutputEvent,
  type QuotaRpcRefresh,
  type QuotaRpcSnapshot,
  type QuotaRpcSnapshotInput,
  quotaRpc,
} from "../src/v2/rpc.js";

describe("quotaRpc portable contract", () => {
  it("uses the preserved plugin id and JSON Schema methods without V2 SDK runtime imports", () => {
    expect(quotaRpc.id).toBe("@slkiser/opencode-quota");

    expect(Object.keys(quotaRpc.methods)).toEqual(["snapshot", "command"]);
    expect(Object.keys(quotaRpc.events)).toEqual(["notification", "refresh", "output"]);
  });

  it("describes snapshot as session-scoped sidebar state", () => {
    const method = quotaRpc.methods.snapshot;
    expect(method.input).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(method.input.properties).toEqual({
      sessionID: { type: "string" },
    });
    expect(method.input.required ?? []).not.toContain("sessionID");

    expect(method.output).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(method.output.properties).toEqual({
      enabled: { type: "boolean" },
      title: { type: "string" },
      lines: { type: "array", items: { type: "string" } },
      refreshIntervalMs: { type: "number" },
    });
    expect(method.output.required).toEqual(["enabled", "title", "lines", "refreshIntervalMs"]);
    expect(JSON.stringify(method.output)).not.toMatch(/credential|token|cookie|authorization/i);

    const input: QuotaRpcSnapshotInput = { sessionID: "session-1" };
    const snapshot: QuotaRpcSnapshot = {
      enabled: true,
      title: "Quota",
      lines: ["Copilot  80%"],
      refreshIntervalMs: 60_000,
    };
    expect(input.sessionID).toBe("session-1");
    expect(snapshot.lines).toEqual(["Copilot  80%"]);
  });

  it("returns the existing dialog command result from command()", () => {
    const method = quotaRpc.methods.command;
    expect(method.input).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(method.input.properties).toEqual({
      command: { type: "string" },
      args: { type: "string" },
      sessionID: { type: "string" },
    });
    expect(method.input.required).toEqual(["command"]);

    const outputSchema = method.output;
    expect(outputSchema && typeof outputSchema === "object").toBe(true);
    const commandOutput = outputSchema as Record<string, unknown>;
    const variants = Array.isArray(commandOutput.oneOf) ? commandOutput.oneOf : [commandOutput];
    const serialized = JSON.stringify(outputSchema);
    expect(serialized).toContain('"output"');
    expect(serialized).toContain('"noop"');
    expect(serialized).toContain("disabled");
    expect(serialized).toContain("dialogSize");
    expect(serialized).not.toMatch(/credential|access_token|refresh_token/i);
    expect(variants.length).toBeGreaterThanOrEqual(1);

    const catalogIds = QUOTA_DIALOG_COMMANDS.map((spec) => spec.id);
    expect(catalogIds).toEqual(
      expect.arrayContaining(["quota", "quota_status", "tokens_today", "tokens_session"]),
    );

    const input: QuotaRpcCommandInput = {
      command: "quota",
      args: "",
      sessionID: "session-1",
    };
    expect(input.command).toBe("quota");
  });

  it("declares object event payloads with optional session scoping", () => {
    expect(quotaRpc.events.notification.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(quotaRpc.events.notification.schema.properties).toEqual({
      title: { type: "string" },
      message: { type: "string" },
      variant: { type: "string", enum: ["info", "success", "warning", "error"] },
      sessionID: { type: "string" },
    });
    expect(quotaRpc.events.notification.schema.required).toEqual(["message", "variant"]);

    expect(quotaRpc.events.refresh.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(quotaRpc.events.refresh.schema.properties).toEqual({
      sessionID: { type: "string" },
    });

    const outputSchema = quotaRpc.events.output.schema;
    expect(outputSchema && typeof outputSchema === "object").toBe(true);
    const eventOutput = outputSchema as Record<string, unknown>;
    expect(eventOutput.type === "object" || Array.isArray(eventOutput.oneOf)).toBe(true);
    const serialized = JSON.stringify(eventOutput);
    expect(serialized).toContain("sessionID");
    expect(serialized).toContain('"output"');
    expect(serialized).toContain('"noop"');

    const notification: QuotaRpcNotification = {
      message: "Quota updated",
      variant: "info",
      sessionID: "session-1",
    };
    const refresh: QuotaRpcRefresh = { sessionID: "session-1" };
    const output: QuotaRpcOutputEvent = {
      state: "output",
      command: "quota",
      title: "OpenCode Quota",
      output: "ok",
      dialogSize: "xlarge",
      sessionID: "session-1",
    };
    expect(notification.variant).toBe("info");
    expect(refresh.sessionID).toBe("session-1");
    expect(output.state).toBe("output");
  });
});
