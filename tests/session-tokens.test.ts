import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSessionTokenSummary: vi.fn(),
  getSessionTreeTokenSummary: vi.fn(),
}));

vi.mock("../src/lib/quota-stats.js", () => {
  class SessionNotFoundError extends Error {
    sessionID: string;
    checkedPath: string;

    constructor(sessionID: string, checkedPath: string) {
      super(`Session not found: ${sessionID}`);
      this.name = "SessionNotFoundError";
      this.sessionID = sessionID;
      this.checkedPath = checkedPath;
    }
  }

  return {
    ...mocks,
    SessionNotFoundError,
  };
});

import { fetchSessionTokensForDisplay } from "../src/lib/session-tokens.js";

describe("fetchSessionTokensForDisplay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not read session storage when token display is disabled or the session is missing", async () => {
    await expect(
      fetchSessionTokensForDisplay({ enabled: false, sessionID: "ses_root", scope: "tree" }),
    ).resolves.toEqual({});
    await expect(fetchSessionTokensForDisplay({ enabled: true, scope: "tree" })).resolves.toEqual(
      {},
    );
    expect(mocks.getSessionTokenSummary).not.toHaveBeenCalled();
    expect(mocks.getSessionTreeTokenSummary).not.toHaveBeenCalled();
  });
});
