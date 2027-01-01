import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { EvolutionService } from "./evolution.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { SimulationService } from "../simulation/simulation.js";

let store: SqliteRunStore;
afterEach(() => store.close());

/** Faux modèle : la réponse dépend des instructions de l'agent. */
function setup(proposal: string) {
  store = new SqliteRunStore();
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ agent, history }) => {
      const prompt = String(history[0]?.content);
      const content = prompt.startsWith("Améliore") ? proposal
        : agent.instructions === "poli" ? "bonjour, voici" : "voici";
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  store.saveAgent({ id: "dev", name: "dev", instructions: "base", model: "m" });
  runtime.registerAgent("dev", new Agent({ name: "dev", instructions: "base" }));
  organization.saveProfile(workspaceId, "dev", { role: "dev" });
  const missions = new MissionService(store, runtime);
  const lab = new SimulationService(store, runtime, missions);
  const evolution = new EvolutionService(store, runtime, missions, lab);
  const scenario = (input: string, expected: string) =>
    lab.createScenario(workspaceId, { name: input, input, checks: { contains: [expected] } }).id;
  return { evolution, lab, runtime, workspaceId, scenario };
}

async function proposeFrom(context: ReturnType<typeof setup>) {
  const { evolution, lab, workspaceId, scenario } = context;
  const training = scenario("salue Ana", "bonjour");
  const { id } = lab.start(workspaceId, {
    scenarioIds: [training], configurations: [{ name: "a", type: "single", agentId: "dev" }],
  });
  await lab.wait(id);
  const version = await evolution.propose(workspaceId, "dev", { evaluationId: id });
  return { version, training };
}

describe("évolution des agents", () => {
  it("teste sur un autre scénario, active puis revient en arrière", async () => {
    const context = setup("poli");
    const { evolution, lab, runtime, workspaceId, scenario } = context;
    const { version, training } = await proposeFrom(context);
    expect(() => evolution.test(workspaceId, "dev", version.id, { scenarioIds: [training] })).toThrow("pas servi");
    expect(() => evolution.activate(workspaceId, "dev", version.id, true)).toThrow("Testez");

    const tested = evolution.test(workspaceId, "dev", version.id, { scenarioIds: [scenario("salue Bob", "bonjour")] });
    await lab.wait(tested.test!.evaluationId);
    expect(runtime.getAgent("dev")!.agent.instructions).toBe("base");
    evolution.activate(workspaceId, "dev", version.id, false);
    expect(runtime.getAgent("dev")!.agent.instructions).toBe("poli");
    expect(store.listAgents()[0].instructions).toBe("poli");

    evolution.rollback(workspaceId, "dev", evolution.list(workspaceId, "dev")[0].id);
    expect(runtime.getAgent("dev")!.agent.instructions).toBe("base");
  });

  it("n'active pas par défaut une version moins performante", async () => {
    const context = setup("poli");
    const { evolution, lab, workspaceId } = context;
    const { version } = await proposeFrom(context);
    // sur ce scénario, la version polie échoue et l'ancienne réussit
    const holdout = lab.createScenario(workspaceId, { name: "bref", input: "bref", checks: { notContains: ["bonjour"] } });
    const tested = evolution.test(workspaceId, "dev", version.id, { scenarioIds: [holdout.id] });
    await lab.wait(tested.test!.evaluationId);
    expect(() => evolution.activate(workspaceId, "dev", version.id, false)).toThrow("moins performante");
    expect(evolution.activate(workspaceId, "dev", version.id, true).status).toBe("active");
  });
});