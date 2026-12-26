mets// Démarre le serveur compilé, écrit une donnée, redémarre et vérifie qu'elle existe encore.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "agent-ia-smoke-"));
const database = join(directory, "smoke.db");

async function availablePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function start(port) {
  const base = `http://127.0.0.1:${port}/api`;
  const server = spawn(process.execPath, ["apps/server/dist/server.js"], {
    // Liste blanche explicite : aucune clé API ni variable de configuration n'est transmise.
    env: Object.fromEntries(
      ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"].flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]]],
      ).concat([["PORT", String(port)], ["DB_PATH", database]]),
    ),
    stdio: "inherit",
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (server.exitCode !== null || server.signalCode !== null) break;
    try {
      if ((await fetch(`${base}/health`)).ok) return { server, base };
    } catch {
      // Le serveur n'est pas encore prêt.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stop(server);
  throw new Error("Le serveur compilé n'a pas démarré.");
}

async function stop(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise((resolve) => server.once("exit", resolve));
  server.kill();
  let timer;
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Arrêt du serveur expiré.")), 5_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let server;
try {
  const port = await availablePort();
  ({ server } = await start(port));
  const created = await fetch(`http://127.0.0.1:${port}/api/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "smoke" }),
  });
  if (created.status !== 201) throw new Error(`Création refusée : ${created.status}`);
  await stop(server);
  ({ server } = await start(port));
  const response = await fetch(`http://127.0.0.1:${port}/api/workspaces`);
  if (!response.ok) throw new Error(`Lecture refusée : ${response.status}`);
  const workspaces = await response.json();
  if (!workspaces.some((workspace) => workspace.name === "smoke")) {
    throw new Error("Donnée perdue au redémarrage.");
  }
  console.log("Smoke test réussi.");
} finally {
  if (server && server.exitCode === null && server.signalCode === null) await stop(server);
  rmSync(directory, { recursive: true, force: true });
}
