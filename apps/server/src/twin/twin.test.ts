import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { ChatService } from "../chat/chat.js";
import { CollectiveService } from "../collective/collective.js";
import { MissionService } from "../missions/missions.js";
import { MonitoringService } from "../monitoring/monitoring.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { TwinService } from "./twin.js";

let store: SqliteRunStore;
afterEach(() => store.close());

function setup() {
  store = new SqliteRunStore();
  const usedAgents: string[] = [];
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ agent, history }) => {
      usedAgents.push(agent.name);
      const prompt = String(history[0]?.content);
      let content = "Réponse Twin.";
      if (prompt.startsWith("Classe")) {
        content = JSON.stringify({
          type: "instruction", reply: "Plan proposé, en attente d'approbation humaine.",
          tasks: [{ key: "t1", agentId: "dev", description: "Réaliser la tâche", dependsOn: [] }],
        });
      }
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("Workspace A");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  const missions = new MissionService(store, runtime);
  const chat = new ChatService(store, runtime, missions);
  const monitoring = new MonitoringService(store, runtime, missions);
  const collective = new CollectiveService(store, runtime, missions);
  const twin = new TwinService(store, runtime, missions, chat, monitoring, collective);
  return { twin, missions, chat, workspaceId, usedAgents };
}

describe("digital twin", () => {
  it("stores explicit personal memories and goals", () => {
    const { twin } = setup();
    expect(twin.addMemory("Préférer les résumés courts").content).toBe("Préférer les résumés courts");
    expect(twin.addGoal("Réduire le temps de livraison").content).toBe("Réduire le temps de livraison");
    expect(twin.memories()).toHaveLength(1);
    expect(twin.goals()).toHaveLength(1);
  });

  it("prepares a pending proposal without starting a mission and requires access to propose", async () => {
    const { twin, missions, chat, workspaceId } = setup();
    twin.setAccess(workspaceId, "propose");
    const proposed = await twin.propose(workspaceId, "fais l'API", "twin-request-1");
    expect(proposed.message.proposalId).toBeTruthy();
    expect(missions.list(workspaceId)).toEqual([]);
    const conversationId = String(store.connection.prepare(
      "SELECT id FROM conversations WHERE workspace_id = ?",
    ).get(workspaceId)?.id);
    expect(chat.proposals(conversationId)).toHaveLength(1);

    twin.revoke(workspaceId);
    await expect(twin.propose(workspaceId, "une autre tâche")).rejects.toMatchObject({ status: 403 });
    expect(() => chat.approve(proposed.message.proposalId!)).toThrow(/révoqué/i);
    expect(missions.list(workspaceId)).toEqual([]);
  });

  it("hides workspace history and data access after revocation", async () => {
    const { twin, workspaceId } = setup();
    twin.setAccess(workspaceId, "read");
    const result = await twin.ask(workspaceId, "Résume ce workspace.");
    expect(result.answer).toBe("Réponse Twin.");
    expect(twin.history()).toHaveLength(1);
    twin.revoke(workspaceId);
    expect(twin.history()).toEqual([]);
    await expect(twin.ask(workspaceId, "Lis ses données.")).rejects.toMatchObject({ status: 403 });
  });

  it("uses the selected Twin agent when it belongs to the workspace", async () => {
    const { twin, workspaceId, usedAgents } = setup();
    twin.setAccess(workspaceId, "read");
    store.connection.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES ('twin', ?)")
      .run(JSON.stringify({ agentId: "dev" }));

    await twin.ask(workspaceId, "Résume ce workspace.");
    expect(usedAgents).toEqual(["dev"]);
  });
});
