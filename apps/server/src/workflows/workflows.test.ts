import type { AddressInfo } from "node:net";
import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";
import { parseWorkflow, WorkflowService } from "./workflows.js";

let store: SqliteRunStore | undefined;
let missions: MissionService | undefined;
afterEach(() => {
  missions?.shutdown();
  store?.close();
  missions = undefined;
  store = undefined;
});

const definition = {
  name: "Veille",
  inputs: ["sujet"],
  steps: [
    { key: "analyse", agentId: "dev", description: "Analyse {{sujet}}" },
    { key: "alerte", agentId: "dev", description: "Alerte", dependsOn: ["analyse"],
      condition: { step: "analyse", contains: "URGENT" } },
    { key: "suite", agentId: "dev", description: "Suite", dependsOn: ["alerte"] },
    { key: "publie", agentId: "dev", description: "Publie", dependsOn: ["analyse"], requiresApproval: true },
  ],
};

function setup() {
  store = new SqliteRunStore();
  const prompts: string[] = [];
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ history }) => {
      const prompt = String(history[0]?.content);
      prompts.push(prompt);
      const content = prompt.includes("Tâche : Échec") ? "BLOQUÉ : impossible"
        : prompt.includes("Analyse incendie") ? "URGENT" : "calme";
      return { choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  const service = new MissionService(store, runtime);
  missions = service;
  const workflows = new WorkflowService(store, service);
  const saved = workflows.save(workspaceId, definition);
  const run = async (sujet: string) => {
    const { id } = workflows.run(workspaceId, saved.id, { coordinatorId: "ceo", inputs: { sujet } });
    await service.wait(id);
    return service.get(workspaceId, id);
  };
  const statuses = (id: string) => service.get(workspaceId, id).tasks.map((t) => t.status);
  return { store, runtime, organization, missions: service, workflows, saved, workspaceId, prompts, run, statuses };
}

describe("workflows", () => {
  it("se relance avec d'autres entrées, applique les conditions et attend la validation", async () => {
    const t = setup();
    const calm = await t.run("météo");
    expect(calm.status).toBe("paused");
    expect(t.statuses(calm.id)).toEqual(["completed", "skipped", "skipped", "pending"]);
    expect(calm.budget.maxReplans).toBe(0);
    expect(t.prompts.some((p) => p.includes("Tâche : Publie"))).toBe(false);
    expect(() => t.missions.resume(t.workspaceId, calm.id)).toThrow("approve");
    t.missions.resume(t.workspaceId, calm.id, { approve: true });
    await t.missions.wait(calm.id);
    expect(t.missions.get(t.workspaceId, calm.id).status).toBe("completed");
    const urgent = await t.run("incendie");
    expect(t.statuses(urgent.id)).toEqual(["completed", "completed", "completed", "pending"]);
    t.missions.resume(t.workspaceId, urgent.id, { approve: false });
    expect(t.missions.get(t.workspaceId, urgent.id).status).toBe("cancelled");
  });

  it("préserve la validation au redémarrage et n'exécute pas la première étape refusée", async () => {
    const t = setup();
    const gate = t.workflows.save(t.workspaceId, { name: "Validation", steps: [
      { key: "gate", agentId: "dev", description: "Publie", requiresApproval: true },
    ] });
    const rejected = t.workflows.run(t.workspaceId, gate.id, { coordinatorId: "ceo" });
    expect(rejected.status).toBe("paused");
    expect(t.missions.resume(t.workspaceId, rejected.id, { approve: false }).status).toBe("cancelled");
    await t.missions.wait(rejected.id);
    expect(t.prompts).toEqual([]);
    const pending = t.workflows.run(t.workspaceId, gate.id, { coordinatorId: "ceo" });
    await t.missions.wait(pending.id);
    t.missions.shutdown();
    const restored = new MissionService(t.store, t.runtime);
    missions = restored;
    expect(() => restored.resume(t.workspaceId, pending.id)).toThrow("approve");
    restored.resume(t.workspaceId, pending.id, { approve: true });
    await restored.wait(pending.id);
    expect(restored.get(t.workspaceId, pending.id).status).toBe("completed");
  });

  it("duplique, modifie et isole les workflows", () => {
    const t = setup();
    const copy = t.workflows.duplicate(t.workspaceId, t.saved.id);
    expect(copy.name).toBe("Veille (copie)");
    expect(t.workflows.list(t.workspaceId)).toHaveLength(2);
    const other = t.organization.createWorkspace("Autre");
    expect(() => t.workflows.get(other.id, t.saved.id)).toThrow("introuvable");
    expect(() => t.workflows.delete(other.id, t.saved.id)).toThrow("introuvable");
    expect(t.workflows.save(t.workspaceId, { ...definition, name: "Changé" }, copy.id).name).toBe("Changé");
    t.workflows.delete(t.workspaceId, copy.id);
    expect(t.workflows.list(t.workspaceId)).toHaveLength(1);
    expect(() => t.workflows.run(t.workspaceId, t.saved.id, { coordinatorId: "ceo" })).toThrow("inputs.sujet");
    expect(() => t.workflows.run(t.workspaceId, t.saved.id, { coordinatorId: "ceo", inputs: null })).toThrow("inputs.sujet");
    expect(() => t.workflows.run(t.workspaceId, t.saved.id, { coordinatorId: "ceo", inputs: { sujet: "x" }, budget: "invalide" })).toThrow("Budget");
  });

  it("refuse graphes invalides, approbations ambiguës et agents absents", () => {
    const t = setup();
    const step = { key: "a", agentId: "dev", description: "d" };
    for (const steps of [
      [null], [{ ...step, dependsOn: ["a"] }], [step, step],
      [{ ...step, description: "{{z}}" }], [{ ...step, requiresApproval: "true" }],
      [step, { ...step, key: "b", dependsOn: ["a"], condition: { step: "a", contains: "x", notContains: "y" } }],
    ]) expect(() => parseWorkflow({ name: "x", steps })).toThrow();
    expect(() => t.workflows.save(t.workspaceId, { name: "x", steps: [{ ...step, agentId: "absent" }] })).toThrow("agent absent");
  });

  it("applique notContains sans contourner les échecs de dépendances", async () => {
    const t = setup();
    const workflow = t.workflows.save(t.workspaceId, { name: "condition", steps: [
      { key: "a", agentId: "dev", description: "Analyse incendie" },
      { key: "b", agentId: "dev", description: "Sans urgence", dependsOn: ["a"], condition: { step: "a", notContains: "urgent" } },
      { key: "c", agentId: "dev", description: "Avec urgence", dependsOn: ["a"], condition: { step: "a", notContains: "autre" } },
    ] });
    const started = t.workflows.run(t.workspaceId, workflow.id, { coordinatorId: "ceo", budget: { maxReplans: 3 } });
    await t.missions.wait(started.id);
    const result = t.missions.get(t.workspaceId, started.id);
    expect(result.status).toBe("completed");
    expect(result.tasks.map((task) => task.status)).toEqual(["completed", "skipped", "completed"]);
    expect(result.budget.maxReplans).toBe(0);
  });

  it("ne confond pas dépendance échouée et branche ignorée", async () => {
    const t = setup();
    const workflow = t.workflows.save(t.workspaceId, { name: "échec", steps: [
      { key: "a", agentId: "dev", description: "Analyse incendie" },
      { key: "b", agentId: "dev", description: "Ignorée", dependsOn: ["a"], condition: { step: "a", notContains: "urgent" } },
      { key: "c", agentId: "dev", description: "Échec" },
      { key: "d", agentId: "dev", description: "Dépend des deux", dependsOn: ["b", "c"] },
    ] });
    const started = t.workflows.run(t.workspaceId, workflow.id, { coordinatorId: "ceo" });
    await t.missions.wait(started.id);
    const result = t.missions.get(t.workspaceId, started.id);
    expect(result.status).toBe("partial");
    expect(result.tasks[1].notNeeded).toBe(true);
    expect(result.tasks[2].status).toBe("failed");
    expect(result.tasks[3]).toMatchObject({ status: "skipped", error: "Une tâche requise a échoué." });
    expect(result.tasks[3].notNeeded).toBeUndefined();
  });

  it("expose les opérations HTTP et le cycle de validation d'une mission", async () => {
    const t = setup();
    const server = createMonitoringServer(t.runtime, { store: t.store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/${t.workspaceId}`;
    const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await fetch(`${base}/workflows`, { method: "POST", body: "{}" })).status).toBe(415);
      const created = await fetch(`${base}/workflows`, json(definition));
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      expect((await fetch(`${base}/workflows/${id}`, json(definition, "PUT"))).status).toBe(200);
      expect((await fetch(`${base}/workflows/${id}/duplicate`, json({}))).status).toBe(201);
      const run = await fetch(`${base}/workflows/${id}/run`, json({ coordinatorId: "ceo", inputs: { sujet: "météo" } }));
      expect(run.status).toBe(202);
      const mission = await run.json() as { id: string };
      await vi.waitFor(async () => {
        const status = await (await fetch(`${base}/missions/${mission.id}`)).json() as { status: string };
        expect(status.status).toBe("paused");
      });
      expect((await fetch(`${base}/missions/${mission.id}/resume`, json({}))).status).toBe(409);
      expect((await fetch(`${base}/missions/${mission.id}/resume`, json({ approve: true }))).status).toBe(202);
      await vi.waitFor(async () => {
        const status = await (await fetch(`${base}/missions/${mission.id}`)).json() as { status: string };
        expect(status.status).toBe("completed");
      });
      expect((await fetch(`${base}/workflows/${id}`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${base}/workflows/${id}`)).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});