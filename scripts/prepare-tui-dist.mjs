import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import babel from "@babel/core";
import typescriptPreset from "@babel/preset-typescript";
import solidPreset from "babel-preset-solid";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Keep the existing direct file:// TUI entrypoint usable alongside ./tui.
// It dispatches to compiled adapters rather than shipping renderer source.
await fs.copyFile(path.join(rootDir, "src", "tui.ts"), path.join(rootDir, "dist", "tui.tsx"));

for (const entry of ["tui-v1", "v2/tui"]) {
  const sourcePath = path.join(rootDir, "src", `${entry}.tsx`);
  const source = await fs.readFile(sourcePath, "utf8");
  const transformed = await babel.transformAsync(source, {
    filename: sourcePath,
    configFile: false,
    babelrc: false,
    presets: [
      [solidPreset, { moduleName: "@opentui/solid", generate: "universal" }],
      [typescriptPreset],
    ],
  });

  if (!transformed?.code) {
    throw new Error(`Babel transform returned empty output for ${entry}`);
  }

  await fs.writeFile(path.join(rootDir, "dist", `${entry}.js`), `${transformed.code}\n`);
  await fs.rm(path.join(rootDir, "dist", `${entry}.jsx`), { force: true });
  await fs.rm(path.join(rootDir, "dist", `${entry}.jsx.map`), { force: true });
}
