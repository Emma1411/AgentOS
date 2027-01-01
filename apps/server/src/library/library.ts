import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MissionError, type MissionService } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";
import { trashSkill } from "../trash/trash.js";

export type Template =
  | { id: string; kind: "agent"; name: string; instructions: string }
  | { id: string; kind: "skill"; name: string; instructions: string }
  | { id: string; kind: "mission"; name: string; objective: string; budget?: object };

const MAX_SKILLS = 15;
const MAX_SKILL_CHARS = 20_000;
/** Les compétences sont envoyées à chaque appel : ce total borne le coût en tokens. */
const MAX_AGENT_SKILL_CHARS = 60_000;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new MissionError(400, `Champ invalide : ${field}.`);
  }
  return value.trim();
}

export class LibraryService {
  constructor(private readonly store: SqliteRunStore, private readonly missions: MissionService) {}

  list(kind?: string): Template[] {
    return this.store.connection.prepare("SELECT data FROM settings WHERE id LIKE 'template:%' ORDER BY rowid").all()
      .map((row) => JSON.parse(String(row.data)) as Template)
      .filter((t) => !kind || t.kind === kind);
  }

  add(input: Record<string, unknown>): Template {
    const id = randomUUID();
    const name = text(input.name, "name", 80);
    let template: Template;
    if (input.kind === "agent" || input.kind === "skill") {
      const max = input.kind === "skill" ? MAX_SKILL_CHARS : 8_000;
      template = { id, kind: input.kind, name, instructions: text(input.instructions, "instructions", max) };
    } else if (input.kind === "mission") {
      if (input.budget !== undefined && (!input.budget || typeof input.budget !== "object" || Array.isArray(input.budget))) {
        throw new MissionError(400, "Budget invalide.");
      }
      template = { id, kind: "mission", name, objective: text(input.objective, "objective", 4_000), budget: input.budget as object | undefined };
    } else throw new MissionError(400, "kind vaut agent, skill ou mission.");
    this.store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)").run(`template:${id}`, JSON.stringify(template));
    return template;
  }

  /** Modifie un skill sans dépasser les limites des agents auxquels il est affecté. */
  updateSkill(id: string, input: Record<string, unknown>): Template {
    const current = this.list("skill").find((item) => item.id === id);
    if (!current || current.kind !== "skill") throw new MissionError(404, "Skill introuvable.");
    const next = {
      ...current,
      name: input.name === undefined ? current.name : text(input.name, "name", 80),
      instructions: input.instructions === undefined ? current.instructions : text(input.instructions, "instructions", MAX_SKILL_CHARS),
    };
    const lengths = new Map(this.list("skill").map((skill) => [skill.id, "instructions" in skill ? skill.instructions.length : 0]));
    lengths.set(id, next.instructions.length);
    for (const row of this.store.connection.prepare("SELECT data FROM settings WHERE id LIKE 'agent-skills:%'").all()) {
      const skills = JSON.parse(String(row.data)) as string[];
      if (skills.includes(id) && skills.reduce((total, skill) => total + (lengths.get(skill) ?? 0), 0) > MAX_AGENT_SKILL_CHARS)
        throw new MissionError(400, `skills : au plus ${MAX_AGENT_SKILL_CHARS} caractères au total par agent.`);
    }
    this.store.connection.prepare("UPDATE settings SET data = ? WHERE id = ?").run(JSON.stringify(next), `template:${id}`);
    return next;
  }

  delete(id: string): void {
    const db = this.store.connection;
    db.exec("BEGIN IMMEDIATE");
    try {
      trashSkill(this.store, id);
      const result = db.prepare("DELETE FROM settings WHERE id = ?").run(`template:${id}`);
      if (!result.changes) throw new MissionError(404, "Modèle introuvable.");
      const update = db.prepare("UPDATE settings SET data = ? WHERE id = ?");
      for (const row of db.prepare("SELECT id, data FROM settings WHERE id LIKE 'agent-skills:%'").all()) {
        const skills = JSON.parse(String(row.data)) as string[];
        if (skills.includes(id)) update.run(JSON.stringify(skills.filter((skill) => skill !== id)), String(row.id));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Crée une mission en brouillon à partir d'un modèle : {{nom}} est remplacé par inputs.nom. */
  missionFrom(id: string, input: Record<string, unknown>) {
    const template = this.list("mission").find((t) => t.id === id);
    if (template?.kind !== "mission") throw new MissionError(404, "Modèle introuvable.");
    if (input.inputs !== undefined && (!input.inputs || typeof input.inputs !== "object" || Array.isArray(input.inputs))) {
      throw new MissionError(400, "Champ invalide : inputs.");
    }
    const values = (input.inputs ?? {}) as Record<string, unknown>;
    const objective = template.objective.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (_, name: string) =>
      text(Object.hasOwn(values, name) ? values[name] : undefined, `inputs.${name}`, 1_000));
    return this.missions.create(String(input.workspaceId), {
      objective, coordinatorId: input.coordinatorId, ...(template.budget ? { budget: template.budget } : {}),
    });
  }

  skillsOf(agentId: string): string[] {
    const row = this.store.connection.prepare("SELECT data FROM settings WHERE id = ?").get(`agent-skills:${agentId}`);
    return row ? (JSON.parse(String(row.data)) as string[]) : [];
  }

  setSkills(agentId: string, ids: unknown): string[] {
    if (!this.store.connection.prepare("SELECT 1 FROM agents WHERE id = ?").get(agentId)) throw new MissionError(404, "Agent introuvable.");
    const skills = new Map(this.list("skill").map((s) => [s.id, "instructions" in s ? s.instructions.length : 0]));
    if (!Array.isArray(ids) || ids.length > MAX_SKILLS || new Set(ids).size !== ids.length || !ids.every((id) => skills.has(id))) {
      throw new MissionError(400, `skills : au plus ${MAX_SKILLS} compétences existantes.`);
    }
    if ((ids as string[]).reduce((total, id) => total + skills.get(id)!, 0) > MAX_AGENT_SKILL_CHARS) {
      throw new MissionError(400, `skills : au plus ${MAX_AGENT_SKILL_CHARS} caractères au total par agent.`);
    }
    this.store.connection.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)")
      .run(`agent-skills:${agentId}`, JSON.stringify(ids));
    return ids as string[];
  }
}

