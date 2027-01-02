import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { ChatService } from "./chat.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";

let store: SqliteRunStore;
afterEach(() => store.close());

/** Faux modèle : un message contenant « fais » produit un plan. */
function setup() {
  store = new SqliteRunStore();
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ history }) => {
      const prompt = String(history[0]?.content);
      let content = "ok";
      if (prompt.startsWith("Classe")) {
        content = prompt.split("Dernier message : ")[1].startsWith("fais")
          ? JSON.stringify({ type: "instruction", reply: "Voici le plan.", tasks: [{ key: "t1", agentId: "dev", description: "code", dependsOn: [] }] })
          : JSON.stringify({ type: "question", reply: "Réponse." });
      }
      return {
        choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  const missions = new MissionService(store, runtime);
  const chat = new ChatService(store, runtime, missions);
  const { id } = chat.create({ workspaceId, coordinatorId: "ceo" });
  return { chat, missions, runtime, workspaceId, id };
}

describe("chat", () => {
  it("répond à une question sans créer de plan", async () => {
    const { chat, id } = setup();
    await chat.send(id, { content: "comment ça va ?", key: "k1" });
    expect(chat.proposals(id)).toEqual([]);
  });

  it("ne lance qu'une mission, seulement après approbation", async () => {
    const { chat, missions, workspaceId, id } = setup();
    const first = await chat.send(id, { content: "fais l'API", key: "k1" });
    expect(await chat.send(id, { content: "fais l'API", key: "k1" })).toEqual(first);
    expect(missions.list(workspaceId)).toEqual([]);

    const approved = chat.approve(first.proposalId!);
    expect(chat.approve(first.proposalId!).missionId).toBe(approved.missionId);
    await missions.wait(approved.missionId!);
    expect(missions.list(workspaceId)).toHaveLength(1);
    expect((await chat.send(id, { content: "où en est la mission ?", key: "k2" })).content).toContain("completed");
  });

  it("valide et enregistre les modifications avant le lancement", async () => {
    const { chat, missions, workspaceId, id } = setup();
    const { proposalId } = await chat.send(id, { content: "fais A", key: "k1" });
    const original = chat.proposals(id)[0];
    for (const tasks of [
      [],
      [{ key: "t1", agentId: "ceo", description: "interdit" }],
      [{ key: "t1", agentId: "dev", description: "" }],
      [{ key: "t1", agentId: "dev", description: "x", dependsOn: ["t2"] }],
    ]) {
      expect(() => chat.edit(proposalId!, { tasks })).toThrow(expect.objectContaining({ status: 400 }));
      expect(chat.proposals(id)[0]).toEqual(original);
    }
    const edited = chat.edit(proposalId!, { tasks: [{ key: "t2", agentId: "dev", description: "nouveau", dependsOn: [] }] });
    expect(chat.proposals(id)[0]).toEqual(edited);
    const approved = chat.approve(proposalId!);
    expect(missions.get(workspaceId, approved.missionId!).tasks[0]).toMatchObject({ key: "t2", description: "nouveau" });
    expect(() => chat.edit(proposalId!, { tasks: edited.tasks })).toThrow(expect.objectContaining({ status: 409 }));
    await missions.wait(approved.missionId!);
  });

  it("remplace l'ancien plan et annule avec « arrête tout »", async () => {
    const { chat, id } = setup();
    const first = await chat.send(id, { content: "fais A", key: "k1" });
    const second = await chat.send(id, { content: "fais B", key: "k2" });
    expect(() => chat.approve(first.proposalId!)).toThrow("superseded");
    await chat.send(id, { content: "Arrête tout", key: "k3" });
    expect(() => chat.approve(second.proposalId!)).toThrow("rejected");
  });

  it("conserve les plans après un redémarrage", async () => {
    const { chat, missions, runtime, id } = setup();
    const reply = await chat.send(id, { content: "fais A", key: "k1" });
    const restarted = new ChatService(store, runtime, missions);
    expect(restarted.proposals(id)[0]).toMatchObject({ id: reply.proposalId, status: "pending" });
    restarted.delete(id);
    expect(restarted.proposals(id)).toEqual([]);
  });
});