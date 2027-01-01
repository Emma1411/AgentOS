import type { AddressInfo } from "node:net";
import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { describe, expect, it } from "vitest";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("API planification et bibliothèque", () => {
  it("gère les modèles, compétences, missions et planifications", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({ name: "fake", complete: async () => { throw new Error("unused"); } } as AgentModelProvider);
    const organization = new OrganizationService(store.connection);
    const { id: workspaceId } = organization.createWorkspace("A");
    store.saveAgent({ id: "ceo", name: "ceo", instructions: "base", model: "m" });
    runtime.registerAgent("ceo", new Agent({ name: "ceo", instructions: "base" }));
    organization.saveProfile(workspaceId, "ceo", { role: "ceo" });
    const server = createMonitoringServer(runtime, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = (method: string, value: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
    try {
      expect((await fetch(`${base}/api/templates`, { method: "POST", body: "{}" })).status).toBe(415);
      expect((await fetch(`${base}/api/templates`, json("POST", { kind: "skill", name: "bad" }))).status).toBe(400);
      expect((await fetch(`${base}/api/templates`, json("POST", { kind: "skill", name: "longue", instructions: "é".repeat(20_000) }))).status).toBe(201);
      const skill = await (await fetch(`${base}/api/templates`, json("POST", { kind: "skill", name: "sources", instructions: "Citer." }))).json() as { id: string };
      expect((await fetch(`${base}/api/agents/ceo/skills`, json("PUT", { skills: [skill.id] }))).status).toBe(200);
      expect(await (await fetch(`${base}/api/agents/ceo/skills`)).json()).toEqual({ skills: [skill.id] });
      expect((runtime.getAgent("ceo")!.agent as { persona?: string }).persona).toContain("Citer.");
      const template = await (await fetch(`${base}/api/templates`, json("POST", { kind: "mission", name: "n", objective: "Bonjour {{sujet}}" }))).json() as { id: string };
      const made = await fetch(`${base}/api/templates/${template.id}/mission`, json("POST", { workspaceId, coordinatorId: "ceo", inputs: { sujet: "Monde" } }));
      expect(made.status).toBe(201);
      expect(await made.json()).toMatchObject({ status: "draft", objective: "Bonjour Monde" });
      expect(await (await fetch(`${base}/api/templates?kind=skill`)).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: skill.id })]));
      const schedules = `${base}/api/workspaces/${workspaceId}/schedules`;
      const created = await fetch(schedules, json("POST", { name: "n", trigger: { type: "interval", minutes: 5 }, target: { type: "mission", objective: "test", coordinatorId: "ceo" } }));
      expect(created.status).toBe(201);
      const schedule = await created.json() as { id: string };
      expect(await (await fetch(schedules)).json()).toMatchObject([{ id: schedule.id, enabled: true }]);
      expect((await fetch(`${schedules}/${schedule.id}`, json("PATCH", { enabled: false }))).status).toBe(200);
      expect((await fetch(`${schedules}/${schedule.id}`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${schedules}/${schedule.id}`, { method: "DELETE" })).status).toBe(404);
      expect((await fetch(`${base}/api/templates/${skill.id}`, { method: "DELETE" })).status).toBe(204);
      expect(await (await fetch(`${base}/api/agents/ceo/skills`)).json()).toEqual({ skills: [] });
      expect((runtime.getAgent("ceo")!.agent as { persona?: string }).persona).not.toContain("Citer.");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });
});