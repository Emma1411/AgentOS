// Emballage seulement : aucune logique métier ici.
import { app, BrowserWindow, dialog, shell } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configureHistoricalPaths } from "./paths.mjs";

// À faire avant le verrou d'instance et l'initialisation du serveur Electron.
configureHistoricalPaths(app);

// installé : tout est à côté de ce fichier ; en développement : dans le dépôt
const root = app.isPackaged ? "./" : "../";
const at = (path) => new URL(`${root}${path}`, import.meta.url);
let running;

function openWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  // les liens externes s'ouvrent dans le navigateur, jamais dans l'application
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== running.url) event.preventDefault();
  });
  void window.loadURL(running.url);
}

/** Dossiers visibles par l'utilisateur ; la base et les clés restent ailleurs. */
function folders() {
  // Chemin historique conservé pour retrouver les documents existants.
  const base = join(app.getPath("documents"), "AgentIA");
  const filesDir = join(base, "Partage");
  const outputDir = join(base, "Livrables");
  mkdirSync(filesDir, { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  return { filesDir, outputDir };
}

async function start() {
  await app.whenReady();
  const { startApp } = await import(at("server/dist/server.js").href);
  running = await startApp({
    dbPath: join(app.getPath("userData"), "agent-ia.db"),
    dashboardDir: fileURLToPath(at("dashboard/dist")),
    logDir: app.getPath("logs"),
    ...folders(),
    port: 0,
  });
  openWindow();
  // utilisé par la vérification automatique
  if (process.env.AGENT_IA_DESKTOP_CHECK) {
    const health = await (await fetch(`${running.url}/api/health`)).json();
    const tools = await (await fetch(`${running.url}/api/tools`)).json();
    console.log(`Vérification bureau : ${health.status}, ${tools.length} outils`);
    app.quit();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => BrowserWindow.getAllWindows()[0]?.focus());
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (!running) return;
    event.preventDefault();
    const closing = running;
    running = undefined;
    void closing.close().finally(() => app.quit());
  });
  start().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (process.env.AGENT_IA_DESKTOP_CHECK) console.log(`Échec : ${message}`);
    else dialog.showErrorBox("AgentFlow ne peut pas démarrer", `${message}\n\nJournal : ${app.getPath("logs")}`);
    app.exit(1);
  });
}