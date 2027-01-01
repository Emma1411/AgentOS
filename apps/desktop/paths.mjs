import { join } from "node:path";

/** Conserve les emplacements Electron d'AgentIA, même pour une nouvelle installation.
 * Le coffre système conserve séparément son identifiant de service AgentIA.
 */
export function configureHistoricalPaths(app, platform = process.platform) {
  const oldName = app.isPackaged ? "AgentIA" : "agent-ia-desktop";
  const userData = join(app.getPath("appData"), oldName);
  const logs = platform === "darwin"
    ? join(app.getPath("home"), "Library", "Logs", oldName)
    : join(userData, "logs");
  app.setPath("userData", userData);
  app.setPath("logs", logs);
}