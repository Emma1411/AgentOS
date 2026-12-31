import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const KEEP = 5;

/** Copie la base avant qu'une nouvelle version la migre. Retourne le chemin de la copie. */
export function backupBeforeMigration(path: string, targetVersion: number): string | undefined {
  if (path === ":memory:" || !existsSync(path)) return undefined;
  const db = new DatabaseSync(path);
  let backup: string;
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version < 1 || version >= targetVersion) return undefined;
    let timestamp = Date.now();
    backup = `${path}.avant-v${targetVersion}-${timestamp}`;
    while (existsSync(backup)) backup = `${path}.avant-v${targetVersion}-${++timestamp}`;
    // VACUUM INTO produit une copie cohérente, journal WAL compris.
    db.prepare("VACUUM INTO ?").run(backup);
  } finally {
    db.close();
  }
  const prefix = `${basename(path)}.avant-v`;
  const old = readdirSync(dirname(path)).filter((name) => name.startsWith(prefix))
    .sort((a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1))).slice(0, -KEEP);
  for (const name of old) rmSync(join(dirname(path), name), { force: true });
  return backup;
}