import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { SimulationService } from "./simulation.js";

let store: SqliteRunStore;
afterEach(() => store.close());

const plan = '{"tasks":[{"key":"t1","agentId":"dev","description":"cherche","dependsOn":[]}]}';

/** Faux modèle : « dev » appelle un outil, puis répond avec son résultat. */
function setup() {
  store = new SqliteRunStore();
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ agent, history }) => {
      const prompt = String(history[0]?.content);
      const toolResult = history.find((m) => m.role === "tool")?.content;
      let message: Record<string, unknown> = { role: "assistant", content: `ok ${String(toolResult ?? "")}` };
      if (prompt.startsWith("Découpe")) message = { role: "assistant", content: plan };
      else if (agent.name === "dev" && !toolResult) {
        message = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "send", arguments: "{}" } }] };
      }
      return { choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  const realTool = vi.fn(() => "réel");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    const functions = name === "dev"
      ? [{ name: "send", func: realTool, descriptor: { name: "send", description: "envoie", parameters: {} } }]
      : [];
    runtime.registerAgent(name, new Agent({ name, functions }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  store.replaceToolPolicies("dev", [{ toolName: "send", decision: "allow" }]);
  const lab = new SimulationService(store, runtime, new MissionService(store, runtime));
  return { lab, workspaceId, realTool, runtime };
}

describe("Simulation Lab", () => {
  it("compare un agent seul à une équipe sans exécuter d'outil réel", async () => {
    const { lab, workspaceId, realTool } = setup();
    const scenario = lab.createScenario(workspaceId, {
      name: "envoi", input: "envoie", toolResults: { send: "simulé" }, checks: { contains: ["simulé"] },
    });
    const { id } = lab.start(workspaceId, {
      scenarioIds: [scenario.id], repetitions: 2, price: { perMillionTokens: 1, version: "2026-12" },
      configurations: [
        { name: "seul", type: "single", agentId: "ceo" },
        { name: "équipe", type: "team", coordinatorId: "ceo", memberIds: ["dev"] },
      ],
    });
    await lab.wait(id);
    const report = lab.report(workspaceId, id);

    expect(report.status).toBe("completed");
    expect(report.summary.map((s) => s.successRate)).toEqual([0, 0]);
    expect(report.trials.find((t) => t.configuration === "équipe")?.tools).toEqual(["send"]);
    expect(report.summary[1].avgTokens).toBeGreaterThan(report.summary[0].avgTokens);
    expect(realTool).not.toHaveBeenCalled();
  });

  it("valide un résultat par code", async () => {
    const { lab, workspaceId } = setup();
    const scenario = lab.createScenario(workspaceId, {
      name: "envoi", input: "envoie", toolResults: { send: "simulé" },
      checks: { contains: ["simulé"], requiredTools: ["send"] },
    });
    const { id } = lab.start(workspaceId, {
      scenarioIds: [scenario.id], configurations: [{ name: "dev", type: "single", agentId: "dev" }],
    });
    await lab.wait(id);
    expect(lab.report(workspaceId, id).summary[0].successRate).toBe(1);
  });

  it("refuse les instructions dynamiques sans les exécuter", () => {
    const { lab, workspaceId, runtime } = setup();
    const instructions = vi.fn(() => "instructions");
    runtime.getAgent("dev")!.agent.instructions = instructions;
    const scenario = lab.createScenario(workspaceId, {
      name: "test", input: "test", checks: { contains: ["ok"] },
    });
    expect(() => lab.start(workspaceId, {
      scenarioIds: [scenario.id], configurations: [{ name: "dev", type: "single", agentId: "dev" }],
    })).toThrow("instructions dynamiques");
    expect(instructions).not.toHaveBeenCalled();
  });
});