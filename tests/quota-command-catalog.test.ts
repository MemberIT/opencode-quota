import { describe, expect, it } from "vitest";

import { isQuotaDialogCommand, QUOTA_DIALOG_COMMANDS } from "../src/lib/quota-command-catalog.js";

describe("quota command catalog", () => {
  it("exports the shared slash catalog without requiring storage or auth runtime", () => {
    const ids = QUOTA_DIALOG_COMMANDS.map((command) => command.id);
    expect(ids).toEqual([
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
    ]);
    expect(isQuotaDialogCommand("tokens_today")).toBe(true);
    expect(isQuotaDialogCommand("not_a_command")).toBe(false);
    expect(QUOTA_DIALOG_COMMANDS.find((command) => command.id === "tokens_session_all")).toEqual(
      expect.objectContaining({
        slashName: "tokens_session_all",
        requiresSession: true,
      }),
    );
  });
});