export interface LibraryHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
  changed(): void;
}

export async function handleLibrary(
  request: IncomingMessage, response: ServerResponse, url: URL, service: LibraryService, http: LibraryHttp,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/(?:templates(?:\/([\w-]+)(\/mission)?)?|agents\/([\w-]+)\/skills)$/);
  if (!match) return false;
  const [, templateId, mission, agentId] = match;
  const method = request.method ?? "GET";
  try {
    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "PUT") {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const parsed = await http.readJson(request, response);
      if (!parsed) return true;
      body = parsed;
    }
    if (agentId && method === "GET") http.send(response, 200, { skills: service.skillsOf(agentId) });
    else if (agentId && method === "PUT") {
      const skills = service.setSkills(agentId, body.skills);
      http.changed();
      http.send(response, 200, { skills });
    } else if (agentId) http.send(response, 404, { error: "Route introuvable." });
    else if (method === "GET" && !templateId) http.send(response, 200, service.list(url.searchParams.get("kind") ?? undefined));
    else if (method === "POST" && !templateId) http.send(response, 201, service.add(body));
    else if (method === "POST" && templateId && mission) http.send(response, 201, service.missionFrom(templateId, body));
    else if (method === "PUT" && templateId && !mission) {
      const updated = service.updateSkill(templateId, body);
      http.changed();
      http.send(response, 200, updated);
    }
    else if (method === "DELETE" && templateId && !mission) {
      service.delete(templateId);
      http.changed();
      response.writeHead(204).end();
    } else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else { console.error("Erreur de la bibliothèque."); http.send(response, 500, { error: "Erreur interne." }); }
  }
  return true;
}