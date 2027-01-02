import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MonitoringRuntime } from "@agentflow/agents";
import { MissionError, parsePlan, type MissionHooks, type MissionService, type Task } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const STOP = /^(arr[êe]te tout|annule([- ]la)?( mission)?|stop)\s*[.!]*$/i;
const STATUS = /^o[ùu] en est\b/i;

export interface Message {
  id: string;
  author: "user" | "assistant";
  content: string;
  createdAt: string;
  proposalId?: string;
}

export interface Proposal {
  id: string;
  conversationId: string;
  objective: string;
  tasks: Task[];
  status: "pending" | "approved" | "rejected" | "superseded" | "expired";
  expiresAt: string;
  missionId?: string;
}

export interface Conversation {
  id: string;
  workspaceId: string;
  coordinatorId: string;
  messages: Message[];
  /** Réponse déjà donnée pour chaque clé d'idempotence. */
  keys: Record<string, string>;
}

export class ChatService {
  private readonly busy = new Set<string>();
  private approvalGuard: (proposalId: string, workspaceId: string) => boolean = () => true;

  constructor(
    private readonly store: SqliteRunStore,
    private readonly runtime: MonitoringRuntime,
    private readonly missions: MissionService,
    private readonly hooks: MissionHooks = { ready: () => true, begin: () => {}, end: () => {} },
  ) {}

  /** Optional policy for proposals created by integrations with additional access scopes. */
  setApprovalGuard(guard: (proposalId: string, workspaceId: string) => boolean): void {
    this.approvalGuard = guard;
  }

  create(input: Record<string, unknown>): Conversation {
    const { workspaceId, coordinatorId } = input;
    if (typeof workspaceId !== "string" || typeof coordinatorId !== "string" ||
        !this.missions.members(workspaceId).some((m) => m.agentId === coordinatorId)) {
      throw new MissionError(404, "Coordinateur introuvable dans ce workspace.");
    }
    const conversation: Conversation = { id: randomUUID(), workspaceId, coordinatorId, messages: [], keys: {} };
    this.store.connection.prepare("INSERT INTO conversations (id, workspace_id, data) VALUES (?, ?, ?)")
      .run(conversation.id, workspaceId, JSON.stringify(conversation));
    return conversation;
  }

  get(id: string): Conversation {
    const row = this.store.connection.prepare("SELECT data FROM conversations WHERE id = ?").get(id);
    if (!row) throw new MissionError(404, "Conversation introuvable.");
    return JSON.parse(String(row.data));
  }

