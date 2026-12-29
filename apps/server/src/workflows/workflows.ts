import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MissionError, type Mission, type MissionService, type Task } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

const MAX_STEPS = 16;
const KEY = /^[\w-]{1,40}$/;
const PLACEHOLDER = /\{\{\s*([\w-]+)\s*\}\}/g;

export interface Step {
  key: string;
  agentId: string;
  description: string;
  dependsOn: string[];
  condition?: { step: string; contains?: string; notContains?: string };
  requiresApproval?: boolean;
}

export interface Workflow {
  id: string;
  workspaceId: string;
  name: string;
  inputs: string[];
  steps: Step[];
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new MissionError(400, `Champ invalide : ${field}.`);
  }
  return value.trim();
}

/** Chaque dépendance précède son étape : le graphe ne peut pas avoir de cycle. */
export function parseWorkflow(input: Record<string, unknown>): Pick<Workflow, "name" | "inputs" | "steps"> {
  const name = text(input.name, "name", 80);
  const inputs = input.inputs ?? [];
  if (!Array.isArray(inputs) || inputs.length > 20 || !inputs.every((i) => typeof i === "string" && KEY.test(i)) ||
      new Set(inputs).size !== inputs.length) throw new MissionError(400, "Champ invalide : inputs.");
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_STEPS) {
    throw new MissionError(400, `Entre 1 et ${MAX_STEPS} étapes.`);
  }
  const seen = new Set<string>();
  const steps = input.steps.map((value: unknown): Step => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new MissionError(400, "Étape invalide.");
    const raw = value as Record<string, unknown>;
    const key = text(raw.key, "steps.key", 40);
    if (!KEY.test(key) || seen.has(key)) throw new MissionError(400, `Clé d'étape invalide ou répétée : ${key}.`);
    const dependsOn = raw.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || !dependsOn.every((d) => typeof d === "string" && seen.has(d)) ||
        new Set(dependsOn).size !== dependsOn.length) {
      throw new MissionError(400, `${key} : dependsOn cite seulement des étapes précédentes distinctes.`);
    }
    const description = text(raw.description, "steps.description", 1_500);
    const unknown = [...description.matchAll(PLACEHOLDER)].find((match) => !inputs.includes(match[1]));
    if (unknown) throw new MissionError(400, `${key} : entrée non déclarée {{${unknown[1]}}}.`);
    let condition: Step["condition"];
    if (raw.condition !== undefined) {
      const c = raw.condition as Record<string, unknown> | null;
      const rules = [c?.contains, c?.notContains].filter((v) => v !== undefined);
      if (!c || typeof c !== "object" || Array.isArray(c) || !dependsOn.includes(c.step) || rules.length !== 1 ||
          typeof rules[0] !== "string" || !rules[0] || rules[0].length > 200) {
        throw new MissionError(400, `${key} : la condition cite une dépendance et contains ou notContains.`);
      }
      condition = c.contains !== undefined
        ? { step: String(c.step), contains: String(c.contains) }
        : { step: String(c.step), notContains: String(c.notContains) };
    }
    if (raw.requiresApproval !== undefined && typeof raw.requiresApproval !== "boolean") {
      throw new MissionError(400, `${key} : requiresApproval doit être un booléen.`);
    }
    seen.add(key);
    return {
      key, agentId: text(raw.agentId, "steps.agentId", 80), description, dependsOn: dependsOn as string[],
      ...(condition ? { condition } : {}), ...(raw.requiresApproval === true ? { requiresApproval: true } : {}),
    };
  });
  return { name, inputs: inputs as string[], steps };
}

export class WorkflowService {
  constructor(private readonly store: SqliteRunStore, private readonly missions: MissionService) {}

  list(workspaceId: string): Workflow[] {
    if (!this.store.connection.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(workspaceId)) {
      throw new MissionError(404, "Workspace introuvable.");
    }
    return this.store.connection.prepare("SELECT data FROM settings WHERE id LIKE 'workflow:%' ORDER BY rowid").all()
      .map((row) => JSON.parse(String(row.data)) as Workflow)
      .filter((workflow) => workflow.workspaceId === workspaceId);
  }

  get(workspaceId: string, id: string): Workflow {
    const workflow = this.list(workspaceId).find((w) => w.id === id);
    if (!workflow) throw new MissionError(404, "Workflow introuvable dans ce workspace.");
    return workflow;
  }

