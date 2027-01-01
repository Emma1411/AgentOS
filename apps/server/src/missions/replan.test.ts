import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { MissionService } from "./missions.js";

let store: SqliteRunStore;
afterEach(() => store.close());

const task = (key: string, agentId: string, dependsOn: string[] = []) => ({ key, agentId, description: key, dependsOn });

/** « dev » est toujours bloqué ; le second plan confie le travail à « qa ». */
async function run(options: { budget?: object; second?: string; useTool?: boolean } = {}) {
  store = new SqliteRunStore();
  const prompts: string[] = [];
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ agent, history }) => {
      const prompt = String(history[0]?.content);
      prompts.push(prompt);
      const toolDone = history.some((m) => m.role === "tool");
      let message: object = { role: "assistant", content: "ok" };
      if (prompt.startsWith("Découpe")) {
        message = { role: "assistant", content: JSON.stringify({ tasks: [task("t1", "dev"), task("t2", "qa", ["t1"])] }) };
      } else if (prompt.startsWith("Des tâches")) {
        message = { role: "assistant", content: options.second ?? JSON.stringify({ tasks: [task("r1", "qa"), task("r2", "qa", ["r1"])] }) };
      } else if (agent.name === "dev" && options.useTool && !toolDone) {
        message = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "send", arguments: "{}" } }] };
      } else if (agent.name === "dev") {
        message = { role: "assistant", content: "BLOQUÉ : accès impossible" };
      }
      return { choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  const functions = [{ name: "send", func: () => "envoyé", descriptor: { name: "send", description: "envoie", parameters: {} } }];
  for (const name of ["ceo", "dev", "qa"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name, functions }));
    organization.saveProfile(workspaceId, name, { role: name });
    store.replaceToolPolicies(name, [{ toolName: "send", decision: "allow" }]);
  }
  const service = new MissionService(store, runtime);
  const { id } = service.create(workspaceId, { objective: "x", coordinatorId: "ceo", budget: options.budget });
  service.start(workspaceId, id);
  await service.wait(id);
  return { mission: service.get(workspaceId, id), prompts };
}

describe("replanification", () => {
  it("contourne un blocage avec un nouveau plan", async () => {
    const { mission, prompts } = await run();
    expect(mission).toMatchObject({ status: "completed", replans: 1 });
    expect(mission.tasks.map((t) => [t.key, t.status, Boolean(t.replaced)])).toEqual([
      ["t1", "failed", true], ["t2", "skipped", true], ["r1", "completed", false], ["r2", "completed", false],
    ]);
    expect(prompts[0]).toContain('"tools":["send"]');
  });

  it("respecte la limite et le budget", async () => {
    expect((await run({ budget: { maxReplans: 0 } })).mission.status).toBe("failed");
    store.close();
    const limited = (await run({ budget: { maxTotalTokens: 20 } })).mission;
    expect(limited.status).toBe("failed");
    expect(limited.error).toContain("tokens");
    expect(limited.consumption.tokens).toBeLessThanOrEqual(20);
  });

  it("garde l'échec si le nouveau plan est inutilisable ou si un effet a eu lieu", async () => {
    expect((await run({ second: "pas du JSON" })).mission.status).toBe("failed");
    store.close();
    const { mission, prompts } = await run({ useTool: true });
    expect(mission.tasks[0].sideEffect).toBe("send");
    expect(prompts.some((p) => p.startsWith("Des tâches"))).toBe(false);
  });
});
