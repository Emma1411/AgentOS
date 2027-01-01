// Mode développeur sans Vite : l'API et l'interface compilée sur une seule adresse.
import { fileURLToPath } from "node:url";
import { startApp } from "../apps/server/dist/server.js";

const app = await startApp({
  dbPath:
    process.env.DB_PATH ??
    fileURLToPath(new URL("../apps/server/agent-ia.db", import.meta.url)),
  dashboardDir: fileURLToPath(new URL("../apps/dashboard/dist", import.meta.url)),
  port: Number(process.env.PORT ?? 8787),
});
console.info(`AgentFlow disponible sur ${app.url}`);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}