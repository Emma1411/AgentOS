import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { CollectiveService } from "./collective.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";

let store: SqliteRunStore;
afterEach(() => store.close());

function setup(failing?: string) {
  store = new SqliteRunStore();
  const prompts: Array<[string, string]> = [];
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ agent, history }) => {
      if (agent.name === failing) throw new Error("panne");
      const prompt = String(history[0]?.content);
      prompts.push([agent.name, prompt]);
      const content = prompt.startsWith("Synthétise")
        ? '{"answer":"oui","disagreements":["coût"]}'
        : `avis de ${agent.name}`;
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  for (const name of ["a", "b", "c"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  const service = new CollectiveService(store, runtime, new MissionService(store, runtime));
  return { service, organization, workspaceId, prompts };
}

const input = { question: "On migre ?", participantIds: ["a", "b"], synthesizerId: "c" };

describe("intelligence collective", () => {
  it("garde les propositions indépendantes, les désaccords et les sources", async () => {
    const { service, workspaceId, prompts } = setup();
    const memory = service.addMemory(workspaceId, { content: "budget serré", source: "réunion" });
    const { id } = service.start(workspaceId, input);
    await service.wait(id);
    const result = service.get(workspaceId, id);

    expect(result.status).toBe("completed");
    expect(result.synthesis?.disagreements).toEqual(["coût"]);
    expect(result.contributions).toHaveLength(4);
    expect(result.contributions[0].memoryIds).toEqual([memory.id]);
    expect(prompts[1][1]).not.toContain("avis de a");
    expect(service.remember(workspaceId, id)).toMatchObject({ author: "c", source: `discussion:${id}` });
  });

  it("isole la mémoire entre workspaces", () => {
    const { service, organization, workspaceId } = setup();
    const other = organization.createWorkspace("B");
    const memory = service.addMemory(workspaceId, { content: "secret", source: "note" });
    expect(service.listMemory(other.id)).toEqual([]);
    expect(() => service.deleteMemory(other.id, memory.id)).toThrow("introuvable");
  });

  it("signale un participant en échec et arrête au budget", async () => {
    const { service, workspaceId } = setup("b");
    const first = service.start(workspaceId, input);
    await service.wait(first.id);
    expect(service.get(workspaceId, first.id)).toMatchObject({ status: "failed", failedAgentIds: ["b"] });

    const second = service.start(workspaceId, { ...input, participantIds: ["a", "c"], maxTokens: 10 });
    await service.wait(second.id);
    expect(service.get(workspaceId, second.id)).toMatchObject({ status: "failed", error: "Budget de tokens épuisé." });
  });
});