  list(workspaceId?: string) {
    const rows = workspaceId === undefined
      ? this.store.connection.prepare("SELECT data FROM conversations").all()
      : this.store.connection.prepare("SELECT data FROM conversations WHERE workspace_id = ?").all(workspaceId);
    return rows.map((row) => JSON.parse(String(row.data)) as Conversation)
      .map(({ id, workspaceId: conversationWorkspaceId, coordinatorId, messages }) => ({
        id, workspaceId: conversationWorkspaceId, coordinatorId,
        title: messages[0]?.content.slice(0, 80) ?? "Nouvelle conversation",
        updatedAt: messages.at(-1)?.createdAt ?? null,
        messageCount: messages.length,
      }))
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  proposals(conversationId: string): Proposal[] {
    return this.store.connection.prepare("SELECT data FROM proposals WHERE conversation_id = ? ORDER BY rowid")
      .all(conversationId).map((row) => this.expire(JSON.parse(String(row.data))));
  }

  snapshot(id: string) {
    const conversation = { ...this.get(id), keys: undefined };
    const proposals = this.proposals(id);
    const missions = proposals.filter((p) => p.missionId)
      .map((p) => this.missions.get(conversation.workspaceId, p.missionId!));
    return { ...conversation, proposals, missions };
  }

  async send(id: string, input: Record<string, unknown>): Promise<Message> {
    const { content, key } = input;
    if (typeof content !== "string" || !content.trim() || content.length > 4_000 ||
        typeof key !== "string" || !/^[\w-]{1,128}$/.test(key)) {
      throw new MissionError(400, "Les champs content et key sont obligatoires.");
    }
    const conversation = this.get(id);
    const previous = conversation.messages.find((m) => m.id === conversation.keys[key]);
    if (previous) return previous;
    if (this.busy.has(id)) throw new MissionError(409, "Un message est déjà en cours de traitement.");
    this.busy.add(id);
    try {
      const text = content.trim();
      const reply = STOP.test(text) ? { content: this.stopAll(id) }
        : STATUS.test(text) ? { content: this.describe(id) }
        : await this.interpret(conversation, text);
      // relu après l'attente : la conversation a pu être supprimée
      const current = this.get(id);
      const createdAt = new Date().toISOString();
      const answer: Message = { id: randomUUID(), author: "assistant", createdAt, ...reply };
      current.messages.push({ id: randomUUID(), author: "user", content: text, createdAt }, answer);
      current.keys[key] = answer.id;
      this.store.connection.prepare("UPDATE conversations SET data = ? WHERE id = ?").run(JSON.stringify(current), id);
      return answer;
    } finally {
      this.busy.delete(id);
    }
  }

  edit(proposalId: string, input: Record<string, unknown>): Proposal {
    const proposal = this.proposal(proposalId);
    if (proposal.status !== "pending") throw new MissionError(409, "Ce plan n'est plus en attente.");
    const { workspaceId, coordinatorId } = this.get(proposal.conversationId);
    const members = this.missions.members(workspaceId).filter((member) => member.agentId !== coordinatorId);
    let tasks: Task[];
    try {
      tasks = parsePlan(JSON.stringify({ tasks: input.tasks }), new Set(members.map((member) => String(member.agentId))));
    } catch (error) {
      throw new MissionError(400, error instanceof Error ? error.message : "Plan invalide.");
    }
    return this.saveProposal({ ...proposal, tasks });
  }

  /** Approuver deux fois renvoie la même mission. */
  approve(proposalId: string): Proposal {
    const proposal = this.proposal(proposalId);
    if (proposal.status === "approved") return proposal;
    if (proposal.status !== "pending") throw new MissionError(409, `Ce plan n'est plus valide (${proposal.status}).`);
    const { workspaceId, coordinatorId } = this.get(proposal.conversationId);
    if (!this.approvalGuard(proposal.id, workspaceId)) {
      throw new MissionError(403, "L'accès du Twin à ce workspace a été révoqué.");
    }
    const mission = this.missions.create(workspaceId, { objective: proposal.objective, coordinatorId }, proposal.tasks);
    try {
      this.missions.start(workspaceId, mission.id);
    } catch (error) {
      this.missions.cancel(workspaceId, mission.id);
      throw error;
    }
    return this.saveProposal({ ...proposal, status: "approved", missionId: mission.id });
  }

  reject(proposalId: string): Proposal {
    const proposal = this.proposal(proposalId);
    if (proposal.status !== "pending") throw new MissionError(409, "Ce plan n'est plus en attente.");
    return this.saveProposal({ ...proposal, status: "rejected" });
  }

  delete(id: string): void {
    this.get(id);
    this.stopAll(id);
    this.store.connection.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  private stopAll(conversationId: string): string {
    const { workspaceId } = this.get(conversationId);
    let stopped = 0;
    for (const proposal of this.proposals(conversationId)) {
      if (proposal.status === "pending") this.saveProposal({ ...proposal, status: "rejected" });
      if (proposal.missionId && ["queued", "running", "paused"].includes(this.missions.get(workspaceId, proposal.missionId).status)) {
        this.missions.cancel(workspaceId, proposal.missionId);
        stopped += 1;
      }
    }
    return stopped ? `Arrêt demandé pour ${stopped} mission(s).` : "Aucune mission en cours. Les plans en attente sont annulés.";
  }

  private describe(conversationId: string): string {
    const { missions } = this.snapshot(conversationId);
    const mission = missions.at(-1);
    if (!mission) return "Aucune mission n'a été lancée depuis cette conversation.";
    const done = mission.tasks.filter((t) => t.status === "completed").length;
    return [`Mission « ${mission.objective} » : ${mission.status}, ${done}/${mission.tasks.length} tâches terminées.`,
      mission.result ?? mission.error ?? ""].join("\n").trim();
  }

  private async interpret(conversation: Conversation, text: string): Promise<{ content: string; proposalId?: string }> {
    if (!this.hooks.ready()) throw new MissionError(503, "Aucun fournisseur de modèle configuré.");
    const members = this.missions.members(conversation.workspaceId)
      .filter((m) => m.agentId !== conversation.coordinatorId);
    const prompt = [
      "Classe le dernier message de l'utilisateur et réponds uniquement en JSON.",
      '{"type":"question"|"ambiguous","reply":"..."} pour répondre ou demander une précision.',
      '{"type":"instruction","reply":"...","tasks":[{"key":"t1","agentId":"...","description":"...","dependsOn":[]}]} pour proposer un plan.',
      "Ne prétends jamais avoir lancé quelque chose : l'utilisateur doit approuver le plan.",
      `Agents disponibles : ${JSON.stringify(members)}`,
      `Historique (contexte) : ${JSON.stringify(conversation.messages.slice(-10).map((m) => [m.author, m.content]))}`,
      `Dernier message : ${text}`,
    ].join("\n");

    let raw: unknown;
    this.hooks.begin();
    try {
      const result = await this.runtime.run({
        agentId: conversation.coordinatorId,
        messages: [{ role: "user", content: prompt }],
        executeTools: false,
        maxTurns: 1,
        budget: { maxTotalTokens: 20_000, maxDurationMs: 60_000 },
      });
      const last = result.messages.at(-1) as { content?: unknown } | undefined;
      raw = JSON.parse(String(last?.content).trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      throw new MissionError(503, "Le modèle n'a pas donné de réponse exploitable. Réessayez.");
    } finally {
      this.hooks.end();
    }

    const { type, reply, tasks } = (raw ?? {}) as { type?: unknown; reply?: unknown; tasks?: unknown };
    if (typeof reply !== "string" || !reply.trim() || !["question", "ambiguous", "instruction"].includes(String(type))) {
      throw new MissionError(503, "Réponse du modèle invalide. Réessayez.");
    }
    if (type !== "instruction") return { content: reply };

    let plan: Task[];
    try {
      plan = parsePlan(JSON.stringify({ tasks }), new Set(members.map((m) => String(m.agentId))));
    } catch {
      return { content: "Je n'ai pas pu construire un plan valide. Précisez votre demande." };
    }
    // un nouveau plan remplace les plans encore en attente
    for (const old of this.proposals(conversation.id)) {
      if (old.status === "pending") this.saveProposal({ ...old, status: "superseded" });
    }
    const proposal: Proposal = {
      id: randomUUID(), conversationId: conversation.id, objective: text.slice(0, 4_000), tasks: plan,
      status: "pending", expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS).toISOString(),
    };
    this.store.connection.prepare("INSERT INTO proposals (id, conversation_id, data) VALUES (?, ?, ?)")
      .run(proposal.id, conversation.id, JSON.stringify(proposal));
    return { content: reply, proposalId: proposal.id };
  }

  private proposal(id: string): Proposal {
    const row = this.store.connection.prepare("SELECT data FROM proposals WHERE id = ?").get(id);
    if (!row) throw new MissionError(404, "Plan introuvable.");
    return this.expire(JSON.parse(String(row.data)));
  }

  private expire(proposal: Proposal): Proposal {
    if (proposal.status !== "pending" || Date.parse(proposal.expiresAt) > Date.now()) return proposal;
    return this.saveProposal({ ...proposal, status: "expired" });
  }

  private saveProposal(proposal: Proposal): Proposal {
    this.store.connection.prepare("UPDATE proposals SET data = ? WHERE id = ?").run(JSON.stringify(proposal), proposal.id);
    return proposal;
  }
}

export interface ChatHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

function stream(response: ServerResponse, service: ChatService, id: string): void {
  let previous = JSON.stringify(service.snapshot(id));
  response.setHeader("content-type", "text/event-stream; charset=utf-8");
  response.writeHead(200);
  response.write(`event: snapshot\ndata: ${previous}\n\n`);
  const timer = setInterval(() => {
    try {
      const next = JSON.stringify(service.snapshot(id));
      if (next !== previous) response.write(`event: snapshot\ndata: ${(previous = next)}\n\n`);
    } catch {
      clearInterval(timer);
      response.end();
    }
  }, 1_000);
  response.on("close", () => clearInterval(timer));
}

/** Retourne false si la route ne concerne pas le chat. */
export async function handleChat(
  request: IncomingMessage, response: ServerResponse, path: string,
  service: ChatService, http: ChatHttp,
): Promise<boolean> {
  const match = path.match(/^\/api\/(conversations|proposals)(?:\/([\w-]+)(?:\/(messages|stream|approve|reject))?)?$/);
  if (!match) return false;
  const [, resource, id, action] = match;
  const route = `${request.method} ${resource}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
  try {
    let body: Record<string, unknown> = {};
    if (request.method === "POST" || request.method === "PUT") {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const parsed = await http.readJson(request, response);
      if (!parsed) return true;
      body = parsed;
    }
    if (route === "GET conversations") {
      const query = new URL(request.url ?? "/", "http://localhost").searchParams;
      http.send(response, 200, service.list(query.get("workspaceId") ?? undefined));
    }
    else if (route === "POST conversations") http.send(response, 201, service.create(body));
    else if (route === "GET conversations/:id/messages") http.send(response, 200, service.snapshot(id));
    else if (route === "POST conversations/:id/messages") http.send(response, 201, await service.send(id, body));
    else if (route === "GET conversations/:id/stream") stream(response, service, id);
    else if (route === "DELETE conversations/:id") { service.delete(id); response.writeHead(204).end(); }
    else if (route === "PUT proposals/:id") http.send(response, 200, service.edit(id, body));
    else if (route === "POST proposals/:id/approve") http.send(response, 202, service.approve(id));
    else if (route === "POST proposals/:id/reject") http.send(response, 200, service.reject(id));
    else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else {
      console.error("Erreur du service de chat.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}