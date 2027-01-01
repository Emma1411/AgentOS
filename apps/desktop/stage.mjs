// Assemble dans « stage » tout ce que l'application installée contient.
import { execSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const json = (path) => JSON.parse(readFileSync(here(path), "utf8"));
const withoutTests = { recursive: true, filter: (source) => !source.includes(".test.") };

rmSync(here("stage"), { recursive: true, force: true });
mkdirSync(here("stage"), { recursive: true });
cpSync(here("main.mjs"), here("stage/main.mjs"));
cpSync(here("paths.mjs"), here("stage/paths.mjs"));
cpSync(here("../server/dist"), here("stage/server/dist"), withoutTests);
cpSync(here("../dashboard/dist"), here("stage/dashboard/dist"), { recursive: true });
cpSync(here("../../packages/agents/dist"), here("stage/agents/dist"), withoutTests);
const agents = json("../../packages/agents/package.json");
writeFileSync(here("stage/agents/package.json"), JSON.stringify({ ...agents, devDependencies: undefined, scripts: undefined }));

// versions exactes déjà installées et testées dans le dépôt
const installed = (name) => json(`../../node_modules/${name}/package.json`).version;
const server = json("../server/package.json").dependencies;
const openai = Object.keys(agents.dependencies);
const dependencies = Object.fromEntries([...Object.keys(server), ...openai]
  .filter((name) => name !== "@agentflow/agents")
  .map((name) => [name, installed(name)]));
dependencies["@agentflow/agents"] = "file:./agents";
const desktop = json("package.json");
writeFileSync(here("stage/package.json"), JSON.stringify({
  name: "agentflow", productName: "AgentFlow", version: desktop.version, description: "AgentFlow",
  author: "AgentFlow", license: "Apache-2.0", type: "module", main: "main.mjs", dependencies,
}, null, 2));
cpSync(here("../../LICENSE"), here("stage/LICENSE"));
cpSync(here("../../LICENSE-MIT"), here("stage/LICENSE-MIT"));
cpSync(here("../../NOTICE"), here("stage/NOTICE"));
// --install-links copie le paquet local au lieu de créer un lien
execSync("npm install --omit=dev --install-links --no-audit --no-fund", { cwd: here("stage"), stdio: "inherit" });