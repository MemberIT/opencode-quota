import { beforeEach, describe, expect, it, vi } from "vitest";

// A host only provides its own runtime. Importing the other adapter before
// selecting an entrypoint must not make the entire package unloadable.
vi.mock("@opencode-ai/plugin", () => {
  throw new Error("V1 host runtime is unavailable");
});
vi.mock("@opencode/plugin", () => {
  throw new Error("V2 host runtime is unavailable");
});
vi.mock("@opentui/solid", () => {
  throw new Error("TUI renderer is unavailable before host activation");
});

describe("package entrypoint isolation", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("loads the server package before either host runtime is activated", async () => {
    await expect(import("../src/index.js")).resolves.toMatchObject({
      default: {
        id: "@slkiser/opencode-quota",
        server: expect.any(Function),
        setup: expect.any(Function),
      },
      QuotaToastPlugin: expect.any(Function),
    });
  });

  it("loads the TUI package before either host renderer is activated", async () => {
    await expect(import("../src/tui.js")).resolves.toMatchObject({
      default: {
        id: "@slkiser/opencode-quota",
        tui: expect.any(Function),
        setup: expect.any(Function),
      },
    });
  });
});
