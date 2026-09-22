import type { QuotaDialogCommandOutputResult } from "../lib/quota-dialog-commands.js";

const dialogSizeSchema = {
  type: "string",
  enum: ["medium", "large", "xlarge"],
} as const;

const commandOutputResultSchema = {
  oneOf: [
    {
      type: "object",
      properties: {
        state: { type: "string", const: "output" },
        command: { type: "string" },
        title: { type: "string" },
        output: { type: "string" },
        dialogSize: dialogSizeSchema,
      },
      required: ["state", "command", "title", "output", "dialogSize"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        state: { type: "string", const: "noop" },
        command: { type: "string" },
        reason: { type: "string", const: "disabled" },
      },
      required: ["state", "command", "reason"],
      additionalProperties: false,
    },
  ],
} as const;

const commandOutputEventSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["output", "noop"] },
    command: { type: "string" },
    title: { type: "string" },
    output: { type: "string" },
    dialogSize: dialogSizeSchema,
    reason: { type: "string", const: "disabled" },
    sessionID: { type: "string" },
  },
  required: ["state", "command"],
  additionalProperties: false,
} as const;

export const quotaRpc = {
  id: "@slkiser/opencode-quota",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          title: { type: "string" },
          lines: { type: "array", items: { type: "string" } },
          refreshIntervalMs: { type: "number" },
        },
        required: ["enabled", "title", "lines", "refreshIntervalMs"],
        additionalProperties: false,
      },
    },
    command: {
      input: {
        type: "object",
        properties: {
          command: { type: "string" },
          args: { type: "string" },
          sessionID: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      output: commandOutputResultSchema,
    },
  },
  events: {
    notification: {
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" },
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
          sessionID: { type: "string" },
        },
        required: ["message", "variant"],
        additionalProperties: false,
      },
    },
    refresh: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    output: {
      schema: commandOutputEventSchema,
    },
  },
} as const;

export type QuotaRpcSnapshotInput = {
  sessionID?: string;
};

export type QuotaRpcSnapshot = {
  enabled: boolean;
  title: string;
  lines: string[];
  refreshIntervalMs: number;
};

export type QuotaRpcCommandInput = {
  command: string;
  args?: string;
  sessionID?: string;
};

export type QuotaRpcCommandOutput = QuotaDialogCommandOutputResult;

export type QuotaRpcNotification = {
  title?: string;
  message: string;
  variant: "info" | "success" | "warning" | "error";
  sessionID?: string;
};

export type QuotaRpcRefresh = {
  sessionID?: string;
};

export type QuotaRpcOutputEvent = QuotaDialogCommandOutputResult & {
  sessionID?: string;
};
