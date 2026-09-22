import type { Plugin } from "@opencode/plugin/tui";
import type { TuiPlugin } from "@opencode-ai/plugin/tui";

// The selected host supplies its own Solid/OpenTUI runtime. Loading either
// renderer eagerly would couple both hosts to the other version's runtime.
const tui: TuiPlugin = async (...args) => {
  const { default: v1 } = await import("./tui-v1.js");
  return v1.tui(...args);
};

const pluginModule = {
  id: "@slkiser/opencode-quota",
  tui,
  async setup(context: Plugin.Context) {
    const { setupV2Tui } = await import("./v2/tui.js");
    return setupV2Tui(context);
  },
};

export default pluginModule;
