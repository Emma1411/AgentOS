import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";

export type UnitKind = "organization" | "department" | "team";
const PARENT_KIND: Record<UnitKind, UnitKind | null> = {
  organization: null,
  department: "organization",
  team: "department",
};

export class OrganizationError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

function text(value: unknown, field: string, max = 80): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new OrganizationError(400, `Champ invalide : ${field}.`);
  }
  return value.trim();
}

export class OrganizationService {
  constructor(private readonly db: DatabaseSync) {}

  listWorkspaces() {
    return this.db
      .prepare("SELECT id, name FROM workspaces WHERE 'archived:' || id NOT IN (SELECT id FROM settings) ORDER BY name, id")
      .all();
  }

  listArchivedWorkspaces() {
    return this.db
      .prepare("SELECT id, name FROM workspaces WHERE 'archived:' || id IN (SELECT id FROM settings) ORDER BY name, id")
      .all();
  }

  getWorkspace(id: string) {
    const row = this.db
      .prepare("SELECT id, name FROM workspaces WHERE id = ?")
      .get(id);
    if (!row) throw new OrganizationError(404, "Workspace introuvable.");
    return row;
  }

  createWorkspace(name: unknown) {
    const workspace = { id: randomUUID(), name: text(name, "name") };
    this.db
      .prepare("INSERT INTO workspaces (id, name) VALUES (?, ?)")
      .run(workspace.id, workspace.name);
    return workspace;
  }

  renameWorkspace(id: string, name: unknown) {
    this.getWorkspace(id);
    this.db
      .prepare("UPDATE workspaces SET name = ? WHERE id = ?")
      .run(text(name, "name"), id);
    return this.getWorkspace(id);
  }

  deleteWorkspace(id: string): void {
    this.getWorkspace(id);
    this.remove("DELETE FROM workspaces WHERE id = ?", id);
  }

  getUnit(workspaceId: string, id: string) {
    const row = this.db
      .prepare(
        `SELECT id, kind, name, parent_id AS parentId, lead_agent_id AS leadAgentId
      FROM org_units WHERE id = ? AND workspace_id = ?`,
      )
      .get(id, workspaceId);
    if (!row)
      throw new OrganizationError(404, "Unité introuvable dans ce workspace.");
    return row;
  }

  createUnit(workspaceId: string, input: Record<string, unknown>) {
    this.getWorkspace(workspaceId);
    const kind = input.kind as UnitKind;
    if (!Object.hasOwn(PARENT_KIND, String(input.kind)))
      throw new OrganizationError(400, "Champ invalide : kind.");
    const expected = PARENT_KIND[kind];
    let parentId: string | null = null;
    if (expected) {
      parentId = text(input.parentId, "parentId");
      if (this.getUnit(workspaceId, parentId).kind !== expected) {
        throw new OrganizationError(
          409,
          `Le parent doit être de type ${expected}.`,
        );
      }
    } else if (input.parentId !== undefined) {
      throw new OrganizationError(400, "Une organisation n’a pas de parent.");
    }
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO org_units (id, workspace_id, kind, parent_id, name) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, workspaceId, kind, parentId, text(input.name, "name"));
    return this.getUnit(workspaceId, id);
  }

  updateUnit(workspaceId: string, id: string, input: Record<string, unknown>) {
    const unit = this.getUnit(workspaceId, id);
    if (
      Object.keys(input).some((key) => key !== "name" && key !== "leadAgentId")
    ) {
      throw new OrganizationError(
        400,
        "Seuls name et leadAgentId sont modifiables.",
      );
    }
    const name =
      input.name === undefined ? String(unit.name) : text(input.name, "name");
    let lead = unit.leadAgentId as string | null;
    if (input.leadAgentId !== undefined) {
      if (unit.kind !== "team")
        throw new OrganizationError(409, "Seule une équipe a un responsable.");
      lead =
        input.leadAgentId === null
          ? null
          : text(input.leadAgentId, "leadAgentId");
      if (
        lead &&
        !this.db
          .prepare(
            "SELECT 1 FROM agent_profiles WHERE agent_id = ? AND team_id = ?",
          )
          .get(lead, id)
      ) {
        throw new OrganizationError(
          409,
          "Le responsable doit être membre de l’équipe.",
        );
      }
    }
    this.db
      .prepare("UPDATE org_units SET name = ?, lead_agent_id = ? WHERE id = ?")
      .run(name, lead, id);
    return this.getUnit(workspaceId, id);
  }

  deleteUnit(workspaceId: string, id: string): void {
    this.getUnit(workspaceId, id);
    this.remove("DELETE FROM org_units WHERE id = ?", id);
  }

  getProfile(workspaceId: string, agentId: string) {
    const row = this.db
      .prepare(
        `SELECT agent_id AS agentId, team_id AS teamId, role, specialty, personality
      FROM agent_profiles WHERE agent_id = ? AND workspace_id = ?`,
      )
      .get(agentId, workspaceId);
    if (!row)
      throw new OrganizationError(404, "Agent introuvable dans ce workspace.");
    return row;
  }

  /** Crée ou remplace le profil. Un agent ne change jamais de workspace. */
  saveProfile(
    workspaceId: string,
    agentId: string,
    input: Record<string, unknown>,
  ) {
    this.getWorkspace(workspaceId);
    if (!this.db.prepare("SELECT 1 FROM agents WHERE id = ?").get(agentId)) {
      throw new OrganizationError(404, "Agent introuvable.");
    }
    const current = this.db
      .prepare("SELECT workspace_id FROM agent_profiles WHERE agent_id = ?")
      .get(agentId);
    if (current && current.workspace_id !== workspaceId) {
      throw new OrganizationError(
        409,
        "Cet agent appartient à un autre workspace.",
      );
    }
    let teamId: string | null = null;
    if (input.teamId !== undefined && input.teamId !== null) {
      teamId = text(input.teamId, "teamId");
      if (this.getUnit(workspaceId, teamId).kind !== "team")
        throw new OrganizationError(409, "teamId doit désigner une équipe.");
    }
    const optional = (key: string) =>
      input[key] === undefined || input[key] === ""
        ? ""
        : text(input[key], key, 500);
    const role = text(input.role, "role");
    const specialty = optional("specialty");
    const personality = optional("personality");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // un responsable qui quitte son équipe perd ce rôle
      this.db
        .prepare(
          "UPDATE org_units SET lead_agent_id = NULL WHERE lead_agent_id = ? AND id IS NOT ?",
        )
        .run(agentId, teamId);
      this.db
        .prepare(
          `INSERT INTO agent_profiles (agent_id, workspace_id, team_id, role, specialty, personality)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (agent_id) DO UPDATE SET team_id = excluded.team_id, role = excluded.role,
          specialty = excluded.specialty, personality = excluded.personality`,
        )
        .run(agentId, workspaceId, teamId, role, specialty, personality);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getProfile(workspaceId, agentId);
  }

  deleteProfile(workspaceId: string, agentId: string): void {
    this.getProfile(workspaceId, agentId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE org_units SET lead_agent_id = NULL WHERE workspace_id = ? AND lead_agent_id = ?",
        )
        .run(workspaceId, agentId);
      this.db
        .prepare(
          "DELETE FROM agent_profiles WHERE workspace_id = ? AND agent_id = ?",
        )
        .run(workspaceId, agentId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  chart(workspaceId: string, statusOf: (agentId: string) => string) {
    const workspace = this.getWorkspace(workspaceId);
    const units = this.db
      .prepare(
        `SELECT id, kind, name, parent_id AS parentId, lead_agent_id AS leadAgentId
      FROM org_units WHERE workspace_id = ? ORDER BY name, id`,
      )
      .all(workspaceId);
    const agents = this.db
      .prepare(
        `SELECT agent_id AS agentId, team_id AS teamId, role, specialty, personality
      FROM agent_profiles WHERE workspace_id = ? ORDER BY agent_id`,
      )
      .all(workspaceId);
    return {
      workspace,
      units,
      agents: agents.map((agent) => ({
        ...agent,
        status: statusOf(String(agent.agentId)),
      })),
    };
  }

  private remove(sql: string, id: string): void {
    try {
      this.db.prepare(sql).run(id);
    } catch (error) {
      if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) {
        throw new OrganizationError(
          409,
          "Videz d’abord cet élément (sous-unités ou agents).",
        );
      }
      throw error;
    }
  }
}

