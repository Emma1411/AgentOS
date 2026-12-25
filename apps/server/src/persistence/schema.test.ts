import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRunStore } from "./run-store.js";
import { migrateSchema } from "./schema.js";

const oldSchema = `
  CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, run_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX events_run ON events (run_id);
`;

const dropV4 =
  "DROP TABLE twin_items; DROP TABLE alerts; DROP TABLE watches; DROP TABLE monitoring_settings; DROP TABLE agent_versions; DROP TABLE scenarios; DROP TABLE evaluations; DROP TABLE shared_memory; DROP TABLE discussions; DROP TABLE proposals; DROP TABLE conversations; DROP TABLE missions; DROP TABLE agent_profiles; DROP TABLE org_units; DROP TABLE workspaces;";

describe("SQLite schema migrations", () => {
  it("rejects an incomplete versioned schema and rolls back pending migrations", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migrateSchema(db);
      db.exec(`PRAGMA foreign_keys = OFF;
        DROP TABLE twin_items;
        DROP TABLE org_units;
        CREATE TABLE organizations (id TEXT PRIMARY KEY);
        INSERT INTO organizations VALUES ('preserved');
        PRAGMA user_version = 10;`);
      expect(() => migrateSchema(db)).toThrow("Schéma SQLite incompatible : table org_units absente.");
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(10);
      expect(db.prepare("SELECT id FROM organizations").get()?.id).toBe("preserved");
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'twin_items'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("rejects missing organization columns and integrity triggers", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migrateSchema(db);
      db.exec("DROP TRIGGER org_units_validate_insert");
      expect(() => migrateSchema(db)).toThrow("trigger org_units_validate_insert absent");
      db.exec("PRAGMA foreign_keys = OFF; DROP TABLE org_units; CREATE TABLE org_units (id TEXT PRIMARY KEY)");
      expect(() => migrateSchema(db)).toThrow("colonnes de org_units manquantes");
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
    } finally {
      db.close();
    }
  });

  it("rejects missing non-organization objects without implicitly recreating them", () => {
    const db = new DatabaseSync(":memory:");
    try {
      migrateSchema(db);
      db.exec("DROP TABLE missions");
      expect(() => migrateSchema(db)).toThrow(/missions absent\(s\).*db:repair/);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'missions'").get()).toBeUndefined();
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
    } finally {
      db.close();
    }
  });

  it("adopts an actual unversioned runs/events database and preserves its data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-"));
    const path = join(dir, "legacy.db");
    try {
      const old = new DatabaseSync(path);
      old.exec(oldSchema);
      old
        .prepare("INSERT INTO runs (id, data) VALUES (?, ?)")
        .run(
          "run-1",
          JSON.stringify({
            runId: "run-1",
            status: "completed",
            output: "old",
          }),
        );
      old
        .prepare("INSERT INTO events (id, run_id, data) VALUES (?, ?, ?)")
        .run(
          "event-1",
          "run-1",
          JSON.stringify({
            id: "event-1",
            runId: "run-1",
            type: "run.completed",
          }),
        );
      old.close();
      let store = new SqliteRunStore(path);
      expect(store.getRun("run-1")).toEqual({
        runId: "run-1",
        status: "completed",
        output: "old",
      });
      expect(store.listEvents("run-1", 10)).toMatchObject([
        { id: "event-1", type: "run.completed" },
      ]);
      await store.set("global", "test", { kept: true });
      store.close();
      store = new SqliteRunStore(path);
      expect(await store.get("global", "test")).toEqual({ kept: true });
      expect(store.getRun("run-1")?.output).toBe("old");
      store.close();
      const check = new DatabaseSync(path);
      expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves all data in the later unversioned schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-current-"));
    const path = join(dir, "old.db");
    try {
      const db = new DatabaseSync(path);
      db.exec(`${oldSchema}
        CREATE TABLE agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE checkpoints (run_id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE memory_items (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
      `);
      db.prepare("INSERT INTO agents VALUES (?, ?)").run(
        "agent-1",
        JSON.stringify({
          id: "agent-1",
          name: "A",
          instructions: "x",
          model: "m",
        }),
      );
      db.prepare("INSERT INTO settings VALUES (?, ?)").run(
        "model-provider",
        JSON.stringify({ provider: "openai", model: "model" }),
      );
      db.prepare("INSERT INTO checkpoints VALUES (?, ?)").run(
        "run-1",
        JSON.stringify({
          agentId: "agent-1",
          messages: [],
          contextVariables: {},
          maxTurns: 2,
          remainingTurns: 1,
        }),
      );
      db.prepare("INSERT INTO memory_items VALUES (?, ?, ?)").run(
        "global",
        "key",
        JSON.stringify({ value: 3 }),
      );
      db.close();
      const store = new SqliteRunStore(path);
      expect(store.listAgents()).toMatchObject([{ id: "agent-1", name: "A" }]);
      expect(store.getProviderSettings()).toEqual({
        provider: "openai",
        model: "model",
      });
      expect(store.getCheckpoint("run-1")).toMatchObject({
        agentId: "agent-1",
        remainingTurns: 1,
      });
      expect(await store.get("global", "key")).toEqual({ value: 3 });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects future schema versions without changing their contents", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-future-"));
    const path = join(dir, "future.db");
    try {
      const db = new DatabaseSync(path);
      db.exec(
        "CREATE TABLE future (value TEXT); INSERT INTO future VALUES ('keep'); PRAGMA user_version = 999",
      );
      db.close();
      expect(() => new SqliteRunStore(path)).toThrow(
        "Version de schéma SQLite non prise en charge",
      );
      const check = new DatabaseSync(path);
      expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(
        999,
      );
      expect(check.prepare("SELECT value FROM future").get()?.value).toBe(
        "keep",
      );
      expect(
        check
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'runs'")
          .get(),
      ).toBeUndefined();
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a version 1 database without changing previous data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-v1-"));
    const path = join(dir, "v1.db");
    try {
      const initial = new SqliteRunStore(path);
      initial.saveRun({
        runId: "old",
        status: "completed",
        output: "preserved",
      });
      await initial.set("global", "fact", { value: 42 });
      initial.close();
      const v1 = new DatabaseSync(path);
      v1.exec(
        `${dropV4} DROP TABLE audit_entries; DROP TABLE approval_requests; DROP TABLE tool_policies; DROP TABLE run_transcripts; PRAGMA user_version = 1`,
      );
      v1.close();
      const migrated = new SqliteRunStore(path);
      expect(migrated.getRun("old")?.output).toBe("preserved");
      expect(await migrated.get("global", "fact")).toEqual({ value: 42 });
      expect(migrated.getTranscript("old")).toBeUndefined();
      migrated.saveCompletedRun({ runId: "new", status: "completed" }, [
        { role: "user", content: "hello" },
      ]);
      migrated.close();
      const reopened = new SqliteRunStore(path);
      expect(reopened.getTranscript("new")).toEqual({
        runId: "new",
        messages: [{ role: "user", content: "hello" }],
        complete: true,
        source: "transcript",
      });
      reopened.close();
      const db = new DatabaseSync(path);
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves version 2 and existing data if the version 3 migration fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-v2-fail-"));
    const path = join(dir, "v2.db");
    try {
      const initial = new SqliteRunStore(path);
      initial.saveRun({ runId: "old", status: "completed" });
      initial.close();
      const db = new DatabaseSync(path);
      db.exec(
        `${dropV4} DROP TABLE audit_entries; DROP TABLE approval_requests; DROP TABLE tool_policies; CREATE TABLE approval_requests (wrong TEXT); PRAGMA user_version = 2`,
      );
      db.close();
      expect(() => new SqliteRunStore(path)).toThrow();
      const check = new DatabaseSync(path);
      expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(2);
      expect(
        check.prepare("SELECT data FROM runs WHERE id = ?").get("old")?.data,
      ).toContain("completed");
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back all new tables and version changes for an incompatible legacy schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-invalid-"));
    const path = join(dir, "bad.db");
    try {
      const db = new DatabaseSync(path);
      db.exec(
        "CREATE TABLE runs (id TEXT PRIMARY KEY, wrong TEXT); INSERT INTO runs VALUES ('existing', 'keep')",
      );
      db.close();
      expect(() => new SqliteRunStore(path)).toThrow(
        "Schéma SQLite incompatible",
      );
      const check = new DatabaseSync(path);
      expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
      expect(check.prepare("SELECT wrong FROM runs").get()?.wrong).toBe("keep");
      expect(
        check
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'agents'")
          .get(),
      ).toBeUndefined();
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades v3 to org_units without changing legacy data and enables foreign keys", () => {
    const db = new DatabaseSync(":memory:");
    migrateSchema(db);
    db.exec(
      `${dropV4} PRAGMA user_version = 3; INSERT INTO agents VALUES ('legacy', '{"name":"Legacy"}')`,
    );
    db.exec("PRAGMA foreign_keys = OFF");
    migrateSchema(db);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(11);
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(
      db.prepare("SELECT data FROM agents WHERE id = ?").get("legacy")?.data,
    ).toBe('{"name":"Legacy"}');
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('workspaces', 'org_units', 'agent_profiles') ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: "agent_profiles" },
      { name: "org_units" },
      { name: "workspaces" },
    ]);
    db.exec(
      "INSERT INTO workspaces VALUES ('workspace-1', 'Workspace'); INSERT INTO org_units VALUES ('org-1', 'workspace-1', 'organization', NULL, 'Org', NULL); INSERT INTO org_units VALUES ('dept-1', 'workspace-1', 'department', 'org-1', 'Dept', NULL); INSERT INTO org_units VALUES ('team-1', 'workspace-1', 'team', 'dept-1', 'Team', NULL); INSERT INTO agent_profiles VALUES ('legacy', 'workspace-1', 'team-1', 'Lead', 'Operations', 'Calm'); UPDATE org_units SET lead_agent_id = 'legacy' WHERE id = 'team-1'",
    );
    expect(
      db
        .prepare("SELECT team_id, role FROM agent_profiles WHERE agent_id = ?")
        .get("legacy"),
    ).toEqual({ team_id: "team-1", role: "Lead" });
    expect(() =>
      db
        .prepare(
          "UPDATE agent_profiles SET team_id = 'missing' WHERE agent_id = 'legacy'",
        )
        .run(),
    ).toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO org_units VALUES ('bad', 'workspace-1', 'department', 'team-1', 'Bad', NULL)",
      ),
    ).toThrow(/hierarchy/i);
    expect(() =>
      db.exec("UPDATE org_units SET parent_id = 'team-1' WHERE id = 'org-1'"),
    ).toThrow(/hierarchy/i);
    expect(() =>
      db.exec(
        "UPDATE org_units SET lead_agent_id = 'unknown' WHERE id = 'team-1'",
      ),
    ).toThrow(/leader/i);
    expect(() =>
      db.exec(
        "UPDATE agent_profiles SET team_id = 'dept-1' WHERE agent_id = 'legacy'",
      ),
    ).toThrow(/team/i);
    expect(() =>
      db.exec("DELETE FROM agent_profiles WHERE agent_id = 'legacy'"),
    ).toThrow(/leader/i);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    migrateSchema(db);
    expect(db.prepare("SELECT count(*) AS n FROM workspaces").get()?.n).toBe(1);
    db.close();
  });

  it("rolls back an unsuccessful org_units v4 upgrade", () => {
    const db = new DatabaseSync(":memory:");
    migrateSchema(db);
    db.exec(
      `${dropV4} CREATE TABLE org_units (wrong TEXT); INSERT INTO runs VALUES ('old', 'keep'); PRAGMA user_version = 3`,
    );
    expect(() => migrateSchema(db)).toThrow();
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(3);
    expect(
      db.prepare("SELECT data FROM runs WHERE id = ?").get("old")?.data,
    ).toBe("keep");
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'workspaces'")
        .get(),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'org_units'")
        .get(),
    ).toEqual({ name: "org_units" });
    db.close();
  });

  it("refuses unrelated unversioned databases and incorrect event indexes", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-schema-unknown-"));
    try {
      const unknownPath = join(dir, "unrelated.db");
      const unknown = new DatabaseSync(unknownPath);
      unknown.exec("CREATE TABLE unrelated (data TEXT)");
      unknown.close();
      expect(() => new SqliteRunStore(unknownPath)).toThrow("non reconnue");
      const indexPath = join(dir, "index.db");
      const index = new DatabaseSync(indexPath);
      index.exec(
        `${oldSchema} DROP INDEX events_run; CREATE INDEX events_run ON events (data);`,
      );
      index.close();
      expect(() => new SqliteRunStore(indexPath)).toThrow(
        "index des événements",
      );
      const check = new DatabaseSync(indexPath);
      expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
      expect(check.prepare("PRAGMA index_info('events_run')").get()?.name).toBe(
        "data",
      );
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
