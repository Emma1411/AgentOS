import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { MissionService } from "./missions.js";

let store: SqliteRunStore;
afterEach(() => store.close());

const plan = JSON.stringify({ tasks: [
  { key: "t1", agentId: "dev", description: "un", dependsOn: [] },
  { key: "t2", agentId: "dev", description: "deux", dependsOn: [] },
] });

/** Faux modèle bloquable : « release » libère les appels en attente. */
function setup(useTool = false) {
  store = new SqliteRunStore();
  const calls: string[] = [];
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  const block = () => { gate = new Promise<void>((resolve) => { release = resolve; }); };
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ history }) => {
      const prompt = String(history[0]?.content);
      calls.push(prompt.split("\n")[0]);
      const toolDone = history.some((message) => message.role === "tool");
      if (!prompt.startsWith("Découpe") && (!useTool || toolDone)) await gate;
      const message = prompt.startsWith("Découpe") ? { role: "assistant", content: plan }
        : useTool && prompt.startsWith("Tâche : un") && !toolDone
          ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "send", arguments: "{}" } }] }
          : { role: "assistant", content: "ok" };
      return { choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } as never;
    },
  };
  const send = vi.fn(() => "envoyé");
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    const functions = [{ name: "send", func: send, descriptor: { name: "send", description: "envoie", parameters: {} } }];
    runtime.registerAgent(name, new Agent({ name, functions }));
    organization.saveProfile(workspaceId, name, { role: name });
    store.replaceToolPolicies(name, [{ toolName: "send", decision: "allow" }]);
  }
  const create = (limit = 3) => new MissionService(store, runtime, undefined, limit);
  const add = (service: MissionService) => {
    const { id } = service.create(workspaceId, { objective: "x", coordinatorId: "ceo" });
    service.start(workspaceId, id);
    return id;
  };
  const status = (service: MissionService, id: string) => service.get(workspaceId, id).status;
  return { create, add, status, workspaceId, calls, send, block, release: () => release() };
}

describe("file d'attente des missions", () => {
  it("respecte la limite puis lance la suivante", async () => {
    const t = setup();
    const service = t.create(3);
    t.block();
    const ids = [t.add(service), t.add(service), t.add(service), t.add(service)];
    expect(ids.map((id) => t.status(service, id))).toEqual(["running", "running", "running", "queued"]);
    t.release();
    await vi.waitFor(() => expect(ids.map((id) => t.status(service, id))).toEqual(Array(4).fill("completed")));
  });

  it("met en pause entre deux tâches puis reprend sans rejouer la première", async () => {
    const t = setup();
    const service = t.create();
    t.block();
    const id = t.add(service);
    await vi.waitFor(() => expect(t.calls).toContain("Tâche : un"));
    service.pause(t.workspaceId, id);
    t.release();
    await service.wait(id);
    expect(t.status(service, id)).toBe("paused");
    service.resume(t.workspaceId, id);
    await service.wait(id);
    expect(t.status(service, id)).toBe("completed");
    expect(t.calls.filter((call) => call === "Tâche : un")).toHaveLength(1);
  });

  it("reprend seule après un redémarrage sans action à effet", async () => {
    const t = setup();
    const first = t.create();
    t.block();
    const id = t.add(first);
    await vi.waitFor(() => expect(t.calls).toContain("Tâche : un"));
    first.shutdown();
    await first.wait(id);
    expect(t.status(first, id)).toBe("running");
    t.release();
    const second = t.create();
    await vi.waitFor(() => expect(t.status(second, id)).toBe("completed"));
  });

  it("ne relance pas seule une action à effet", async () => {
    const t = setup(true);
    const first = t.create();
    t.block();
    const id = t.add(first);
    await vi.waitFor(() => expect(t.send).toHaveBeenCalledTimes(1));
    first.shutdown();
    await first.wait(id);
    t.release();
    const second = t.create();
    expect(t.status(second, id)).toBe("paused");
    expect(() => second.resume(t.workspaceId, id)).toThrow("retry");
    second.resume(t.workspaceId, id, { retry: false });
    await vi.waitFor(() => expect(t.status(second, id)).toBe("partial"));
    expect(t.send).toHaveBeenCalledTimes(1);
  });
});
