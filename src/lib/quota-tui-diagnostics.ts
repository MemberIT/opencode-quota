import type { TuiConfigDiagnostics } from "./tui-config-diagnostics.js";

export interface NativeQuotaTuiDiagnostics {
  kind: "native";
  hostVersion: string;
  entrypoint: "./tui";
  discovery: "automatic" | "configured" | "unknown";
  inventory: readonly string[];
  clientLoad: "unknown";
}

export type QuotaTuiDiagnostics = TuiConfigDiagnostics | NativeQuotaTuiDiagnostics;

export function isNativeQuotaTuiDiagnostics(
  diagnostics: QuotaTuiDiagnostics,
): diagnostics is NativeQuotaTuiDiagnostics {
  return "kind" in diagnostics && diagnostics.kind === "native";
}
