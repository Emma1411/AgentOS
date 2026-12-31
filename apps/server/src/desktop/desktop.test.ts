import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { backupBeforeMigration } from "../persistence/backup.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { installFileLog, redact } from "./log.js";

const directory = mkdtempSync(join(tmpdir(), "desktop-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("application installée", () => {
  it("copie la base avant une migration, et seulement dans ce cas", () => {
    const path = join(directory, "agent-ia.db");
    expect(backupBeforeMigration(path, 99)).toBeUndefined();
    new SqliteRunStore(path).close();
    const db = new DatabaseSync(path);
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    db.close();
    expect(backupBeforeMigration(path, version)).toBeUndefined();
    for (let i = 0; i < 7; i += 1) expect(backupBeforeMigration(path, version + 1)).toBeDefined();
    expect(readdirSync(directory).filter((name) => name.includes(".avant-v")).length).toBeLessThanOrEqual(5);
  });

  it("écrit un journal sans les clés", () => {
    expect(redact("clé sk-abcdef123456 et Bearer abc.def")).toBe("clé [clé masquée] et Bearer [masqué]");
    const log = installFileLog(join(directory, "logs"));
    try {
      console.error("Échec avec %s", "tvly-abcdefgh1234");
    } finally {
      log.restore();
    }
    const text = readFileSync(log.file, "utf8");
    expect(text).toContain("Échec avec [clé masquée]");
    expect(text).not.toContain("tvly-");
  });

  it("fait tourner le journal volumineux avant les écritures suivantes", () => {
    const log = installFileLog(join(directory, "rotation"));
    try {
      writeFileSync(log.file, "x".repeat(1_000_000));
      log.write("fin du journal");
      log.write("nouveau journal");
      expect(readFileSync(`${log.file}.1`, "utf8")).toContain("fin du journal");
      expect(readFileSync(log.file, "utf8")).toContain("nouveau journal");
    } finally {
      log.restore();
    }
  });
});