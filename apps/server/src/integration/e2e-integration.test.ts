import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Conversation, Message, Proposal } from "../chat/chat.js";
import type { Mission } from "../missions/missions.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("intégration HTTP : conversation et mission persistantes", () => {
  let directory: string | undefined;
  let store: SqliteRunStore | undefined;
  let server: Server | undefined;
  let base = "";
  let workerId = "";

  const question = "Quel est le statut ?";
  const instruction = "Prépare une réponse de test.";
  const taskResult = "Travail réalisé par le développeur.";
  const finalResult = "Synthèse finale : travail réalisé.";

  const complete = vi.fn<AgentModelProvider["complete"]>(async ({ agent, history }) => {
    const prompt = String(history[0]?.content);
    let content: string;
    if (agent.name === "Coordinateur" && prompt.startsWith("Classe")) {
      if (prompt.endsWith(`Dernier message : ${question}`)) {
        content = JSON.stringify({ type: "question", reply: "Tout va bien." });
      } else if (prompt.endsWith(`Dernier message : ${instruction}`)) {
        content = JSON.stringify({
          type: "instruction",
          reply: "Voici la proposition.",
          tasks: [{ key: "t1", agentId: workerId, description: "Réaliser le travail", dependsOn: [] }],
        });
      } else {
        throw new Error("Message inattendu pour le coordinateur");
      }
    } else if (agent.name === "Développeur" && prompt.startsWith("Tâche : Réaliser le travail")) {
      content = taskResult;
    } else if (agent.name === "Coordinateur" && prompt.startsWith("Synthétise") && prompt.includes(taskResult)) {
      content = finalResult;
    } else {
      throw new Error(`Appel de modèle inattendu : ${agent.name}`);
    }
    return {
      id: "fake-completion",
      object: "chat.completion",
      created: 0,
      model: "fake-model",
      choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", content, refusal: null } }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    };
  });
  const provider: AgentModelProvider = { name: "fake", complete };

  async function start(): Promise<void> {
    store = new SqliteRunStore(join(directory!, "integration.sqlite"));
    server = createMonitoringServer(new MonitoringRuntime(provider), { store });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function stop(): Promise<void> {
    try {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => {
            if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
            else resolve();
          }),
        );
      }
    } finally {
      server = undefined;
      store?.close();
      store = undefined;
    }
  }

  afterEach(async () => {
    try {
      await stop();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
      directory = undefined;
      workerId = "";
      complete.mockClear();
    }
  });

  async function request<T>(path: string, status: number, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    const text = await response.text();
    expect(response.status, `${method} ${path}: ${text}`).toBe(status);
    return JSON.parse(text) as T;
  }

  it("exige une approbation, termine la mission et restaure les données après redémarrage", async () => {
    directory = mkdtempSync(join(tmpdir(), "agent-ia-http-e2e-"));
    await start();

    const workspace = await request<{ id: string; name: string }>("/api/workspaces", 201, "POST", { name: "Espace E2E" });
    const root = `/api/workspaces/${workspace.id}`;
    const organization = await request<{ id: string }>(`${root}/units`, 201, "POST", { kind: "organization", name: "Organisation" });
    const department = await request<{ id: string }>(`${root}/units`, 201, "POST", { kind: "department", name: "Produit", parentId: organization.id });
    const team = await request<{ id: string }>(`${root}/units`, 201, "POST", { kind: "team", name: "Équipe", parentId: department.id });

    const coordinator = await request<{ id: string }>("/api/agents", 201, "POST", { name: "Coordinateur", instructions: "Coordonner.", model: "fake-model" });
    const worker = await request<{ id: string }>("/api/agents", 201, "POST", { name: "Développeur", instructions: "Exécuter.", model: "fake-model" });
    workerId = worker.id;
    for (const [agentId, role] of [[coordinator.id, "coordinateur"], [worker.id, "développeur"]]) {
      const profile = await request<{ agentId: string; teamId: string; role: string }>(`${root}/agents/${agentId}`, 200, "PUT", { teamId: team.id, role });
      expect(profile).toMatchObject({ agentId, teamId: team.id, role });
    }

    const conversation = await request<Conversation>("/api/conversations", 201, "POST", { workspaceId: workspace.id, coordinatorId: coordinator.id });
    const messagesPath = `/api/conversations/${conversation.id}/messages`;
    const answer = await request<Message>(messagesPath, 201, "POST", { content: question, key: "question-1" });
    expect(answer).toMatchObject({ author: "assistant", content: "Tout va bien." });
    expect(answer.proposalId).toBeUndefined();
    let snapshot = await request<Conversation & { proposals: Proposal[]; missions: Mission[] }>(messagesPath, 200);
    expect(snapshot.proposals).toEqual([]);
    expect(snapshot.missions).toEqual([]);
    expect(await request<Mission[]>(`${root}/missions`, 200)).toEqual([]);

    const reply = await request<Message>(messagesPath, 201, "POST", { content: instruction, key: "instruction-1" });
    expect(reply.content).toBe("Voici la proposition.");
    expect(reply.proposalId).toBeTruthy();
    snapshot = await request(messagesPath, 200);
    expect(snapshot.proposals).toHaveLength(1);
    expect(snapshot.proposals[0]).toMatchObject({ id: reply.proposalId, status: "pending", objective: instruction, tasks: [{ agentId: worker.id, key: "t1" }] });
    expect(snapshot.missions).toEqual([]);
    expect(await request<Mission[]>(`${root}/missions`, 200)).toEqual([]);
    expect(complete).toHaveBeenCalledTimes(2);

    const proposalPath = `/api/proposals/${reply.proposalId}`;
    await request(proposalPath, 400, "PUT", { tasks: [{ key: "t1", agentId: coordinator.id, description: "Invalide" }] });
    const edited = await request<Proposal>(proposalPath, 200, "PUT", { tasks: [{ key: "t1", agentId: worker.id, description: "Réaliser le travail modifié", dependsOn: [] }] });
    expect(edited.tasks[0].description).toBe("Réaliser le travail modifié");
    const approved = await request<Proposal>(`/api/proposals/${reply.proposalId}/approve`, 202, "POST", {});
    expect(approved).toMatchObject({ id: reply.proposalId, status: "approved", missionId: expect.any(String) });
    await request(proposalPath, 409, "PUT", { tasks: edited.tasks });
    const missionPath = `${root}/missions/${approved.missionId}`;
    let mission: Mission | undefined;
    await vi.waitFor(async () => {
      mission = await request<Mission>(missionPath, 200);
      expect(mission.status).toBe("completed");
    }, { timeout: 5000, interval: 25 });
    expect(mission).toMatchObject({
      id: approved.missionId, workspaceId: workspace.id, coordinatorId: coordinator.id,
      objective: instruction, status: "completed", result: finalResult,
      consumption: { toolCalls: 0 },
      tasks: [{ key: "t1", agentId: worker.id, description: "Réaliser le travail modifié", status: "completed", attempts: 1, result: taskResult }],
    });
    expect(complete).toHaveBeenCalledTimes(4);
    const events = await request<Array<{ type: string }>>("/api/events?limit=500", 200);
    expect(events.some((event) => event.type === "tool.started")).toBe(false);
    const savedSnapshot = await request<Conversation & { proposals: Proposal[]; missions: Mission[] }>(messagesPath, 200);
    expect(savedSnapshot.messages.map(({ author, content }) => ({ author, content }))).toEqual([
      { author: "user", content: question },
      { author: "assistant", content: "Tout va bien." },
      { author: "user", content: instruction },
      { author: "assistant", content: "Voici la proposition." },
    ]);
    expect(savedSnapshot.proposals[0]).toMatchObject({ id: reply.proposalId, status: "approved", missionId: approved.missionId });
    expect(savedSnapshot.missions).toEqual([mission]);

    await stop();
    await start();

    expect(await request(`${root}`, 200)).toEqual(workspace);
    const chart = await request<{ units: unknown[]; agents: unknown[] }>(`${root}/chart`, 200);
    expect(chart.units).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: organization.id, kind: "organization", parentId: null }),
      expect.objectContaining({ id: department.id, kind: "department", parentId: organization.id }),
      expect.objectContaining({ id: team.id, kind: "team", parentId: department.id }),
    ]));
    expect(chart.agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: coordinator.id, teamId: team.id, role: "coordinateur" }),
      expect.objectContaining({ agentId: worker.id, teamId: team.id, role: "développeur" }),
    ]));
    expect(await request<Array<{ id: string; name: string }>>("/api/agents", 200)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: coordinator.id, name: "Coordinateur" }),
      expect.objectContaining({ id: worker.id, name: "Développeur" }),
    ]));
    expect(await request(missionPath, 200)).toEqual(mission);
    expect(await request<Mission[]>(`${root}/missions`, 200)).toEqual([mission]);
    expect(await request(messagesPath, 200)).toEqual(savedSnapshot);
    expect(await request<Message>(messagesPath, 201, "POST", { content: question, key: "question-2" })).toMatchObject({ content: "Tout va bien." });
    expect(complete).toHaveBeenCalledTimes(5);
  }, 15000);
});