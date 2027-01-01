import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { toolCatalog } from "../extensions/tools.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";

let store: SqliteRunStore | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

describe("mission avec recherche", () => {
  it("conserve les sources consultées et signale une adresse inventée", async () => {
    store = new SqliteRunStore();
    const provider: AgentModelProvider = {
      name: "fake",
      complete: async ({ history }) => {
        const prompt = String(history[0]?.content);
        let message: object = { role: "assistant", content: "ok" };
        if (prompt.startsWith("Découpe")) {
          message = {
            role: "assistant",
            content:
              '{"tasks":[{"key":"t1","agentId":"dev","description":"cherche"}]}',
          };
        } else if (prompt.startsWith("Synthétise")) {
          message = {
            role: "assistant",
            content: "Voir https://vrai.test et https://faux.test",
          };
        } else if (!history.some((item) => item.role === "tool")) {
          message = {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: {
                  name: "web_search",
                  arguments: '{"query":"x"}',
                },
              },
            ],
          };
        }
        return {
          choices: [{ message }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        } as never;
      },
    };
    const runtime = new MonitoringRuntime(provider);
    const organization = new OrganizationService(store.connection);
    const { id: workspaceId } = organization.createWorkspace("A");
    const functions = toolCatalog({
      search: async () => ({
        engine: "tavily",
        results: [{ url: "https://vrai.test", title: "Vrai" }],
      }),
    }).filter((tool) => tool.name === "web_search");
    for (const name of ["ceo", "dev"]) {
      store.saveAgent({ id: name, name, instructions: "x", model: "m" });
      runtime.registerAgent(name, new Agent({ name, functions }));
      organization.saveProfile(workspaceId, name, { role: name });
      store.replaceToolPolicies(name, [
        { toolName: "web_search", decision: "allow" },
      ]);
    }
    const service = new MissionService(store, runtime);
    const { id } = service.create(workspaceId, {
      objective: "x",
      coordinatorId: "ceo",
    });
    service.start(workspaceId, id);
    await service.wait(id);

    expect(service.get(workspaceId, id)).toMatchObject({
      status: "completed",
      consumption: { searches: 1 },
      sources: [{ url: "https://vrai.test", engine: "tavily" }],
      unverifiedSources: ["https://faux.test"],
    });
  });
});