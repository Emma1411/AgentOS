import { DatabaseSync } from "node:sqlite";

export const CURRENT_SCHEMA_VERSION = 11;
const REPAIR_HINT = " Lancez « npm run db:repair --workspace @agentflow/server » (une sauvegarde est créée).";

// The first migration also adopts the unversioned schemas produced by earlier releases.
const MIGRATIONS = [
  `
    CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS checkpoints (run_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_items (
      scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (scope, key)
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE, run_id TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_run ON events (run_id);
  `,
  `CREATE TABLE run_transcripts (run_id TEXT PRIMARY KEY, data TEXT NOT NULL);`,
  `
    CREATE TABLE tool_policies (
      agent_id TEXT NOT NULL, tool_name TEXT NOT NULL, decision TEXT NOT NULL,
      updated_at TEXT NOT NULL, PRIMARY KEY (agent_id, tool_name)
    );
    CREATE TABLE approval_requests (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, arguments TEXT NOT NULL,
      continuation TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL, decided_at TEXT
    );
    CREATE INDEX approval_requests_status_expiry ON approval_requests (status, expires_at);
    CREATE TABLE audit_entries (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL,
      subject TEXT NOT NULL, outcome TEXT NOT NULL, created_at TEXT NOT NULL,
      details TEXT NOT NULL
    );
    CREATE INDEX audit_entries_created_at ON audit_entries (created_at);
  `,
  `
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE org_units (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      kind TEXT NOT NULL CHECK (kind IN ('organization','department','team')),
      parent_id TEXT, name TEXT NOT NULL, lead_agent_id TEXT,
      UNIQUE(id, workspace_id),
      FOREIGN KEY(parent_id, workspace_id) REFERENCES org_units(id,workspace_id)
    );
    CREATE TABLE agent_profiles (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id),
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      team_id TEXT, role TEXT NOT NULL, specialty TEXT NOT NULL, personality TEXT NOT NULL,
      FOREIGN KEY(team_id,workspace_id) REFERENCES org_units(id,workspace_id)
    );
    CREATE TRIGGER org_units_validate_insert BEFORE INSERT ON org_units BEGIN
      SELECT RAISE(ABORT, 'invalid organization hierarchy') WHERE
        (NEW.kind = 'organization' AND NEW.parent_id IS NOT NULL) OR
        (NEW.kind = 'department' AND NOT EXISTS (
          SELECT 1 FROM org_units WHERE id = NEW.parent_id AND workspace_id = NEW.workspace_id AND kind = 'organization'
        )) OR
        (NEW.kind = 'team' AND NOT EXISTS (
          SELECT 1 FROM org_units WHERE id = NEW.parent_id AND workspace_id = NEW.workspace_id AND kind = 'department'
        )) OR
        (NEW.parent_id IS NOT NULL AND EXISTS (
          WITH RECURSIVE ancestors(id) AS (
            SELECT NEW.parent_id UNION
            SELECT unit.parent_id FROM org_units AS unit JOIN ancestors ON unit.id = ancestors.id
              WHERE unit.workspace_id = NEW.workspace_id AND unit.parent_id IS NOT NULL
          ) SELECT 1 FROM ancestors WHERE id = NEW.id
        ));
    END;
    CREATE TRIGGER org_units_validate_update BEFORE UPDATE OF id, workspace_id, kind, parent_id ON org_units BEGIN
      SELECT RAISE(ABORT, 'invalid organization hierarchy') WHERE
        (NEW.kind = 'organization' AND NEW.parent_id IS NOT NULL) OR
        (NEW.kind = 'department' AND NOT EXISTS (
          SELECT 1 FROM org_units WHERE id = NEW.parent_id AND workspace_id = NEW.workspace_id AND kind = 'organization'
        )) OR
        (NEW.kind = 'team' AND NOT EXISTS (
          SELECT 1 FROM org_units WHERE id = NEW.parent_id AND workspace_id = NEW.workspace_id AND kind = 'department'
        )) OR
        (NEW.parent_id IS NOT NULL AND EXISTS (
          WITH RECURSIVE ancestors(id) AS (
            SELECT NEW.parent_id UNION
            SELECT unit.parent_id FROM org_units AS unit JOIN ancestors ON unit.id = ancestors.id
              WHERE unit.workspace_id = NEW.workspace_id AND unit.parent_id IS NOT NULL
          ) SELECT 1 FROM ancestors WHERE id = NEW.id
        )) OR EXISTS (
          SELECT 1 FROM org_units AS child WHERE child.workspace_id = NEW.workspace_id AND child.parent_id = NEW.id AND
            ((child.kind = 'department' AND NEW.kind <> 'organization') OR
             (child.kind = 'team' AND NEW.kind <> 'department') OR child.kind = 'organization')
        );
    END;
    CREATE TRIGGER org_units_leader_insert BEFORE INSERT ON org_units WHEN NEW.lead_agent_id IS NOT NULL BEGIN
      SELECT RAISE(ABORT, 'team leader must be a member') WHERE NEW.kind <> 'team' OR NOT EXISTS (
        SELECT 1 FROM agent_profiles WHERE agent_id = NEW.lead_agent_id AND workspace_id = NEW.workspace_id AND team_id = NEW.id
      );
    END;
    CREATE TRIGGER org_units_leader_update BEFORE UPDATE OF id, workspace_id, kind, lead_agent_id ON org_units WHEN NEW.lead_agent_id IS NOT NULL BEGIN
      SELECT RAISE(ABORT, 'team leader must be a member') WHERE NEW.kind <> 'team' OR NOT EXISTS (
        SELECT 1 FROM agent_profiles WHERE agent_id = NEW.lead_agent_id AND workspace_id = NEW.workspace_id AND team_id = NEW.id
      );
    END;
    CREATE TRIGGER agent_profiles_validate_insert BEFORE INSERT ON agent_profiles WHEN NEW.team_id IS NOT NULL BEGIN
      SELECT RAISE(ABORT, 'agent profile team must be a team unit') WHERE NOT EXISTS (
        SELECT 1 FROM org_units WHERE id = NEW.team_id AND workspace_id = NEW.workspace_id AND kind = 'team'
      );
    END;
    CREATE TRIGGER agent_profiles_validate_update BEFORE UPDATE OF agent_id, workspace_id, team_id ON agent_profiles BEGIN
      SELECT RAISE(ABORT, 'agent profile team must be a team unit') WHERE NEW.team_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM org_units WHERE id = NEW.team_id AND workspace_id = NEW.workspace_id AND kind = 'team'
      );
      SELECT RAISE(ABORT, 'team leader must remain a member') WHERE EXISTS (
        SELECT 1 FROM org_units WHERE workspace_id = OLD.workspace_id AND lead_agent_id = OLD.agent_id
          AND (NEW.workspace_id <> OLD.workspace_id OR NEW.agent_id <> OLD.agent_id OR NEW.team_id IS NOT org_units.id)
      );
    END;
    CREATE TRIGGER agent_profiles_leader_delete BEFORE DELETE ON agent_profiles BEGIN
      SELECT RAISE(ABORT, 'team leader must remain a member') WHERE EXISTS (
        SELECT 1 FROM org_units WHERE workspace_id = OLD.workspace_id AND lead_agent_id = OLD.agent_id
      );
    END;
  `,
  `
    CREATE TABLE missions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
    CREATE TABLE proposals (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE shared_memory (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), team_id TEXT,
      data TEXT NOT NULL, FOREIGN KEY (team_id, workspace_id) REFERENCES org_units(id, workspace_id)
    );
    CREATE TABLE discussions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE scenarios (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
    CREATE TABLE evaluations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE agent_versions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      agent_id TEXT NOT NULL REFERENCES agents(id), data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE monitoring_settings (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, data TEXT NOT NULL
    );
    CREATE TABLE watches (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL
    );
    CREATE TABLE alerts (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE, data TEXT NOT NULL
    );
  `,
  `
    CREATE TABLE twin_items (
      kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    );
  `,
];

