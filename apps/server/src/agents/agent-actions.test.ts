import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("actions HTTP des agents", () => {
  let server: Server;
  let store: SqliteRunStore;
  let runtime: MonitoringRuntime;
  let base: string;
  let workspaceId: string;
  let targetId: string;
  let teamId: string;
  const agentId = "agent-test";
  const complete = vi.fn<AgentModelProvider["complete"]>();
  const request = (path: string, method = "GET", body?: unknown) => fetch(`${base}${path}`, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

  beforeEach(async () => {
    store = new SqliteRunStore();
    const org = new OrganizationService(store.connection);
    workspaceId = org.createWorkspace("Source").id;
    targetId = org.createWorkspace("Cible").id;
    const root = String(org.createUnit(workspaceId, { kind: "organization", name: "O" }).id);
    const department = String(org.createUnit(workspaceId, { kind: "department", name: "D", parentId: root }).id);
    teamId = String(org.createUnit(workspaceId, { kind: "team", name: "T", parentId: department }).id);
    store.saveAgent({ id: agentId, name: "Analyste", instructions: "Instructions", model: "m", provider: "openai", tools: ["current_time"] });
    org.saveProfile(workspaceId, agentId, { teamId, role: "Dev", specialty: "Web", personality: "Calme" });
    org.updateUnit(workspaceId, teamId, { leadAgentId: agentId });
    store.connection.prepare("INSERT INTO tool_policies VALUES (?, ?, ?, ?)").run(agentId, "current_time", "allow", "2027-01-01");
    store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)").run(`agent-skills:${agentId}`, JSON.stringify(["skill-1"]));
    complete.mockReset().mockResolvedValue({ choices: [{ message: { role: "assistant", content: "Terminé" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } as never);
    runtime = new MonitoringRuntime({ name: "fake", complete });
    server = createMonitoringServer(runtime, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    store.close();
  });

  it("duplique les données et enregistre la copie dans le runtime", async () => {
    const response = await request(`/api/agents/${agentId}/duplicate`, "POST", {});
    expect(response.status).toBe(201);
    const { id } = await response.json() as { id: string };
    expect(id).not.toBe(agentId);
    expect(store.listAgents().find((item) => item.id === id)).toMatchObject({ name: "Analyste (copie)", instructions: "Instructions", tools: ["current_time"] });
    expect(store.connection.prepare("SELECT workspace_id, team_id, role, specialty, personality FROM agent_profiles WHERE agent_id = ?").get(id)).toMatchObject({ workspace_id: workspaceId, team_id: teamId, role: "Dev", specialty: "Web", personality: "Calme" });
    expect(store.connection.prepare("SELECT decision FROM tool_policies WHERE agent_id = ? AND tool_name = ?").get(id, "current_time")).toMatchObject({ decision: "allow" });
    expect(store.connection.prepare("SELECT data FROM settings WHERE id = ?").get(`agent-skills:${id}`)).toMatchObject({ data: JSON.stringify(["skill-1"]) });
    expect(runtime.getAgent(id)?.agent.name).toBe("Analyste (copie)");
    expect(runtime.getAgent(id)?.agent.functions.map((tool) => tool.name)).toContain("current_time");
  });

  it("déplace le profil, retire le responsable et refuse les entrées invalides", async () => {
    expect((await request("/api/agents/inconnu/duplicate", "POST", {})).status).toBe(404);
    expect((await request(`/api/agents/${agentId}/move`, "POST", {})).status).toBe(400);
    expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId: "absent" })).status).toBe(404);
    expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId })).status).toBe(200);
    expect(store.connection.prepare("SELECT team_id FROM agent_profiles WHERE agent_id = ?").get(agentId)).toMatchObject({ team_id: teamId });
    expect(store.connection.prepare("SELECT lead_agent_id FROM org_units WHERE id = ?").get(teamId)).toMatchObject({ lead_agent_id: agentId });
    expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId: targetId })).status).toBe(200);
    expect(store.connection.prepare("SELECT workspace_id, team_id, role, specialty FROM agent_profiles WHERE agent_id = ?").get(agentId)).toMatchObject({ workspace_id: targetId, team_id: null, role: "Dev", specialty: "Web" });
    expect(store.connection.prepare("SELECT lead_agent_id FROM org_units WHERE id = ?").get(teamId)).toMatchObject({ lead_agent_id: null });
  });

  it("annule intégralement une duplication ou un déplacement qui échoue", async () => {
    store.connection.exec(`CREATE TRIGGER reject_copy BEFORE INSERT ON agent_profiles WHEN NEW.agent_id <> '${agentId}' BEGIN SELECT RAISE(ABORT, 'copy failed'); END;`);
    expect((await request(`/api/agents/${agentId}/duplicate`, "POST", {})).status).toBe(500);
    expect(store.listAgents()).toHaveLength(1);
    store.connection.exec("DROP TRIGGER reject_copy");
    store.connection.exec("CREATE TRIGGER reject_move BEFORE UPDATE OF workspace_id ON agent_profiles BEGIN SELECT RAISE(ABORT, 'move failed'); END;");
    expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId: targetId })).status).toBe(500);
    expect(store.connection.prepare("SELECT lead_agent_id FROM org_units WHERE id = ?").get(teamId)).toMatchObject({ lead_agent_id: agentId });
    expect(store.connection.prepare("SELECT workspace_id, team_id FROM agent_profiles WHERE agent_id = ?").get(agentId)).toMatchObject({ workspace_id: workspaceId, team_id: teamId });
  });

  it("refuse le déplacement pendant un run et une approbation en attente", async () => {
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    complete.mockImplementationOnce(async () => { entered(); await waiting; return { choices: [{ message: { role: "assistant", content: "Terminé" } }] } as never; });
    const run = await request("/api/runs", "POST", { agentId, prompt: "Tester" });
    const { runId } = await run.json() as { runId: string };
    try {
      await started;
      expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId: targetId })).status).toBe(409);
    } finally { release(); }
    await vi.waitFor(async () => expect((await (await request(`/api/runs/${runId}`)).json() as { status: string }).status).toBe("completed"));
    store.connection.prepare("INSERT INTO approval_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("approval", runId, agentId, "call", "current_time", "{}", "{}", "pending", "2027-01-01", "2099-01-01", null);
    expect((await request(`/api/agents/${agentId}/move`, "POST", { workspaceId: targetId })).status).toBe(409);
    expect(store.connection.prepare("SELECT lead_agent_id FROM org_units WHERE id = ?").get(teamId)).toMatchObject({ lead_agent_id: agentId });
  });
});