  save(workspaceId: string, input: Record<string, unknown>, id?: string): Workflow {
    if (id) this.get(workspaceId, id);
    else if (!this.store.connection.prepare("SELECT 1 FROM workspaces WHERE id = ?").get(workspaceId)) {
      throw new MissionError(404, "Workspace introuvable.");
    }
    const definition = parseWorkflow(input);
    this.checkAgents(workspaceId, definition.steps);
    const workflow: Workflow = { id: id ?? randomUUID(), workspaceId, ...definition };
    this.store.connection.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)")
      .run(`workflow:${workflow.id}`, JSON.stringify(workflow));
    return workflow;
  }

  duplicate(workspaceId: string, id: string): Workflow {
    const source = this.get(workspaceId, id);
    return this.save(workspaceId, { ...source, name: `${source.name.slice(0, 70)} (copie)` });
  }

  delete(workspaceId: string, id: string): void {
    this.get(workspaceId, id);
    this.store.connection.prepare("DELETE FROM settings WHERE id = ?").run(`workflow:${id}`);
  }

  /** Le plan fourni est figé ; la replification ne peut contourner une validation. */
  run(workspaceId: string, id: string, input: Record<string, unknown>, deferPump = false): Mission {
    const workflow = this.get(workspaceId, id);
    this.checkAgents(workspaceId, workflow.steps);
    const rawValues = input.inputs ?? {};
    if (typeof rawValues !== "object" || Array.isArray(rawValues) || rawValues === null) throw new MissionError(400, "Champ invalide : inputs.");
    const values = rawValues as Record<string, unknown>;
    for (const name of workflow.inputs) text(Object.hasOwn(values, name) ? values[name] : undefined, `inputs.${name}`, 1_000);
    const tasks: Task[] = workflow.steps.map(({ description, ...step }) => {
      const filled = description.replace(PLACEHOLDER, (_, name: string) => String(values[name]));
      if (filled.length > 2_000) throw new MissionError(400, `${step.key} : description trop longue avec ces entrées.`);
      return { ...step, description: filled, status: "pending", attempts: 0, runIds: [] };
    });
    const summary = workflow.inputs.map((name) => `${name} = ${String(values[name])}`).join(", ");
    const budget = input.budget ?? {};
    if (!budget || typeof budget !== "object" || Array.isArray(budget)) throw new MissionError(400, "Budget invalide.");
    const mission = this.missions.create(workspaceId, {
      objective: `${workflow.name}${summary ? ` (${summary})` : ""}`.slice(0, 4_000),
      coordinatorId: input.coordinatorId,
      budget: { ...budget, maxReplans: 0 },
    }, tasks);
    return this.missions.start(workspaceId, mission.id, deferPump);
  }

  private checkAgents(workspaceId: string, steps: Step[]): void {
    const members = new Set(this.missions.members(workspaceId).map((m) => String(m.agentId)));
    const missing = steps.find((step) => !members.has(step.agentId));
    if (missing) throw new MissionError(400, `${missing.key} : agent absent de ce workspace.`);
  }
}

export interface WorkflowHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

export async function handleWorkflows(
  request: IncomingMessage, response: ServerResponse, path: string, service: WorkflowService, http: WorkflowHttp,
): Promise<boolean> {
  const match = path.match(/^\/api\/workspaces\/([\w-]+)\/workflows(?:\/([\w-]+)(?:\/(run|duplicate))?)?$/);
  if (!match) return false;
  const [, workspaceId, id, action] = match;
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
    if (method === "GET" && !action) http.send(response, 200, id ? service.get(workspaceId, id) : service.list(workspaceId));
    else if (method === "POST" && !id) http.send(response, 201, service.save(workspaceId, body));
    else if (method === "PUT" && id && !action) http.send(response, 200, service.save(workspaceId, body, id));
    else if (method === "POST" && action === "run") http.send(response, 202, service.run(workspaceId, id, body));
    else if (method === "POST" && action === "duplicate") http.send(response, 201, service.duplicate(workspaceId, id));
    else if (method === "DELETE" && id && !action) { service.delete(workspaceId, id); response.writeHead(204).end(); }
    else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else {
      console.error("Erreur du service des workflows.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}