type Column = { name: string; type: string; notnull: number; pk: number };
const EXPECTED_COLUMNS: Record<string, Column[]> = {
  runs: [
    { name: "id", type: "TEXT", notnull: 0, pk: 1 },
    { name: "data", type: "TEXT", notnull: 1, pk: 0 },
  ],
  agents: [
    { name: "id", type: "TEXT", notnull: 0, pk: 1 },
    { name: "data", type: "TEXT", notnull: 1, pk: 0 },
  ],
  settings: [
    { name: "id", type: "TEXT", notnull: 0, pk: 1 },
    { name: "data", type: "TEXT", notnull: 1, pk: 0 },
  ],
  checkpoints: [
    { name: "run_id", type: "TEXT", notnull: 0, pk: 1 },
    { name: "data", type: "TEXT", notnull: 1, pk: 0 },
  ],
  memory_items: [
    { name: "scope", type: "TEXT", notnull: 1, pk: 1 },
    { name: "key", type: "TEXT", notnull: 1, pk: 2 },
    { name: "value", type: "TEXT", notnull: 1, pk: 0 },
  ],
  events: [
    { name: "seq", type: "INTEGER", notnull: 0, pk: 1 },
    { name: "id", type: "TEXT", notnull: 0, pk: 0 },
    { name: "run_id", type: "TEXT", notnull: 1, pk: 0 },
    { name: "data", type: "TEXT", notnull: 1, pk: 0 },
  ],
};