export interface OrganizationHttp {
  readJson(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
  statusOf(agentId: string): string;
}

/** Retourne false si la route ne concerne pas l'organisation. */
export async function handleOrganization(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  service: OrganizationService,
  http: OrganizationHttp,
): Promise<boolean> {
  if (path === "/api/archived-workspaces") {
    if (request.method === "GET") {
      try {
        http.send(response, 200, service.listArchivedWorkspaces());
      } catch {
        console.error("Erreur du service d’organisation.");
        http.send(response, 500, { error: "Erreur interne." });
      }
    } else http.send(response, 404, { error: "Route introuvable." });
    return true;
  }
  const match = path.match(
    /^\/api\/workspaces(?:\/([\w-]+)(?:\/(chart|units|agents)(?:\/([\w-]+))?)?)?$/,
  );
  if (!match) return false;
  const [, workspaceId, section, itemId] = match;
  const method = request.method ?? "GET";

  let body: Record<string, unknown> = {};
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    if (
      !/^application\/json\s*(?:;|$)/i.test(
        request.headers["content-type"] ?? "",
      )
    ) {
      http.send(response, 415, {
        error: "Le type de contenu doit être application/json.",
      });
      return true;
    }
    const parsed = await http.readJson(request, response);
    if (!parsed) return true;
    body = parsed;
  }

  try {
    const ok = (value: unknown, status = 200) => {
      http.send(response, status, value);
      return true;
    };
    const gone = () => {
      response.writeHead(204).end();
      return true;
    };

    if (!workspaceId) {
      if (method === "GET") return ok(service.listWorkspaces());
      if (method === "POST") return ok(service.createWorkspace(body.name), 201);
    } else if (!section) {
      if (method === "GET") return ok(service.getWorkspace(workspaceId));
      if (method === "PATCH")
        return ok(service.renameWorkspace(workspaceId, body.name));
      if (method === "DELETE") {
        service.deleteWorkspace(workspaceId);
        return gone();
      }
    } else if (section === "chart" && !itemId) {
      if (method === "GET")
        return ok(service.chart(workspaceId, http.statusOf));
    } else if (section === "units" && !itemId) {
      if (method === "POST")
        return ok(service.createUnit(workspaceId, body), 201);
    } else if (section === "units") {
      if (method === "GET") return ok(service.getUnit(workspaceId, itemId));
      if (method === "PATCH")
        return ok(service.updateUnit(workspaceId, itemId, body));
      if (method === "DELETE") {
        service.deleteUnit(workspaceId, itemId);
        return gone();
      }
    } else if (section === "agents" && itemId) {
      if (method === "GET") return ok(service.getProfile(workspaceId, itemId));
      if (method === "PUT")
        return ok(service.saveProfile(workspaceId, itemId, body));
      if (method === "DELETE") {
        service.deleteProfile(workspaceId, itemId);
        return gone();
      }
    }
    http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof OrganizationError)
      http.send(response, error.status, { error: error.message });
    else {
      console.error("Erreur du service d’organisation.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}
