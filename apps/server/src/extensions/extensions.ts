import type { IncomingMessage, ServerResponse } from "node:http";
import type { Agent, MonitoringRuntime } from "@agentflow/agents";
import type { SqliteRunStore } from "../persistence/run-store.js";
import { trashAgent } from "../trash/trash.js";
import { toolCatalog, type ToolOptions } from "./tools.js";

type RichAgent = Agent & { persona?: string };

/** Ajoute le profil (rôle, spécialité, personnalité) aux instructions envoyées au modèle. */
export function withPersona(agent: Agent): Agent {
  const { persona, instructions } = agent as RichAgent;
  if (!persona) return agent;
  const decorated = Object.assign(Object.create(Object.getPrototypeOf(agent)) as Agent, agent);
  decorated.instructions = typeof instructions === "string"
    ? `${instructions}\n\n${persona}`
    : (context) => `${instructions(context)}\n\n${persona}`;
  return decorated;
}

export function syncPersonas(store: SqliteRunStore, runtime: MonitoringRuntime): void {
  const db = store.connection;
  const rows = db.prepare("SELECT agent_id, role, specialty, personality FROM agent_profiles").all();
  const profiles = new Map(rows.map((row) => [String(row.agent_id), row]));
  const setting = db.prepare("SELECT data FROM settings WHERE id = ?");
  const read = (id: string) => {
    const row = setting.get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  };
  for (const { id, agent } of runtime.listAgents()) {
    const profile = profiles.get(id);
    const lines = profile
      ? [["Rôle", profile.role], ["Spécialité", profile.specialty], ["Personnalité", profile.personality]]
        .filter(([, value]) => value).map(([label, value]) => `${label} : ${value}`)
      : [];
    for (const skillId of (read(`agent-skills:${id}`) ?? []) as string[]) {
      const skill = read(`template:${skillId}`) as { kind: string; name: string; instructions: string } | undefined;
      if (skill?.kind === "skill") lines.push(`Compétence « ${skill.name} » : ${skill.instructions}`);
    }
    (agent as RichAgent).persona = lines.length ? lines.join("\n") : undefined;
  }
}

export function restoreTools(store: SqliteRunStore, runtime: MonitoringRuntime, options: ToolOptions): void {
  const catalog = toolCatalog(options);
  for (const saved of store.listAgents()) {
    const entry = runtime.getAgent(saved.id);
    if (entry && saved.tools) entry.agent.functions = catalog.filter((tool) => saved.tools!.includes(tool.name));
  }
}

export interface ExtensionContext {
  store: SqliteRunStore;
  runtime: MonitoringRuntime;
  tools: ToolOptions;
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Retourne false si la route n'est pas gérée ici. */
export async function handleExtensions(
  request: IncomingMessage, response: ServerResponse, url: URL, context: ExtensionContext,
): Promise<boolean> {
  const { store, runtime, send } = context;
  const db = store.connection;
  const method = request.method ?? "GET";
  const agentTools = url.pathname.match(/^\/api\/agents\/([\w-]+)\/tools$/);
  const agentPath = url.pathname.match(/^\/api\/agents\/([\w-]+)$/);

  const readBody = async () => {
    if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
      send(response, 415, { error: "Le type de contenu doit être application/json." });
      return null;
    }
    return context.readJson(request, response);
  };

  if (method === "GET" && url.pathname === "/api/tools") {
    send(response, 200, toolCatalog(context.tools).map(({ name, descriptor }) => ({ name, description: descriptor.description })));
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/list") {
    send(response, 200, db.prepare("SELECT scope, key FROM memory_items ORDER BY scope, key LIMIT 500").all());
    return true;
  }

  if (url.pathname === "/api/twin/agent" && (method === "GET" || method === "PUT")) {
    if (method === "GET") {
      const row = db.prepare("SELECT data FROM settings WHERE id = 'twin'").get();
      send(response, 200, { agentId: row ? JSON.parse(String(row.data)).agentId : null });
      return true;
    }
    const body = await readBody();
    if (!body) return true;
    if (typeof body.agentId !== "string" || !runtime.getAgent(body.agentId)) {
      send(response, 404, { error: "Agent introuvable." });
      return true;
    }
    db.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES ('twin', ?)")
      .run(JSON.stringify({ agentId: body.agentId }));
    send(response, 200, { agentId: body.agentId });
    return true;
  }

  const id = agentTools?.[1] ?? agentPath?.[1];
  if (!id || !((agentTools && (method === "GET" || method === "PUT")) || (agentPath && method === "DELETE"))) return false;
  const entry = runtime.getAgent(id);
  const saved = store.listAgents().find((agent) => agent.id === id);
  if (!entry || !saved) {
    send(response, 404, { error: "Agent introuvable." });
    return true;
  }
  if (method === "GET") {
    const available = new Set(toolCatalog(context.tools).map((tool) => tool.name));
    send(response, 200, { tools: (saved.tools ?? []).filter((name) => available.has(name)) });
    return true;
  }
  if (entry.status === "running" || entry.status === "paused") {
    send(response, 409, { error: "Cet agent est en cours d'exécution." });
    return true;
  }

  if (method === "PUT") {
    const body = await readBody();
    if (!body) return true;
    const catalog = toolCatalog(context.tools);
    const names = body.tools;
    if (!Array.isArray(names) || new Set(names).size !== names.length ||
        !names.every((name) => catalog.some((tool) => tool.name === name))) {
      send(response, 400, { error: "Liste d'outils invalide." });
      return true;
    }
    const current = new Map(store.getToolPolicies(id).map((policy) => [policy.toolName, policy.decision]));
    store.updateAgent({ ...saved, tools: names as string[] });
    store.replaceToolPolicies(id, (names as string[]).map((toolName) => ({
      toolName,
      decision: current.get(toolName) ?? (toolName === "current_time" ? "allow" : "approval_required"),
    })));
    entry.agent.functions = catalog.filter((tool) => names.includes(tool.name));
    send(response, 200, { tools: names });
    return true;
  }

  // suppression : les exécutions et missions passées restent consultables
  const used = db.prepare("SELECT data FROM watches").all().some((row) => JSON.parse(String(row.data)).agentId === id) ||
    db.prepare("SELECT data FROM missions").all().map((row) => JSON.parse(String(row.data))).some((mission) =>
      ["queued", "running", "paused"].includes(mission.status) &&
      (mission.coordinatorId === id || mission.tasks.some((task: { agentId: string }) => task.agentId === id)));
  if (used) {
    send(response, 409, { error: "Cet agent est utilisé par une mission en cours ou une surveillance." });
    return true;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    trashAgent(store, id, saved.name);
    db.prepare("UPDATE org_units SET lead_agent_id = NULL WHERE lead_agent_id = ?").run(id);
    db.prepare("DELETE FROM agent_profiles WHERE agent_id = ?").run(id);
    db.prepare("DELETE FROM agent_versions WHERE agent_id = ?").run(id);
    db.prepare("DELETE FROM tool_policies WHERE agent_id = ?").run(id);
    db.prepare("DELETE FROM settings WHERE id = ?").run(`agent-skills:${id}`);
    db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  runtime.unregisterAgent(id);
  response.writeHead(204).end();
  return true;
}
