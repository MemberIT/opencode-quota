import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveV2OpenCodeDbPath } from "../src/lib/opencode-storage-v2.js";

describe("V2 OpenCode token storage path", () => {
  it("uses an explicit DB path before OPENCODE_DB and XDG", () => {
    expect(
      resolveV2OpenCodeDbPath({
        dbPath: "/mounted/opencode.db",
        env: {
          OPENCODE_DB: "/configured/opencode.db",
          XDG_DATA_HOME: "/xdg/data",
        },
      }),
    ).toBe("/mounted/opencode.db");
  });

  it("uses OPENCODE_DB before the V2 Global.Path.data XDG location", () => {
    expect(
      resolveV2OpenCodeDbPath({
        env: {
          OPENCODE_DB: "/configured/opencode.db",
          XDG_DATA_HOME: "/xdg/data",
        },
      }),
    ).toBe("/configured/opencode.db");
  });

  it("derives the default from V2 Global.Path.data without V1 fallback directories", () => {
    expect(
      resolveV2OpenCodeDbPath({
        env: { XDG_DATA_HOME: "/xdg/data" },
        homeDir: "/home/test",
      }),
    ).toBe(join("/xdg/data", "opencode", "opencode.db"));
  });
});
