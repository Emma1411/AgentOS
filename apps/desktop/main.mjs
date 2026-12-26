// Emballage seulement : aucune logique métier ici.
import { app, BrowserWindow, dialog, shell } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let running;

function openWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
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

async function start() {
  await app.whenReady();
  const { startApp } = await import("../server/dist/server.js");
  running = await startApp({
    dbPath: join(app.getPath("userData"), "agent-ia.db"),
    dashboardDir: fileURLToPath(new URL("../dashboard/dist", import.meta.url)),
    port: 0,
  });
  openWindow();
  // utilisé par la vérification automatique
  if (process.env.AGENT_IA_DESKTOP_CHECK) {
    const health = await (await fetch(`${running.url}/api/health`)).json();
    console.log(`Vérification bureau : ${health.status}`);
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
    dialog.showErrorBox(
      "AgentIA ne peut pas démarrer",
      error instanceof Error ? error.message : String(error),
    );
    app.exit(1);
  });
}