import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import type { CollectiveService, MemoryEntry } from "../collective/collective.js";
import { extractDocument } from "../documents/documents.js";
import { insideDirectory } from "../extensions/tools.js";
import { MissionError, type MissionService } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";
import { rank, visibleKnowledge } from "./recall.js";

const CHUNK = 3_500;
const MAX_CHUNKS = 50;

/** Coupe aux fins de ligne quand c'est possible. */
export function chunks(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest) {
    let end = rest.length > CHUNK ? rest.lastIndexOf("\n", CHUNK) : rest.length;
    if (end < CHUNK / 2) end = CHUNK;
    parts.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return parts.filter(Boolean);
}

export class KnowledgeService {
  constructor(
    private readonly store: SqliteRunStore,
    private readonly collective: CollectiveService,
    private readonly missions: MissionService,
    private readonly filesDir?: string,
  ) {}

  private team(workspaceId: string, teamId: unknown): string | null {
    if (teamId === undefined || teamId === null) return null;
    if (typeof teamId !== "string" || !this.store.connection
      .prepare("SELECT 1 FROM org_units WHERE id = ? AND workspace_id = ? AND kind = 'team'").get(teamId, workspaceId)) {
      throw new MissionError(404, "Équipe introuvable dans ce workspace.");
    }
    return teamId;
  }

  /** Importe un document du dossier partagé. Le réimporter remplace la version précédente. */
  async importFile(workspaceId: string, input: Record<string, unknown>) {
    if (!this.filesDir) throw new MissionError(409, "Aucun dossier partagé configuré.");
    const path = input.path;
    if (typeof path !== "string" || !path || path.length > 300) throw new MissionError(400, "Champ invalide : path.");
    this.collective.listMemory(workspaceId);
    const teamId = this.team(workspaceId, input.teamId);
    let text: string;
    try {
      text = await extractDocument(await insideDirectory(this.filesDir, path));
    } catch {
      throw new MissionError(400, `Document introuvable ou illisible : ${basename(path)} (${extname(path) || "sans extension"}).`);
    }
    const parts = chunks(text);
    if (!parts.length) throw new MissionError(400, "Document vide.");
    if (parts.length > MAX_CHUNKS) throw new MissionError(400, "Document trop long pour la base de connaissances.");
    const prefix = `file:${path}#`;
    const previous = this.collective.listMemory(workspaceId).filter((entry) => entry.teamId === teamId && entry.source.startsWith(prefix) &&
      /^[1-9]\d*$/.test(entry.source.slice(prefix.length)));
    this.store.connection.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of previous) this.collective.deleteMemory(workspaceId, entry.id);
      for (const [index, content] of parts.entries()) {
        this.collective.addMemory(workspaceId, { content, teamId, source: `${prefix}${index + 1}` });
      }
      this.store.connection.exec("COMMIT");
    } catch (error) {
      this.store.connection.exec("ROLLBACK");
      throw error;
    }
    return { source: path, chunks: parts.length };
  }

  search(workspaceId: string, query: string, teamId: string | null) {
    this.collective.listMemory(workspaceId);
    this.team(workspaceId, teamId);
    return rank(visibleKnowledge(this.store, workspaceId, teamId), query).slice(0, 10);
  }

  /** Change la portée : null pour tout le workspace, sinon une seule équipe. */
  share(workspaceId: string, id: string, teamId: unknown): MemoryEntry {
    const entry = this.collective.listMemory(workspaceId).find((e) => e.id === id);
    if (!entry) throw new MissionError(404, "Connaissance introuvable.");
    const next = { ...entry, teamId: this.team(workspaceId, teamId) };
    this.store.connection.prepare("UPDATE shared_memory SET team_id = ?, data = ? WHERE id = ? AND workspace_id = ?")
      .run(next.teamId, JSON.stringify(next), id, workspaceId);
    return next;
  }

  /** Une découverte n'est mémorisée que sur demande de l'utilisateur. */
  rememberMission(workspaceId: string, input: Record<string, unknown>): MemoryEntry {
    if (typeof input.missionId !== "string") throw new MissionError(400, "Champ invalide : missionId.");
    const mission = this.missions.get(workspaceId, input.missionId);
    if (!mission.result || (mission.status !== "completed" && mission.status !== "partial")) {
      throw new MissionError(409, "Cette mission n'a pas de résultat à mémoriser.");
    }
    const teamId = this.team(workspaceId, input.teamId);
    const source = `mission:${mission.id}`;
    const existing = this.collective.listMemory(workspaceId).find((e) => e.source === source && e.teamId === teamId);
    if (existing) return existing;
    const sources = (mission.sources ?? []).map((s) => s.url).slice(0, 10).join(" ");
    const content = `${mission.objective.slice(0, 300)}\n${mission.result}`.slice(0, 3_500);
    return this.collective.addMemory(
      workspaceId,
      { content: sources ? `${content}\nSources : ${sources}`.slice(0, 4_000) : content, teamId, source },
      mission.coordinatorId,
    );
  }
}

export interface KnowledgeHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Retourne false si la route ne concerne pas les connaissances. */
export async function handleKnowledge(
  request: IncomingMessage, response: ServerResponse, url: URL, service: KnowledgeService, http: KnowledgeHttp,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/workspaces\/([\w-]+)\/knowledge\/(?:(import|search|from-mission)|([\w-]+)\/share)$/);
  if (!match) return false;
  const [, workspaceId, action, id] = match;
  try {
    if (request.method === "GET" && action === "search") {
      http.send(response, 200, service.search(workspaceId, url.searchParams.get("q") ?? "", url.searchParams.get("teamId")));
      return true;
    }
    if (request.method !== "POST" || action === "search") {
      http.send(response, 404, { error: "Route introuvable." });
      return true;
    }
    if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
      http.send(response, 415, { error: "Le type de contenu doit être application/json." });
      return true;
    }
    const body = await http.readJson(request, response);
    if (!body) return true;
    if (action === "import") http.send(response, 201, await service.importFile(workspaceId, body));
    else if (action === "from-mission") http.send(response, 201, service.rememberMission(workspaceId, body));
    else http.send(response, 200, service.share(workspaceId, id, body.teamId ?? null));
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else {
      console.error("Erreur du service des connaissances.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}