function validateBaseline(db: DatabaseSync): void {
  for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
    const object = db
      .prepare("SELECT type FROM sqlite_schema WHERE name = ?")
      .get(table);
    if (object?.type !== "table")
      throw new Error(`Schéma SQLite incompatible : ${table}`);
    // Table names are fixed constants, not supplied by an API caller.
    const columns = db.prepare(`PRAGMA table_info('${table}')`).all();
    if (
      columns.length !== expected.length ||
      expected.some((column, index) => {
        const actual = columns[index];
        return (
          actual.name !== column.name ||
          actual.type !== column.type ||
          actual.notnull !== column.notnull ||
          actual.pk !== column.pk
        );
      })
    )
      throw new Error(`Schéma SQLite incompatible : ${table}`);
  }
  const indexes = db.prepare("PRAGMA index_list('events')").all();
  const hasIndex = (name: string, unique: boolean, columns: string[]) => {
    const index = indexes.find((item) => item.name === name);
    if (!index || Boolean(index.unique) !== unique || index.partial !== 0)
      return false;
    // SQLite-generated index names are escaped before use in the PRAGMA.
    const fields = db
      .prepare(`PRAGMA index_info('${name.replaceAll("'", "''")}')`)
      .all();
    return (
      fields.length === columns.length &&
      fields.every((field, position) => field.name === columns[position])
    );
  };
  if (
    !indexes.some(
      (index) =>
        typeof index.name === "string" && hasIndex(index.name, true, ["id"]),
    ) ||
    !hasIndex("events_run", false, ["run_id"])
  )
    throw new Error("Schéma SQLite incompatible : index des événements");
}

/** Detect incompatible versioned databases without attempting an implicit repair. */
function validateOrganizationSchema(db: DatabaseSync): void {
  const tables: Record<string, string[]> = {
    workspaces: ["id", "name"],
    org_units: ["id", "workspace_id", "kind", "parent_id", "name", "lead_agent_id"],
    agent_profiles: ["agent_id", "workspace_id", "team_id", "role", "specialty", "personality"],
  };
  for (const [table, required] of Object.entries(tables)) {
    const object = db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(table);
    if (object?.type !== "table") throw new Error(`Schéma SQLite incompatible : table ${table} absente.${REPAIR_HINT}`);
    // The table names are constants above and never come from an API request.
    const columns = db.prepare(`PRAGMA table_info('${table}')`).all().map((column) => column.name);
    if (required.some((name) => !columns.includes(name))) {
      throw new Error(`Schéma SQLite incompatible : colonnes de ${table} manquantes.`);
    }
  }
  const triggers: Record<string, string> = {
    org_units_validate_insert: "org_units",
    org_units_validate_update: "org_units",
    org_units_leader_insert: "org_units",
    org_units_leader_update: "org_units",
    agent_profiles_validate_insert: "agent_profiles",
    agent_profiles_validate_update: "agent_profiles",
    agent_profiles_leader_delete: "agent_profiles",
  };
  const find = db.prepare("SELECT tbl_name FROM sqlite_schema WHERE type = 'trigger' AND name = ?");
  for (const [name, table] of Object.entries(triggers)) {
    if (find.get(name)?.tbl_name !== table) throw new Error(`Schéma SQLite incompatible : trigger ${name} absent.${REPAIR_HINT}`);
  }
}

type SchemaObject = { type: string; name: string; sql: string };

function schemaObjects(db: DatabaseSync): SchemaObject[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all() as SchemaObject[];
}

function referenceObjects(): SchemaObject[] {
  const reference = new DatabaseSync(":memory:");
  try {
    for (const migration of MIGRATIONS) reference.exec(migration);
    return schemaObjects(reference);
  } finally {
    reference.close();
  }
}

const EXPECTED_OBJECTS = referenceObjects();

/** Objets attendus par les migrations et absents, tables avant index et triggers. */
function missingObjects(db: DatabaseSync): SchemaObject[] {
  const present = new Map(schemaObjects(db).map((object) => [object.name, object.type]));
  const order = ["table", "index", "trigger"];
  return EXPECTED_OBJECTS.filter((object) => {
    const type = present.get(object.name);
    if (type !== undefined && type !== object.type) {
      throw new Error(`Schéma SQLite incompatible : ${object.name} est un objet de type ${type}.`);
    }
    return type === undefined;
  }).sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
}

