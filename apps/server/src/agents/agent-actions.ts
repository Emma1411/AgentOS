import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { MonitoringRuntime } from "@agentflow/agents";
import type { SqliteRunStore, StoredAgent } from "../persistence/run-store.js";

export async function handleAgentActions(
  method: string, path: string, response: ServerResponse, store: SqliteRunStore, runtime: MonitoringRuntime,
  register: (agent: StoredAgent) => void, changed: () => void,
  http: { readJson(): Promise<Record<string, unknown> | null>; send(response: ServerResponse, status: number, body: unknown): void },
): Promise<boolean> {
  const match = path.match(/^\/api\/agents\/([\w-]+)\/(duplicate|move)$/);
  if (!match || method !== "POST") return false;
  const [, id, action] = match;
  const body = await http.readJson();
  if (!body) return true;
  try {
    const saved = store.listAgents().find((agent) => agent.id === id);
    if (!saved) {
      http.send(response, 404, { error: "Agent introuvable." });
      return true;
    }
    const db = store.connection;
    if (action === "duplicate") {
      const copy: StoredAgent = { ...saved, id: randomUUID(), name: `${saved.name.slice(0, 72)} (copie)` };
      db.exec("BEGIN IMMEDIATE");
      try {
        store.saveAgent(copy);
        db.prepare("INSERT INTO agent_profiles (agent_id, workspace_id, team_id, role, specialty, personality) SELECT ?, workspace_id, team_id, role, specialty, personality FROM agent_profiles WHERE agent_id = ?").run(copy.id, saved.id);
        db.prepare("INSERT INTO tool_policies (agent_id, tool_name, decision, updated_at) SELECT ?, tool_name, decision, updated_at FROM tool_policies WHERE agent_id = ?").run(copy.id, saved.id);
        db.prepare("INSERT INTO settings (id, data) SELECT ?, data FROM settings WHERE id = ?").run(`agent-skills:${copy.id}`, `agent-skills:${saved.id}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      register(copy);
      http.send(response, 201, { id: copy.id });
      return true;
    }
    if (typeof body.workspaceId !== "string" || !body.workspaceId.trim()) {
      http.send(response, 400, { error: "Workspace invalide." });
      return true;
    }
    const target = body.workspaceId;
    const status = runtime.getAgent(saved.id)?.status;
    if (!db.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(target)) {
      http.send(response, 404, { error: "Workspace introuvable." });
    } else if (status === "running" || status === "paused" || db.prepare("SELECT 1 FROM approval_requests WHERE agent_id = ? AND status = 'pending'").get(saved.id)) {
      http.send(response, 409, { error: "Cet agent travaille : attends la fin avant de le déplacer." });
    } else if (db.prepare("SELECT 1 FROM agent_profiles WHERE agent_id = ? AND workspace_id = ?").get(saved.id, target)) {
      http.send(response, 200, { id: saved.id, workspaceId: target });
    } else {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE org_units SET lead_agent_id = NULL WHERE lead_agent_id = ?").run(saved.id);
        db.prepare("INSERT INTO agent_profiles (agent_id, workspace_id, team_id, role, specialty, personality) VALUES (?, ?, NULL, 'Membre', '', '') ON CONFLICT(agent_id) DO UPDATE SET workspace_id = excluded.workspace_id, team_id = NULL")
          .run(saved.id, target);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      changed();
      http.send(response, 200, { id: saved.id, workspaceId: target });
    }
  } catch {
    console.error("Erreur des actions d'agent.");
    http.send(response, 500, { error: "Erreur interne." });
  }
  return true;
}