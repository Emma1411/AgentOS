import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repairDatabase } from "./repair-db.js";
import { SqliteRunStore } from "./run-store.js";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "agent-ia-repair-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function legacyDatabase(path: string): void {
  new SqliteRunStore(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO workspaces VALUES ('w', 'Conservé');
      DROP TABLE org_units; DROP TABLE agent_profiles;
      CREATE TABLE agent_profiles (workspace_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (workspace_id, id));
      CREATE TABLE organizations (workspace_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT);
      CREATE TABLE departments (workspace_id TEXT NOT NULL, id TEXT NOT NULL, organization_id TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT);
      CREATE TABLE teams (workspace_id TEXT NOT NULL, id TEXT NOT NULL, organization_id TEXT NOT NULL, department_id TEXT NOT NULL, name TEXT NOT NULL, leader_id TEXT);
      CREATE TABLE team_memberships (workspace_id TEXT NOT NULL, team_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        FOREIGN KEY (workspace_id, agent_id) REFERENCES agent_profiles (workspace_id, id));`);
  } finally {
    db.close();
  }
}

describe("réparation de la base", () => {
  it("refuse de démarrer, sauvegarde puis répare sans perdre de données", () => {
    const path = join(directory, "agent-ia.db");
    new SqliteRunStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO workspaces (id, name) VALUES ('w', 'Mon espace'); DROP TABLE org_units; DROP TABLE missions;");
    db.close();
    expect(() => new SqliteRunStore(path)).toThrow("db:repair");
    const { backup, created } = repairDatabase(path);
    expect(created).toEqual(expect.arrayContaining(["org_units", "missions", "org_units_validate_insert"]));
    const store = new SqliteRunStore(path);
    expect(store.connection.prepare("SELECT name FROM workspaces").get()?.name).toBe("Mon espace");
    store.close();
    const copy = new DatabaseSync(backup, { readOnly: true });
    expect(copy.prepare("SELECT count(*) AS n FROM workspaces").get()?.n).toBe(1);
    expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name = 'org_units'").get()).toBeUndefined();
    copy.close();
  }, 20_000);

  it("garde la sauvegarde et annule les changements si une table existante est incompatible", () => {
    const path = join(directory, "agent-ia.db");
    new SqliteRunStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("DROP TABLE org_units; DROP TABLE agent_profiles; CREATE TABLE agent_profiles (id TEXT); INSERT INTO agent_profiles VALUES ('keep');");
    db.close();
    expect(() => repairDatabase(path)).toThrow(/colonnes de agent_profiles manquantes.*Sauvegarde conservée/s);
    const check = new DatabaseSync(path);
    expect(check.prepare("SELECT id FROM agent_profiles").get()?.id).toBe("keep");
    expect(check.prepare("SELECT name FROM sqlite_schema WHERE name = 'org_units'").get()).toBeUndefined();
    expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
    check.close();
    expect(readdirSync(directory).filter((name) => name.includes(".backup-"))).toHaveLength(1);
  }, 20_000);

  it("accepte une table existante qui impose une contrainte NOT NULL supplémentaire", () => {
    const path = join(directory, "stricter.db");
    new SqliteRunStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = OFF; DROP TABLE workspaces; CREATE TABLE workspaces (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL); DROP TABLE org_units;");
    db.close();
    expect(repairDatabase(path).created).toContain("org_units");
    new SqliteRunStore(path).close();
  }, 20_000);

  it("migre explicitement les anciennes tables vides en conservant les données et les références historiques", () => {
    const path = join(directory, "legacy.db");
    legacyDatabase(path);
    const { backup, created } = repairDatabase(path, { migrateEmptyLegacy: true });
    expect(created).toEqual(expect.arrayContaining(["agent_profiles", "org_units", "org_units_validate_insert"]));
    const store = new SqliteRunStore(path);
    expect(store.connection.prepare("SELECT name FROM workspaces WHERE id = 'w'").get()?.name).toBe("Conservé");
    expect(store.connection.prepare("SELECT name FROM sqlite_schema WHERE name = 'legacy_agent_profiles'").get()).toBeDefined();
    expect(store.connection.prepare("PRAGMA foreign_key_list('team_memberships')").all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ table: "legacy_agent_profiles" }),
    ]));
    expect(store.connection.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    store.close();
    const copy = new DatabaseSync(backup, { readOnly: true });
    expect(copy.prepare("PRAGMA table_info('agent_profiles')").all().map((column) => column.name)).toEqual(["workspace_id", "id", "name", "status"]);
    copy.close();
  }, 20_000);

  it("refuse de migrer automatiquement une ancienne organisation contenant des données", () => {
    const path = join(directory, "legacy-nonempty.db");
    legacyDatabase(path);
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO agent_profiles VALUES ('w', 'id', 'Conservé', 'active')");
    db.close();
    expect(() => repairDatabase(path, { migrateEmptyLegacy: true })).toThrow(/agent_profiles contient des données.*Sauvegarde conservée/s);
    const check = new DatabaseSync(path, { readOnly: true });
    expect(check.prepare("SELECT name FROM agent_profiles").get()?.name).toBe("Conservé");
    expect(check.prepare("SELECT name FROM sqlite_schema WHERE name = 'legacy_agent_profiles'").get()).toBeUndefined();
    expect(check.prepare("SELECT name FROM sqlite_schema WHERE name = 'org_units'").get()).toBeUndefined();
    check.close();
  }, 20_000);

  it("sauvegarde également les données encore présentes dans le journal WAL", () => {
    const path = join(directory, "wal.db");
    new SqliteRunStore(path).close();
    const writer = new DatabaseSync(path);
    try {
      writer.exec("PRAGMA journal_mode = WAL; INSERT INTO workspaces VALUES ('wal', 'Présent dans WAL'); DROP TABLE missions;");
      const { backup } = repairDatabase(path);
      const copy = new DatabaseSync(backup, { readOnly: true });
      expect(copy.prepare("SELECT name FROM workspaces WHERE id = 'wal'").get()?.name).toBe("Présent dans WAL");
      expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name = 'missions'").get()).toBeUndefined();
      copy.close();
    } finally {
      writer.close();
    }
  }, 20_000);

  it("refuse une version inconnue et ne crée pas de base absente", () => {
    const path = join(directory, "future.db");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA user_version = 999");
    db.close();
    expect(() => repairDatabase(path)).toThrow("Version de schéma non réparable : 999");
    expect(() => repairDatabase(join(directory, "absente.db"))).toThrow("Base introuvable");
  });

  it("annule la réparation si des données référencent une ligne absente", () => {
    const path = join(directory, "invalid-fk.db");
    new SqliteRunStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = OFF; INSERT INTO missions VALUES ('m', 'absent', '{}'); DROP TABLE discussions;");
    db.close();
    expect(() => repairDatabase(path)).toThrow("références de clés étrangères invalides");
    const check = new DatabaseSync(path, { readOnly: true });
    expect(check.prepare("SELECT id FROM missions").get()?.id).toBe("m");
    expect(check.prepare("SELECT name FROM sqlite_schema WHERE name = 'discussions'").get()).toBeUndefined();
    check.close();
  }, 20_000);
});