/** Archive l'ancien modèle vide sans supprimer ni réinterpréter ses données. */
function migrateEmptyLegacyOrganization(db: DatabaseSync): void {
  const expected: Record<string, string[]> = {
    agent_profiles: ["workspace_id", "id", "name", "status"],
    organizations: ["workspace_id", "id", "name", "parent_id"],
    departments: ["workspace_id", "id", "organization_id", "name", "parent_id"],
    teams: ["workspace_id", "id", "organization_id", "department_id", "name", "leader_id"],
    team_memberships: ["workspace_id", "team_id", "agent_id"],
  };
  for (const [table, columns] of Object.entries(expected)) {
    const object = db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(table);
    const actual = db.prepare(`PRAGMA table_info('${table}')`).all().map((column) => column.name);
    if (object?.type !== "table" || JSON.stringify(actual) !== JSON.stringify(columns)) {
      throw new Error(`Migration historique impossible : structure inattendue pour ${table}.`);
    }
    if (Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n) !== 0) {
      throw new Error(`Migration historique impossible : la table ${table} contient des données à migrer manuellement.`);
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'legacy_agent_profiles'").get()) {
    throw new Error("Migration historique impossible : legacy_agent_profiles existe déjà.");
  }
  db.exec("ALTER TABLE agent_profiles RENAME TO legacy_agent_profiles");
}

/** Recrée les objets manquants ; la migration historique exige une option explicite. */
export function repairSchema(db: DatabaseSync, options: { migrateEmptyLegacy?: boolean } = {}): string[] {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (!Number.isInteger(version) || version < 1 || version > CURRENT_SCHEMA_VERSION) {
      throw new Error(`Version de schéma non réparable : ${version}`);
    }
    if (options.migrateEmptyLegacy) migrateEmptyLegacyOrganization(db);
    const missing = missingObjects(db);
    for (const object of missing) db.exec(object.sql);
    validateBaseline(db);
    validateOrganizationSchema(db);
    const reference = new DatabaseSync(":memory:");
    try {
      for (const migration of MIGRATIONS) reference.exec(migration);
      for (const { name } of EXPECTED_OBJECTS.filter((object) => object.type === "table")) {
        const pragma = `PRAGMA table_info('${name.replaceAll("'", "''")}')`;
        const actual = db.prepare(pragma).all();
        const expected = reference.prepare(pragma).all();
        if (actual.length !== expected.length || expected.some((column, index) => {
          const found = actual[index];
          return found.name !== column.name || found.type !== column.type ||
            found.pk !== column.pk || found.dflt_value !== column.dflt_value ||
            (found.notnull !== column.notnull && !(column.pk && found.notnull === 1));
        })) {
          throw new Error(`Schéma SQLite incompatible : colonnes de ${name} différentes. Réparation automatique impossible.`);
        }
      }
    } finally {
      reference.close();
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("Schéma SQLite incompatible : références de clés étrangères invalides. Réparation automatique impossible.");
    }
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return missing.map((object) => object.name);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Apply all pending migrations atomically. A failed migration leaves the old schema untouched. */
export function migrateSchema(db: DatabaseSync): void {
  // SQLite foreign keys are connection-local; setting this inside a transaction is a no-op.
  db.exec("PRAGMA foreign_keys = ON");
  if (Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys) !== 1) {
    throw new Error(
      "SQLite foreign keys must be enabled outside a transaction",
    );
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(
      db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (
      !Number.isInteger(version) ||
      version < 0 ||
      version > CURRENT_SCHEMA_VERSION
    ) {
      throw new Error(
        `Version de schéma SQLite non prise en charge : ${version}`,
      );
    }
    if (version === 0) {
      const objects = db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      if (
        objects.some(
          (object) =>
            typeof object.name !== "string" ||
            !Object.hasOwn(EXPECTED_COLUMNS, object.name),
        )
      ) {
        throw new Error("Base SQLite non versionnée non reconnue");
      }
    }
    for (let next = version + 1; next <= CURRENT_SCHEMA_VERSION; next += 1) {
      db.exec(MIGRATIONS[next - 1]);
      if (next === 1) validateBaseline(db);
      db.exec(`PRAGMA user_version = ${next}`);
    }
    validateOrganizationSchema(db);
    const missing = missingObjects(db).map((object) => object.name);
    if (missing.length) {
      throw new Error(`Schéma SQLite incompatible : ${missing.join(", ")} absent(s).${REPAIR_HINT}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
