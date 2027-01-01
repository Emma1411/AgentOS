import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { configureHistoricalPaths } from "./paths.mjs";

for (const platform of ["win32", "linux", "darwin"]) {
  for (const isPackaged of [true, false]) {
    test(`chemins historiques ${platform}, ${isPackaged ? "installé" : "développement"}`, () => {
      const base = join("root", "appData");
      const home = join("root", "home");
      const paths = { appData: base, home };
      const app = {
        isPackaged,
        getPath: (name) => paths[name],
        setPath: (name, value) => { paths[name] = value; },
      };
      configureHistoricalPaths(app, platform);
      const oldName = isPackaged ? "AgentIA" : "agent-ia-desktop";
      assert.equal(paths.userData, join(base, oldName));
      assert.equal(paths.logs, platform === "darwin"
        ? join(home, "Library", "Logs", oldName)
        : join(base, oldName, "logs"));
    });
  }
}