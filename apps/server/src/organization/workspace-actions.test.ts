import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OrganizationService } from "./organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("actions des workspaces", () => {
  let server: Server;
  let store: SqliteRunStore;
  let service: OrganizationService;
  let runtime: MonitoringRuntime;
  let base: string;
  let workspaceId: string;
  let teamId: string;
  const request = (path: string, method = "GET") => fetch(`${base}${path}`, { method });

  beforeEach(async () => {
    store = new SqliteRunStore();
    service = new OrganizationService(store.connection);
    workspaceId = service.createWorkspace("Source").id;
    const root = String(service.createUnit(workspaceId, { kind: "organization", name: "Organisation" }).id);
    const department = String(service.createUnit(workspaceId, { kind: "department", name: "Produit", parentId: root }).id);
    teamId = String(service.createUnit(workspaceId, { kind: "team", name: "Équipe", parentId: department }).id);
    store.saveAgent({ id: "alice", name: "Alice", instructions: "Instructions", model: "m", tools: ["current_time"] });
    service.saveProfile(workspaceId, "alice", { teamId, role: "Lead", specialty: "Web", personality: "Calme" });
    service.updateUnit(workspaceId, teamId, { leadAgentId: "alice" });
    store.connection.prepare("INSERT INTO tool_policies VALUES (?, ?, ?, ?)").run("alice", "current_time", "allow", "2027-01-01");
    store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)").run("agent-skills:alice", JSON.stringify(["skill-1"]));
    const provider: AgentModelProvider = { name: "fake", complete: async () => ({ choices: [{ message: { role: "assistant", content: "ok" } }] }) as never };
    runtime = new MonitoringRuntime(provider);
    server = createMonitoringServer(runtime, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    store.close();
  });

  it("duplique hiérarchie, responsables, agents et permissions sans copier les données de travail", async () => {
    const response = await request(`/${workspaceId}/duplicate`, "POST");
    expect(response.status).toBe(201);
    const { id } = await response.json() as { id: string };
    expect(id).not.toBe(workspaceId);
    expect(service.getWorkspace(id).name).toBe("Source (copie)");
    const units = store.connection.prepare("SELECT id, kind, parent_id, lead_agent_id FROM org_units WHERE workspace_id = ?").all(id);
    expect(units).toHaveLength(3);
    const org = units.find((unit) => unit.kind === "organization")!;
    const department = units.find((unit) => unit.kind === "department")!;
    const team = units.find((unit) => unit.kind === "team")!;
    expect(department.parent_id).toBe(org.id);
    expect(team.parent_id).toBe(department.id);
    const profile = store.connection.prepare("SELECT agent_id, team_id, role, specialty FROM agent_profiles WHERE workspace_id = ?").get(id)!;
    expect(profile).toMatchObject({ team_id: team.id, role: "Lead", specialty: "Web" });
    expect(profile.agent_id).not.toBe("alice");
    expect(team.lead_agent_id).toBe(profile.agent_id);
    expect(store.connection.prepare("SELECT decision FROM tool_policies WHERE agent_id = ?").get(profile.agent_id as string)).toMatchObject({ decision: "allow" });
    expect(store.connection.prepare("SELECT data FROM settings WHERE id = ?").get(`agent-skills:${profile.agent_id}`)).toMatchObject({ data: '["skill-1"]' });
    expect(runtime.getAgent(String(profile.agent_id))?.agent.functions.map((tool) => tool.name)).toContain("current_time");
    expect(store.connection.prepare("SELECT * FROM missions WHERE workspace_id = ?").all(id)).toEqual([]);
  });

  it("archive sans effacer et restaure même le dernier workspace", async () => {
    expect(await (await fetch(`${base.replace('/workspaces', '')}/archived-workspaces`)).json()).toEqual([]);
    expect((await request("/missing/archive", "POST")).status).toBe(404);
    expect((await request(`/${workspaceId}/archive`, "POST")).status).toBe(200);
    expect(await (await request("")).json()).toEqual([]);
    expect(await (await fetch(`${base.replace('/workspaces', '')}/archived-workspaces`)).json()).toEqual([{ id: workspaceId, name: "Source" }]);
    expect(service.getWorkspace(workspaceId).name).toBe("Source");
    expect(store.connection.prepare("SELECT * FROM org_units WHERE workspace_id = ?").all(workspaceId)).toHaveLength(3);
    expect((await request(`/${workspaceId}/unarchive`, "POST")).status).toBe(200);
    expect(await (await request("")).json()).toEqual([expect.objectContaining({ id: workspaceId })]);
    expect(await (await fetch(`${base.replace('/workspaces', '')}/archived-workspaces`)).json()).toEqual([]);
  });

  it("annule toute duplication en cas d’erreur SQL", async () => {
    store.connection.exec("CREATE TRIGGER reject_copy BEFORE INSERT ON agent_profiles BEGIN SELECT RAISE(ABORT, 'copy failed'); END;");
    expect((await request(`/${workspaceId}/duplicate`, "POST")).status).toBe(500);
    expect(service.listWorkspaces()).toHaveLength(1);
    expect(store.listAgents()).toHaveLength(1);
  });
});