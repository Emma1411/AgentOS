import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { SqliteRunStore, StoredAgent } from "../persistence/run-store.js";

type Unit = { id: string; kind: string; name: string; parent_id: string | null; lead_agent_id: string | null };
type Profile = { agent_id: string; team_id: string | null; role: string; specialty: string; personality: string };

function duplicate(store: SqliteRunStore, id: string, name: string, register: (agents: StoredAgent[]) => void): string {
  const db = store.connection;
  const workspaceId = randomUUID();
  const copies: StoredAgent[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO workspaces (id, name) VALUES (?, ?)").run(workspaceId, `${name.slice(0, 72)} (copie)`);
    const units = db.prepare("SELECT id, kind, name, parent_id, lead_agent_id FROM org_units WHERE workspace_id = ?").all(id) as Unit[];
    const ids = new Map(units.map((unit) => [unit.id, randomUUID()]));
    for (const kind of ["organization", "department", "team"]) {
      for (const unit of units.filter((item) => item.kind === kind)) {
        const parent = unit.parent_id ? ids.get(unit.parent_id) : null;
        if (unit.parent_id && !parent) throw new Error("Unité parente introuvable.");
        db.prepare("INSERT INTO org_units (id, workspace_id, kind, parent_id, name) VALUES (?, ?, ?, ?, ?)")
          .run(ids.get(unit.id)!, workspaceId, kind, parent ?? null, unit.name);
      }
    }
    const saved = new Map(store.listAgents().map((agent) => [agent.id, agent]));
    const profiles = db.prepare("SELECT agent_id, team_id, role, specialty, personality FROM agent_profiles WHERE workspace_id = ?").all(id) as Profile[];
    const agentIds = new Map<string, string>();
    for (const profile of profiles) {
      const original = saved.get(profile.agent_id);
      if (!original) throw new Error("Agent introuvable.");
      const copy = { ...original, id: randomUUID() };
      const team = profile.team_id ? ids.get(profile.team_id) : null;
      if (profile.team_id && !team) throw new Error("Équipe introuvable.");
      store.saveAgent(copy);
      copies.push(copy);
      agentIds.set(original.id, copy.id);
      db.prepare("INSERT INTO agent_profiles (agent_id, workspace_id, team_id, role, specialty, personality) VALUES (?, ?, ?, ?, ?, ?)")
        .run(copy.id, workspaceId, team ?? null, profile.role, profile.specialty, profile.personality);
      db.prepare("INSERT INTO tool_policies (agent_id, tool_name, decision, updated_at) SELECT ?, tool_name, decision, updated_at FROM tool_policies WHERE agent_id = ?").run(copy.id, original.id);
      db.prepare("INSERT INTO settings (id, data) SELECT ?, data FROM settings WHERE id = ?").run(`agent-skills:${copy.id}`, `agent-skills:${original.id}`);
    }
    for (const unit of units.filter((item) => item.lead_agent_id)) {
      const lead = agentIds.get(unit.lead_agent_id!);
      if (!lead) throw new Error("Responsable introuvable.");
      db.prepare("UPDATE org_units SET lead_agent_id = ? WHERE id = ?").run(lead, ids.get(unit.id)!);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  register(copies);
  return workspaceId;
}

export async function handleWorkspaceActions(
  method: string, path: string, response: ServerResponse, store: SqliteRunStore,
  register: (agents: StoredAgent[]) => void,
  send: (response: ServerResponse, status: number, body: unknown) => void,
): Promise<boolean> {
  const match = path.match(/^\/api\/workspaces\/([\w-]+)\/(duplicate|archive|unarchive)$/);
  if (!match || method !== "POST") return false;
  const [, id, action] = match;
  try {
    const db = store.connection;
    const workspace = db.prepare("SELECT name FROM workspaces WHERE id = ?").get(id);
    if (!workspace) send(response, 404, { error: "Workspace introuvable." });
    else if (action === "duplicate") send(response, 201, { id: duplicate(store, id, String(workspace.name), register) });
    else {
      if (action === "archive") db.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, 'true')").run(`archived:${id}`);
      else db.prepare("DELETE FROM settings WHERE id = ?").run(`archived:${id}`);
      send(response, 200, { id });
    }
  } catch {
    console.error("Erreur des actions de workspace.");
    send(response, 500, { error: "Erreur interne." });
  }
  return true;
}