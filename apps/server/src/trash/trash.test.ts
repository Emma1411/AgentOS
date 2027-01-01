import type { AddressInfo } from "node:net";
import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { describe, expect, it, vi } from "vitest";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";
import { listTrash, trashAgent } from "./trash.js";

describe("corbeille", () => {
  it("restaure les agents et skills avec leurs affectations, outils et personas", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({ name: "fake", complete: async () => { throw new Error("unused"); } } as AgentModelProvider);
    const org = new OrganizationService(store.connection);
    const workspace = org.createWorkspace("A");
    const organization = org.createUnit(workspace.id, { kind: "organization", name: "O" });
    const department = org.createUnit(workspace.id, { kind: "department", name: "D", parentId: organization.id });
    const team = org.createUnit(workspace.id, { kind: "team", name: "T", parentId: department.id });
    store.saveAgent({ id: "alice", name: "Alice", instructions: "base", model: "m", tools: ["current_time"] });
    runtime.registerAgent("alice", new Agent({ name: "Alice", instructions: "base" }));
    org.saveProfile(workspace.id, "alice", { role: "Lead", teamId: team.id });
    org.updateUnit(workspace.id, String(team.id), { leadAgentId: "alice" });
    const server = createMonitoringServer(runtime, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const call = (path: string, method = "GET", body?: object) => fetch(base + path, {
      method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    try {
      const skill = await (await call("/templates", "POST", { kind: "skill", name: "Sources", instructions: "Citer." })).json() as { id: string };
      expect((await call("/agents/alice/skills", "PUT", { skills: [skill.id] })).status).toBe(200);
      expect((await call(`/templates/${skill.id}`, "PUT", { name: "Sources fiables", instructions: "Vérifier." })).status).toBe(200);
      expect((runtime.getAgent("alice")!.agent as { persona?: string }).persona).toContain("Vérifier.");
      expect((await call(`/templates/${skill.id}`, "DELETE")).status).toBe(204);
      expect(await (await call("/agents/alice/skills")).json()).toEqual({ skills: [] });
      expect(await (await call("/trash")).json()).toEqual([expect.objectContaining({ id: skill.id, kind: "skill", name: "Sources fiables" })]);
      expect((await call(`/trash/${skill.id}/restore`, "POST")).status).toBe(200);
      expect(await (await call("/agents/alice/skills")).json()).toEqual({ skills: [skill.id] });
      expect((runtime.getAgent("alice")!.agent as { persona?: string }).persona).toContain("Vérifier.");
      expect((await call(`/templates/${skill.id}`, "PUT", { instructions: " " })).status).toBe(400);
      expect((await call("/agents/alice", "DELETE")).status).toBe(204);
      expect(runtime.getAgent("alice")).toBeUndefined();
      expect(org.getUnit(workspace.id, String(team.id)).leadAgentId).toBeNull();
      expect((await call("/trash/alice/restore", "POST")).status).toBe(200);
      expect(org.getUnit(workspace.id, String(team.id)).leadAgentId).toBe("alice");
      expect(await (await call("/agents/alice/skills")).json()).toEqual({ skills: [skill.id] });
      expect((runtime.getAgent("alice")!.agent as { persona?: string }).persona).toContain("Vérifier.");
      expect((await (await call("/agents/alice/tools")).json())).toEqual({ tools: ["current_time"] });
      expect((await call("/trash/alice/restore", "POST")).status).toBe(404);
      expect(await (await call("/trash")).json()).toEqual([]);
      expect((await call(`/templates/${skill.id}`, "DELETE")).status).toBe(204);
      expect((await call(`/trash/${skill.id}`, "DELETE")).status).toBe(204);
      expect((await call(`/trash/${skill.id}/restore`, "POST")).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });

  it("refuse une restauration conflictuelle sans effacer la corbeille", async () => {
    const store = new SqliteRunStore();
    const server = createMonitoringServer(undefined, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      const created = await fetch(`${base}/templates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "skill", name: "S", instructions: "x" }) });
      const skill = await created.json() as { id: string };
      await fetch(`${base}/templates/${skill.id}`, { method: "DELETE" });
      store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)").run(`template:${skill.id}`, JSON.stringify({ ...skill, kind: "skill", name: "Autre", instructions: "y" }));
      expect((await fetch(`${base}/trash/${skill.id}/restore`, { method: "POST" })).status).toBe(409);
      expect(listTrash(store)).toHaveLength(1);
      expect(JSON.parse(String(store.connection.prepare("SELECT data FROM settings WHERE id = ?").get(`template:${skill.id}`)!.data))).toMatchObject({ name: "Autre" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });

  it("préserve les limites de taille lors d'une modification ou restauration", async () => {
    const store = new SqliteRunStore();
    store.saveAgent({ id: "alice", name: "Alice", instructions: "x", model: "m" });
    const server = createMonitoringServer(undefined, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const call = (path: string, method: string, body?: object) => fetch(base + path, {
      method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    try {
      const skills: string[] = [];
      for (let i = 0; i < 5; i++) {
        const response = await call("/templates", "POST", { kind: "skill", name: `S${i}`, instructions: "x".repeat(15_000) });
        skills.push(((await response.json()) as { id: string }).id);
      }
      expect((await call("/agents/alice/skills", "PUT", { skills: skills.slice(0, 4) })).status).toBe(200);
      expect((await call(`/templates/${skills[0]}`, "PUT", { instructions: "x".repeat(15_001) })).status).toBe(400);
      expect((await call(`/templates/${skills[0]}`, "DELETE")).status).toBe(204);
      expect((await call("/agents/alice/skills", "PUT", { skills: skills.slice(1) })).status).toBe(200);
      expect((await call(`/trash/${skills[0]}/restore`, "POST")).status).toBe(409);
      expect(listTrash(store).map((item) => item.id)).toContain(skills[0]);
      expect((await (await fetch(`${base}/agents/alice/skills`)).json())).toEqual({ skills: skills.slice(1) });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });

  it("restaure un agent sans profil ni versions si son workspace a disparu", async () => {
    const store = new SqliteRunStore();
    const org = new OrganizationService(store.connection);
    const { id } = org.createWorkspace("A");
    store.saveAgent({ id: "alice", name: "Alice", instructions: "x", model: "m" });
    org.saveProfile(id, "alice", { role: "Dev" });
    store.connection.prepare("INSERT INTO agent_versions (id, workspace_id, agent_id, data) VALUES (?, ?, ?, ?)").run("v1", id, "alice", "{}");
    const server = createMonitoringServer(undefined, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      expect((await fetch(`${base}/agents/alice`, { method: "DELETE" })).status).toBe(204);
      org.deleteWorkspace(id);
      expect((await fetch(`${base}/trash/alice/restore`, { method: "POST" })).status).toBe(200);
      expect(store.listAgents()).toEqual([expect.objectContaining({ id: "alice" })]);
      expect(store.connection.prepare("SELECT * FROM agent_profiles WHERE agent_id = ?").get("alice")).toBeUndefined();
      expect(store.connection.prepare("SELECT * FROM agent_versions WHERE agent_id = ?").get("alice")).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });

  it("purge les éléments expirés et préserve les éléments récents", () => {
    const store = new SqliteRunStore();
    try {
      store.saveAgent({ id: "a", name: "Alice", instructions: "x", model: "m" });
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      trashAgent(store, "a", "Alice");
      vi.setSystemTime(new Date("2026-01-30T00:00:00Z"));
      expect(listTrash(store)).toHaveLength(1);
      vi.setSystemTime(new Date("2026-02-01T00:00:00Z"));
      expect(listTrash(store)).toEqual([]);
      expect(store.connection.prepare("SELECT id FROM settings WHERE id = 'trash:a'").get()).toBeUndefined();
    } finally {
      vi.useRealTimers();
      store.close();
    }
  });
});