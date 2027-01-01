import type { ServerResponse } from "node:http";
import { MissionError } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

const KEEP_MS = 30 * 86_400_000;
type Row = Record<string, string | number | null>;
export interface Trashed {
  id: string;
  kind: "agent" | "skill";
  name: string;
  deletedAt: string;
  rows: Array<{ table: string; row: Row }>;
  links: string[];
}

const AGENT_TABLES: Array<[table: string, column: string]> = [
  ["agents", "id"], ["agent_profiles", "agent_id"], ["agent_versions", "agent_id"], ["tool_policies", "agent_id"],
];

function rows(store: SqliteRunStore, table: string, column: string, value: string) {
  return (store.connection.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(value) as Row[])
    .map((row) => ({ table, row: { ...row } }));
}

function keep(store: SqliteRunStore, item: Trashed): void {
  store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)")
    .run(`trash:${item.id}`, JSON.stringify(item));
}

/** À appeler dans la transaction de suppression, avant d'effacer les lignes. */
export function trashAgent(store: SqliteRunStore, id: string, name: string): void {
  const led = store.connection.prepare("SELECT id FROM org_units WHERE lead_agent_id = ?").all(id) as Row[];
  keep(store, {
    id, kind: "agent", name, deletedAt: new Date().toISOString(),
    rows: [...AGENT_TABLES.flatMap(([table, column]) => rows(store, table, column, id)),
      ...rows(store, "settings", "id", `agent-skills:${id}`)],
    links: led.map((unit) => String(unit.id)),
  });
}

export function trashSkill(store: SqliteRunStore, id: string): void {
  const [template] = rows(store, "settings", "id", `template:${id}`);
  if (!template) return;
  const data = JSON.parse(String(template.row.data)) as { kind: string; name: string };
  if (data.kind !== "skill") return;
  const owners = (store.connection.prepare("SELECT id, data FROM settings WHERE id LIKE 'agent-skills:%'").all() as Row[])
    .filter((row) => (JSON.parse(String(row.data)) as string[]).includes(id));
  keep(store, { id, kind: "skill", name: data.name, deletedAt: new Date().toISOString(), rows: [template], links: owners.map((row) => String(row.id)) });
}

export function listTrash(store: SqliteRunStore): Trashed[] {
  const db = store.connection;
  const items = (db.prepare("SELECT data FROM settings WHERE id LIKE 'trash:%'").all() as Row[])
    .map((row) => JSON.parse(String(row.data)) as Trashed);
  const limit = Date.now() - KEEP_MS;
  for (const old of items.filter((item) => Date.parse(item.deletedAt) < limit)) {
    db.prepare("DELETE FROM settings WHERE id = ?").run(`trash:${old.id}`);
  }
  return items.filter((item) => Date.parse(item.deletedAt) >= limit)
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

export function restore(store: SqliteRunStore, id: string, setSkills?: (agentId: string, ids: string[]) => void): Trashed | undefined {
  const item = listTrash(store).find((entry) => entry.id === id);
  if (!item) return undefined;
  const db = store.connection;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { table, row: saved } of item.rows) {
      const row = { ...saved };
      // Un profil ou une version dont le workspace n'existe plus ne peut être restauré.
      if ((table === "agent_profiles" || table === "agent_versions") &&
          !db.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(row.workspace_id)) continue;
      if (table === "agent_profiles" && row.team_id &&
          !db.prepare("SELECT 1 FROM org_units WHERE id = ? AND workspace_id = ? AND kind = 'team'").get(row.team_id, row.workspace_id)) row.team_id = null;
      const columns = Object.keys(row);
      const insert = db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
      insert.run(...columns.map((column) => row[column]!));
    }
    if (item.kind === "agent") {
      for (const unit of item.links) {
        db.prepare(`UPDATE org_units SET lead_agent_id = ? WHERE id = ? AND lead_agent_id IS NULL
          AND EXISTS (SELECT 1 FROM agent_profiles WHERE agent_id = ? AND team_id = org_units.id AND workspace_id = org_units.workspace_id)`)
          .run(id, unit, id);
      }
    } else {
      for (const key of item.links) {
        const row = db.prepare("SELECT data FROM settings WHERE id = ?").get(key) as Row | undefined;
        if (!row) continue;
        const skills = [...new Set([...(JSON.parse(String(row.data)) as string[]), id])];
        if (setSkills) setSkills(key.slice("agent-skills:".length), skills);
        else db.prepare("UPDATE settings SET data = ? WHERE id = ?").run(JSON.stringify(skills), key);
      }
    }
    db.prepare("DELETE FROM settings WHERE id = ?").run(`trash:${id}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return item;
}

export async function handleTrash(
  method: string, path: string, response: ServerResponse, store: SqliteRunStore,
  restored: (item: Trashed) => void,
  send: (response: ServerResponse, status: number, body: unknown) => void,
  setSkills?: (agentId: string, ids: string[]) => void,
): Promise<boolean> {
  const match = path.match(/^\/api\/trash(?:\/([\w-]+)(\/restore)?)?$/);
  if (!match) return false;
  const [, id, action] = match;
  try {
    if (method === "GET" && !id) {
      send(response, 200, listTrash(store).map(({ id, kind, name, deletedAt }) => ({ id, kind, name, deletedAt })));
    } else if (method === "POST" && id && action) {
      const item = restore(store, id, setSkills);
      if (!item) send(response, 404, { error: "Élément introuvable dans la corbeille." });
      else {
        restored(item);
        send(response, 200, { id: item.id, kind: item.kind, name: item.name });
      }
    } else if (method === "DELETE" && id && !action) {
      store.connection.prepare("DELETE FROM settings WHERE id = ?").run(`trash:${id}`);
      response.writeHead(204).end();
    } else send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) send(response, 409, { error: error.message });
    else {
      console.error("Erreur de la corbeille.");
      send(response, 409, { error: "Restauration impossible : conflit ou données indisponibles." });
    }
  }
  return true;
}