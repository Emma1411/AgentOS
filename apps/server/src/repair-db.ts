import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { repairSchema } from "./schema.js";

/** Sauvegarde la base, puis recrée les objets manquants si le schéma est compatible. */
export function repairDatabase(path: string, options: { migrateEmptyLegacy?: boolean } = {}): { backup: string; created: string[] } {
  if (!existsSync(path)) throw new Error(`Base introuvable : ${path}`);
  const db = new DatabaseSync(path);
  try {
    const backup = `${path}.backup-${Date.now()}`;
    db.prepare("VACUUM INTO ?").run(backup);
    try {
      return { backup, created: repairSchema(db, options) };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Réparation impossible.";
      throw new Error(`${message} Sauvegarde conservée : ${backup}`, { cause: error });
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const paths = args.filter((arg) => !arg.startsWith("--"));
    if (paths.length > 1 || args.some((arg) => arg.startsWith("--") && arg !== "--migrate-empty-legacy")) {
      throw new Error("Arguments invalides : indiquez un chemin et/ou --migrate-empty-legacy.");
    }
    const { backup, created } = repairDatabase(paths[0] ?? process.env.DB_PATH ?? "agent-ia.db", {
      migrateEmptyLegacy: args.includes("--migrate-empty-legacy"),
    });
    console.info(`Sauvegarde : ${backup}`);
    console.info(created.length ? `Objets recréés : ${created.join(", ")}` : "Rien à réparer.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Réparation impossible.");
    process.exitCode = 1;
  }
}