import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteRunStore } from "../persistence/run-store.js";
import { ConfigurableOpenAIProvider, createMonitoringServer } from "../server.js";
import type { EmmaSession } from "./emma.js";

const question = { question: "Quel est le contexte ?", recommendation: "Préciser le périmètre." };
const plan = {
  summary: "Analyser le besoin",
  workspace: "Espace Emma",
  assumptions: ["Données disponibles"],
  agents: [{ name: "Analyste", role: "Analyse", kind: "analysis", instructions: "Analyser", skills: [], tools: ["current_time"] }],
};

describe("API HTTP Emma", () => {
  let server: Server;
  let store: SqliteRunStore;
  let base: string;
  let replies: string[];
  let config: ConfigurableOpenAIProvider;
  let runtime: MonitoringRuntime;
  let modelFetch: typeof fetch | undefined;
  let temporaryDirectory: string | undefined;
  const complete = vi.fn<AgentModelProvider["complete"]>();

  const request = (path: string, method = "GET", body?: unknown) => fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const sessionPath = (id: string) => `/api/emma/sessions/${id}`;

  async function startServer() {
    const fake: AgentModelProvider = { name: "fake", complete };
    config = new ConfigurableOpenAIProvider("cle-fictive-locale", () => fake);
    runtime = new MonitoringRuntime(config);
    server = createMonitoringServer(runtime, { openAIConfig: config, store, modelFetch });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function stopServer() {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }

  beforeEach(async () => {
    replies = [];
    complete.mockReset().mockImplementation(async () => {
      const content = replies.shift();
      if (content === undefined) throw new Error("Réponse fictive manquante");
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 300, completion_tokens: 300, total_tokens: 600 },
      } as never;
    });
    store = new SqliteRunStore();
    modelFetch = vi.fn(async (input: string | URL | Request) => new URL(String(input)).hostname === "api.github.com"
      ? Response.json({ tree: [{ path: "test/SKILL.md" }, { path: "broken/SKILL.md" }] })
      : String(input).includes("broken/SKILL.md") ? new Response("Introuvable", { status: 404 }) : new Response("# Skill\nTester.")) as typeof fetch;
    temporaryDirectory = undefined;
    await startServer();
  });

  afterEach(async () => {
    await stopServer();
    store.close();
    if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  async function create(budgetTokens?: number): Promise<EmmaSession> {
    const response = await request("/api/emma/sessions", "POST", { need: "Organiser une analyse", ...(budgetTokens === undefined ? {} : { budgetTokens }) });
    expect(response.status).toBe(201);
    return response.json() as Promise<EmmaSession>;
  }

  async function forcePlan(id: string): Promise<EmmaSession> {
    const response = await request(`${sessionPath(id)}/plan`, "POST");
    expect(response.status).toBe(200);
    return response.json() as Promise<EmmaSession>;
  }

  async function approve(session: EmmaSession): Promise<EmmaSession> {
    const response = await request(`${sessionPath(session.id)}/approve`, "POST", { revision: session.revision });
    expect(response.status).toBe(201);
    return response.json() as Promise<EmmaSession>;
  }

  it("propose des skills sans les installer et comptabilise le conseil dans le budget", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const initial = await create();
    expect((await request(`/api/skill-advice/${initial.id}`, "POST", {})).status).toBe(409);
    const created = await approve(await forcePlan(initial.id));
    expect((await request(`/api/skill-advice/${created.id}`)).status).toBe(415);
    expect((await request(`/api/skill-advice/${created.id}`, "POST")).status).toBe(415);
    replies.push(JSON.stringify({ agents: [{ index: 0, skills: [{ id: 0, reason: "Adapté" }, { id: 0 }, { id: 1 }, { id: 999 }, null] }] }));
    const response = await request(`/api/skill-advice/${created.id}`, "POST", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ agentId: created.created!.agentIds[0], agentName: "Analyste", skills: [expect.objectContaining({ name: "test", content: "# Skill\nTester.", reason: "Adapté" })] }]);
    expect(await (await request("/api/templates?kind=skill")).json()).toEqual([]);
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 1800 });
    await request(`${sessionPath(created.id)}/plan`, "PUT", { budgetTokens: 1000 });
    const blocked = await request(`/api/skill-advice/${created.id}`, "POST", {});
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "Budget Emma épuisé." });
  });

  it("conseille un agent existant sans modifier ses skills ni le budget de sa session", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const created = await approve(await forcePlan((await create()).id));
    const id = created.created!.agentIds[0];
    expect((await request('/api/skill-advice/agent/inconnu', 'POST', {})).status).toBe(404);
    expect((await request(`/api/skill-advice/agent/${id}`, 'POST')).status).toBe(415);
    replies.push(JSON.stringify({ agents: [{ index: 0, skills: [{ id: 0, reason: 'Adapté' }] }] }));
    const response = await request(`/api/skill-advice/agent/${id}`, 'POST', {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ agentId: id, agentName: 'Analyste', skills: [expect.objectContaining({ name: 'test', reason: 'Adapté' })] }]);
    expect(await (await request(`/api/agents/${id}/skills`)).json()).toEqual({ skills: [] });
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 1200 });
  });

  it("clarifie, propose, contrôle la révision, crée puis annule l'équipe", async () => {
    replies.push(JSON.stringify(question), JSON.stringify({ ready: true }), JSON.stringify(plan));
    const initial = await create();
    expect(initial).toMatchObject({ status: "clarifying", questions: [question], usedTokens: 600 });

    const answer = await request(`${sessionPath(initial.id)}/answer`, "POST", { answer: "Périmètre local" });
    expect(answer.status).toBe(200);
    const proposed = await answer.json() as EmmaSession;
    expect(proposed).toMatchObject({
      status: "proposed", questions: [{ ...question, answer: "Périmètre local" }],
      plan: { ...plan, agents: [{ ...plan.agents[0], tier: "strong" }] }, usedTokens: 1800,
    });

    const stale = await request(`${sessionPath(initial.id)}/approve`, "POST", { revision: proposed.revision - 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "Révision périmée." });
    expect(await (await request("/api/agents")).json()).toEqual([]);
    const created = await approve(proposed);
    expect(created.status).toBe("created");
    expect(created.created?.agentIds).toHaveLength(1);
    const { workspaceId, agentIds } = created.created!;
    expect(await (await request("/api/agents")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: agentIds[0], name: "Analyste" })]));
    expect(await (await request("/api/workspaces")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: workspaceId, name: plan.workspace })]));
    const chart = await (await request(`/api/workspaces/${workspaceId}/chart`)).json() as { units: Array<{ id: string; kind: string; parentId: string | null }>; agents: Array<{ agentId: string; teamId: string }> };
    const organization = chart.units.find((unit) => unit.kind === "organization")!;
    const department = chart.units.find((unit) => unit.kind === "department")!;
    const team = chart.units.find((unit) => unit.kind === "team")!;
    expect(chart.units).toHaveLength(3);
    expect(department.parentId).toBe(organization.id);
    expect(team.parentId).toBe(department.id);
    expect(chart.agents).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: agentIds[0], teamId: team.id })]));

    const undo = await request(`${sessionPath(initial.id)}/undo`, "POST", {});
    expect(undo.status).toBe(200);
    expect(await undo.json()).toMatchObject({ workspaceKept: false, session: { status: "undone" } });
    expect(await (await request("/api/agents")).json()).toEqual([]);
    expect(await (await request("/api/workspaces")).json()).toEqual([]);
  });

  it("valide l'avatar et le workspace de la session", async () => {
    expect((await request("/api/emma/config", "PUT", { avatar: "🦉" })).status).toBe(200);
    expect(await (await request("/api/emma/config")).json()).toMatchObject({ avatar: "🦉" });
    expect((await request("/api/emma/config", "PUT", { avatar: "<script>" })).status).toBe(400);
    expect((await request("/api/emma/config", "PUT", { avatar: "data:image/svg+xml;base64,AAAA" })).status).toBe(400);
    expect((await request("/api/emma/config", "PUT", { avatar: "data:image/png;base64,iVBORw0KGgo=" })).status).toBe(200);
    expect(await (await request("/api/emma/config", "PUT", { avatar: null })).json()).not.toHaveProperty("avatar");
    const missing = await request("/api/emma/sessions", "POST", { need: "Organiser", workspaceId: "inconnu" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "Workspace introuvable." });
  });

  it("arrête la clarification sur POST plan et refuse l'outil d'écriture dans une édition", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const initial = await create();
    const proposed = await forcePlan(initial.id);
    expect(proposed).toMatchObject({ status: "proposed", questions: [question], plan: { agents: [{ tier: "strong" }] } });
    expect(proposed.questions[0].answer).toBeUndefined();

    const editedPlan = { ...proposed.plan!, agents: [{ ...proposed.plan!.agents[0], tools: ["create_file"] }] };
    const rejected = await request(`${sessionPath(initial.id)}/plan`, "PUT", { plan: editedPlan });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: "Seuls les outils de lecture disponibles sont autorisés." });
    const unchanged = await (await request(sessionPath(initial.id))).json() as EmmaSession;
    expect(unchanged.revision).toBe(proposed.revision);
    expect(unchanged.plan).toEqual(proposed.plan);
  });

  it("bloque les agents au budget partagé et les débloque après ajustement", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const initial = await create(1000);
    expect(initial.usedTokens).toBe(600);
    const proposed = await forcePlan(initial.id);
    expect(proposed).toMatchObject({ usedTokens: 1200, budgetTokens: 1000 });
    const created = await approve(proposed);
    const agentId = created.created!.agentIds[0];

    async function run(): Promise<{ status: string; error?: string }> {
      const response = await request("/api/runs", "POST", { agentId, prompt: "Analyse" });
      expect(response.status).toBe(202);
      const { runId } = await response.json() as { runId: string };
      let result: { status: string; error?: string } = { status: "running" };
      await vi.waitFor(async () => {
        result = await (await request(`/api/runs/${runId}`)).json() as typeof result;
        expect(result.status).not.toBe("running");
      });
      return result;
    }

    expect(await run()).toMatchObject({ status: "failed" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await (await request(sessionPath(initial.id))).json()).toMatchObject({ usedTokens: 1200 });

    const update = await request(`${sessionPath(initial.id)}/plan`, "PUT", { budgetTokens: 2000 });
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ status: "created", budgetTokens: 2000, usedTokens: 1200 });
    replies.push("Analyse terminée");
    expect(await run()).toMatchObject({ status: "completed" });
    expect(complete).toHaveBeenCalledTimes(3);
    expect(await (await request(sessionPath(initial.id))).json()).toMatchObject({ usedTokens: 1800, budgetTokens: 2000 });
  });

  it("génère automatiquement le plan après la huitième réponse", async () => {
    for (let i = 1; i <= 8; i++) replies.push(JSON.stringify({ question: `Question ${i}`, recommendation: `Conseil ${i}` }));
    replies.push(JSON.stringify(plan));
    let session = await create();
    for (let i = 1; i <= 8; i++) {
      expect(session.status).toBe("clarifying");
      expect(session.questions).toHaveLength(i);
      expect(session.questions[i - 1].question).toBe(`Question ${i}`);
      const response = await request(`${sessionPath(session.id)}/answer`, "POST", { answer: `Réponse ${i}` });
      expect(response.status).toBe(200);
      session = await response.json() as EmmaSession;
    }
    expect(session).toMatchObject({ status: "proposed", plan: { agents: [{ tier: "strong" }] }, usedTokens: 5400 });
    expect(session.questions).toHaveLength(8);
    expect(session.questions[7].answer).toBe("Réponse 8");
    expect(complete).toHaveBeenCalledTimes(9);
  });

  it("met en file les appels concurrents d'une même session", async () => {
    const teamPlan = { ...plan, agents: [plan.agents[0], { ...plan.agents[0], name: "Rédacteur", kind: "writing" }] };
    replies.push(JSON.stringify(question), JSON.stringify(teamPlan));
    const created = await approve(await forcePlan((await create(10000)).id));
    const [firstId, secondId] = created.created!.agentIds;
    const first = runtime.getAgent(firstId)!.agent;
    const second = runtime.getAgent(secondId)!.agent;
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    complete.mockImplementationOnce(async () => {
      started();
      await waiting;
      return { choices: [{ message: { role: "assistant", content: "Terminé" } }],
        usage: { prompt_tokens: 300, completion_tokens: 300, total_tokens: 600 } } as never;
    });
    const options = { history: [{ role: "user" as const, content: "Analyse" }], contextVariables: {}, signal: new AbortController().signal };
    const pending = config.complete({ ...options, agent: first });
    let queued: Promise<unknown> | undefined;
    try {
      await entered;
      expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 1200, budgetTokens: 10000 });
      replies.push("Suite terminée");
      queued = config.complete({ ...options, agent: second });
      await new Promise((resolve) => setImmediate(resolve));
      expect(complete).toHaveBeenCalledTimes(3);
    } finally {
      release();
      await pending;
    }
    await expect(queued).resolves.toBeDefined();
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 2400, budgetTokens: 10000 });
    expect(complete).toHaveBeenCalledTimes(4);
  });

  it("revérifie le budget pour les appels en attente et libère la file après refus", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const created = await approve(await forcePlan((await create(1800)).id));
    const agent = runtime.getAgent(created.created!.agentIds[0])!.agent;
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    complete.mockImplementationOnce(async () => {
      started();
      await waiting;
      return { choices: [{ message: { role: "assistant", content: "Terminé" } }],
        usage: { prompt_tokens: 300, completion_tokens: 300, total_tokens: 600 } } as never;
    });
    const options = { agent, history: [{ role: "user" as const, content: "Analyse" }], contextVariables: {}, signal: new AbortController().signal };
    const pending = config.complete(options);
    await entered;
    const queued = config.complete(options);
    const rejected = expect(queued).rejects.toThrow("Budget Emma épuisé.");
    release();
    await pending;
    await rejected;
    expect(complete).toHaveBeenCalledTimes(3);
    expect((await request(`${sessionPath(created.id)}/plan`, "PUT", { budgetTokens: 3000 })).status).toBe(200);
    replies.push("Reprise");
    await expect(config.complete(options)).resolves.toBeDefined();
    expect(complete).toHaveBeenCalledTimes(4);
  });

  it("ne lance pas un appel annulé dans la file et laisse passer le suivant", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const created = await approve(await forcePlan((await create(10000)).id));
    const agent = runtime.getAgent(created.created!.agentIds[0])!.agent;
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    complete.mockImplementationOnce(async () => {
      started();
      await waiting;
      return { choices: [{ message: { role: "assistant", content: "Terminé" } }],
        usage: { prompt_tokens: 300, completion_tokens: 300, total_tokens: 600 } } as never;
    });
    const controller = new AbortController();
    const options = { agent, history: [{ role: "user" as const, content: "Analyse" }], contextVariables: {}, signal: new AbortController().signal };
    const pending = config.complete(options);
    await entered;
    const cancelled = config.complete({ ...options, signal: controller.signal });
    const rejected = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    replies.push("Suite");
    const next = config.complete(options);
    controller.abort();
    release();
    await pending;
    await rejected;
    await expect(next).resolves.toBeDefined();
    expect(complete).toHaveBeenCalledTimes(4);
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 2400 });
  });

  it("refuse atomiquement undo si un agent a été modifié", async () => {
    const teamPlan = { ...plan, agents: [plan.agents[0], { ...plan.agents[0], name: "Second" }] };
    replies.push(JSON.stringify(question), JSON.stringify(teamPlan));
    const created = await approve(await forcePlan((await create()).id));
    const { workspaceId, agentIds } = created.created!;
    const edit = await request(`/api/agents/${agentIds[1]}`, "PATCH", { name: "Second modifié" });
    expect(edit.status).toBe(200);

    const undo = await request(`${sessionPath(created.id)}/undo`, "POST", {});
    expect(undo.status).toBe(409);
    expect(await undo.json()).toEqual({ error: "Un agent a été modifié ou supprimé ; annulation refusée." });
    expect(() => store.connection.exec("BEGIN; ROLLBACK")).not.toThrow();
    expect(store.listAgents()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: agentIds[0], name: "Analyste" }),
      expect.objectContaining({ id: agentIds[1], name: "Second modifié" }),
    ]));
    expect(await (await request("/api/workspaces")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: workspaceId })]));
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ status: "created", created: created.created });
  });

  it("conserve le workspace et son contenu lors de undo", async () => {
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const created = await approve(await forcePlan((await create()).id));
    const { workspaceId, agentIds } = created.created!;
    store.connection.prepare("INSERT INTO org_units (id, workspace_id, kind, parent_id, name) VALUES (?, ?, ?, NULL, ?)")
      .run("organization-test", workspaceId, "organization", "Organisation conservée");

    const undo = await request(`${sessionPath(created.id)}/undo`, "POST", {});
    expect(undo.status).toBe(200);
    expect(await undo.json()).toMatchObject({ workspaceKept: true, session: { status: "undone" } });
    expect(store.listAgents().some((agent) => agent.id === agentIds[0])).toBe(false);
    expect(await (await request("/api/workspaces")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: workspaceId })]));
    expect(store.connection.prepare("SELECT name FROM org_units WHERE id = ? AND workspace_id = ?").get("organization-test", workspaceId))
      .toMatchObject({ name: "Organisation conservée" });
  });

  it("conserve les unités modifiées ou utilisées après leur création", async () => {
    for (const change of ["rename", "reference"] as const) {
      replies.push(JSON.stringify(question), JSON.stringify(plan));
      const created = await approve(await forcePlan((await create()).id));
      const workspaceId = created.created!.workspaceId;
      const team = store.connection.prepare("SELECT id FROM org_units WHERE workspace_id = ? AND kind = 'team'").get(workspaceId)!;
      if (change === "rename") store.connection.prepare("UPDATE org_units SET name = ? WHERE id = ?").run("Modifiée", team.id as string);
      else store.connection.prepare("INSERT INTO shared_memory (id, workspace_id, team_id, data) VALUES (?, ?, ?, ?)").run("memory-test", workspaceId, team.id as string, "{}");
      const undo = await request(`${sessionPath(created.id)}/undo`, "POST", {});
      expect(undo.status).toBe(200);
      expect(await undo.json()).toMatchObject({ workspaceKept: true });
      expect(store.connection.prepare("SELECT id FROM org_units WHERE workspace_id = ?").all(workspaceId)).toHaveLength(3);
    }
  });

  it("restaure le budget et bloque au seuil après redémarrage et réouverture SQLite", async () => {
    await stopServer();
    store.close();
    temporaryDirectory = mkdtempSync(join(tmpdir(), "emma-test-"));
    const databasePath = join(temporaryDirectory, "server.db");
    store = new SqliteRunStore(databasePath);
    await startServer();
    replies.push(JSON.stringify(question), JSON.stringify(plan));
    const created = await approve(await forcePlan((await create(1800)).id));
    const agentId = created.created!.agentIds[0];
    expect(created.usedTokens).toBe(1200);

    await stopServer();
    store.close();
    store = new SqliteRunStore(databasePath);
    await startServer();
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ status: "created", usedTokens: 1200, budgetTokens: 1800 });
    const agent = runtime.getAgent(agentId)!.agent;
    const options = { agent, history: [{ role: "user" as const, content: "Analyse" }], contextVariables: {}, signal: new AbortController().signal };
    replies.push("Terminé");
    await expect(config.complete(options)).resolves.toBeDefined();
    expect(await (await request(sessionPath(created.id))).json()).toMatchObject({ usedTokens: 1800, budgetTokens: 1800 });
    await expect(config.complete(options)).rejects.toThrow("Budget Emma épuisé.");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("applique les modèles configurés, estime les tarifs et exige une nouvelle validation après changement", async () => {
    const settings = { model: "gpt-4o", strong: "gpt-4.1", economy: "gpt-4o-mini" };
    const configured = await request("/api/emma/config", "PUT", settings);
    expect(configured.status).toBe(200);
    expect(await configured.json()).toMatchObject({
      model: { provider: "openai", model: settings.model },
      strong: { provider: "openai", model: settings.strong },
      economy: { provider: "openai", model: settings.economy },
    });
    const teamPlan = { ...plan, agents: [plan.agents[0], { ...plan.agents[0], name: "Rédacteur", kind: "writing" }] };
    replies.push(JSON.stringify(question), JSON.stringify(teamPlan));
    const initial = await create(10000);
    const proposed = await forcePlan(initial.id);
    expect(complete.mock.calls.slice(0, 2).map(([call]) => call.agent.model)).toEqual(["gpt-4o", "gpt-4o"]);
    expect(proposed).toMatchObject({ models: [
      { name: "Analyste", provider: "openai", model: "gpt-4.1" },
      { name: "Rédacteur", provider: "openai", model: "gpt-4o-mini" },
    ], maxCost: null });
    for (const [model, inputPerMillion, outputPerMillion] of [["gpt-4.1", 2, 8], ["gpt-4o-mini", 1, 3]] as const) {
      expect((await request("/api/pricing", "POST", { model, inputPerMillion, outputPerMillion, currency: "USD", effectiveFrom: "2020-01-01" })).status).toBe(201);
    }
    expect(await (await request(sessionPath(initial.id))).json()).toMatchObject({ maxCost: { amount: 0.08, currency: "USD" } });
    expect((await request("/api/emma/config", "PUT", { strong: "gpt-4o" })).status).toBe(200);
    const rejected = await request(`${sessionPath(initial.id)}/approve`, "POST", { revision: proposed.revision });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ error: "Les modèles ont changé ; vérifiez à nouveau la proposition." });
    expect(store.listAgents()).toEqual([]);
    const refreshed = await request(`${sessionPath(initial.id)}/plan`, "PUT", { budgetTokens: 10000 });
    expect(refreshed.status).toBe(200);
    const approved = await approve(await refreshed.json() as EmmaSession);
    expect(store.listAgents().filter((agent) => approved.created!.agentIds.includes(agent.id))).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Analyste", provider: "openai", model: "gpt-4o" }),
      expect.objectContaining({ name: "Rédacteur", provider: "openai", model: "gpt-4o-mini" }),
    ]));
  });
});