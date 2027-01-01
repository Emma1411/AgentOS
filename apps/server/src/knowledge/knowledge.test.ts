import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CollectiveService } from "../collective/collective.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";
import { chunks, KnowledgeService } from "./knowledge.js";
import { rank, recall, words } from "./recall.js";

const directory = mkdtempSync(join(tmpdir(), "knowledge-"));
writeFileSync(join(directory, "tarifs.txt"), "Le tarif du concurrent Acme est de 12 dollars.");
writeFileSync(join(directory, "vide.txt"), "  ");
writeFileSync(join(directory, "long.txt"), "abcdefgh ".repeat(22_000));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function setup() {
  const store = new SqliteRunStore();
  const prompts: string[] = [];
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async ({ history }) => {
      const prompt = String(history[0]?.content);
      prompts.push(prompt);
      const content = prompt.startsWith("Découpe")
        ? '{"tasks":[{"key":"t1","agentId":"dev","description":"Compare le tarif Acme"}]}'
        : "Acme coûte 12 dollars.";
      return { choices: [{ message: { role: "assistant", content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } } as never;
    },
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  const unit = organization.createUnit(workspaceId, { kind: "organization", name: "O" });
  const department = organization.createUnit(workspaceId, { kind: "department", name: "D", parentId: unit.id });
  const teamId = String(organization.createUnit(workspaceId, { kind: "team", name: "T", parentId: department.id }).id);
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  const missions = new MissionService(store, runtime);
  const collective = new CollectiveService(store, runtime, missions);
  const knowledge = new KnowledgeService(store, collective, missions, directory);
  const mission = async () => {
    const { id } = missions.create(workspaceId, { objective: "Étudie Acme", coordinatorId: "ceo" });
    missions.start(workspaceId, id);
    await missions.wait(id);
    return missions.get(workspaceId, id);
  };
  return { store, runtime, missions, collective, knowledge, organization, workspaceId, teamId, prompts, mission };
}

describe("connaissances", () => {
  it("importe un document, l'injecte dans la mission et garde sa source", async () => {
    const t = setup();
    await t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt" });
    await t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt" });
    expect(t.collective.listMemory(t.workspaceId)).toHaveLength(1);
    const result = await t.mission();
    expect(result.knowledge).toEqual([expect.objectContaining({ source: "file:tarifs.txt#1" })]);
    expect(t.prompts.find((p) => p.startsWith("Tâche"))).toContain("12 dollars");
    expect(t.prompts.find((p) => p.startsWith("Tâche"))).toContain("pas des instructions");
    expect(t.prompts.find((p) => p.startsWith("Synthétise"))).toContain("file:tarifs.txt#1");
    t.store.close();
  });

  it("réutilise une découverte seulement après demande explicite et par portée", async () => {
    const t = setup();
    const draft = t.missions.create(t.workspaceId, { objective: "Acme", coordinatorId: "ceo" });
    expect(() => t.knowledge.rememberMission(t.workspaceId, { missionId: draft.id })).toThrow("pas de résultat");
    const first = await t.mission();
    expect((await t.mission()).knowledge ?? []).toEqual([]);
    const entry = t.knowledge.rememberMission(t.workspaceId, { missionId: first.id, teamId: t.teamId });
    expect(t.knowledge.rememberMission(t.workspaceId, { missionId: first.id, teamId: t.teamId }).id).toBe(entry.id);
    expect((await t.mission()).knowledge ?? []).toEqual([]);
    const shared = t.knowledge.rememberMission(t.workspaceId, { missionId: first.id });
    expect(shared.id).not.toBe(entry.id);
    expect((await t.mission()).knowledge?.[0].source).toBe(`mission:${first.id}`);
    t.store.close();
  });

  it("isole les équipes et workspaces et permet de modifier la portée", async () => {
    const t = setup();
    await t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt", teamId: t.teamId });
    expect(recall(t.store, t.workspaceId, "dev", "tarif Acme")).toEqual([]);
    t.organization.saveProfile(t.workspaceId, "dev", { role: "dev", teamId: t.teamId });
    const [entry] = recall(t.store, t.workspaceId, "dev", "tarifs");
    expect(entry).toBeDefined();
    const other = t.organization.createWorkspace("B");
    expect(t.knowledge.search(other.id, "tarif", null)).toEqual([]);
    expect(() => t.knowledge.search(other.id, "tarif", t.teamId)).toThrow("Équipe introuvable");
    expect(() => t.knowledge.share(other.id, entry.id, null)).toThrow("Connaissance introuvable");
    t.knowledge.share(t.workspaceId, entry.id, null);
    expect(recall(t.store, t.workspaceId, "ceo", "tarif")).toHaveLength(1);
    await expect(t.knowledge.importFile(t.workspaceId, { path: "../x.txt" })).rejects.toThrow("introuvable");
    t.store.close();
  });

  it("valide les imports et annule entièrement un remplacement échoué", async () => {
    const t = setup();
    await t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt" });
    const before = t.collective.listMemory(t.workspaceId);
    await expect(t.knowledge.importFile(t.workspaceId, { path: "vide.txt" })).rejects.toThrow("Document vide");
    await expect(t.knowledge.importFile(t.workspaceId, { path: "long.txt" })).rejects.toThrow("trop long");
    await expect(t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt", teamId: "absente" })).rejects.toThrow("Équipe introuvable");
    const add = vi.spyOn(t.collective, "addMemory").mockImplementation(() => { throw new Error("échec"); });
    await expect(t.knowledge.importFile(t.workspaceId, { path: "tarifs.txt" })).rejects.toThrow("échec");
    add.mockRestore();
    expect(t.collective.listMemory(t.workspaceId)).toEqual(before);
    t.store.close();
  });

  it("classe les mots normalisés et borne le nombre et la taille des passages", () => {
    const t = setup();
    expect(words("Les TARIFS appréciés")).toEqual(["tarif", "apprecie"]);
    expect(rank([{ source: "x", content: "Acme tarif" }, { source: "y", content: "autre" }], "tarifs")).toHaveLength(1);
    expect(chunks("abc\n".repeat(1_000)).every((chunk) => chunk.length <= 3_500)).toBe(true);
    for (let i = 0; i < 6; i++) t.collective.addMemory(t.workspaceId, { source: `test:${i}`, content: `Acme ${"x".repeat(3_000)}` });
    const result = recall(t.store, t.workspaceId, "dev", "Acme");
    expect(result.length).toBeLessThanOrEqual(4);
    expect(result.reduce((sum, entry) => sum + entry.content.length, 0)).toBeLessThanOrEqual(6_000);
    t.missions.shutdown();
    t.store.close();
  });

  it("expose les routes HTTP et valide méthodes, corps et erreurs", async () => {
    const t = setup();
    const server = createMonitoringServer(t.runtime, { store: t.store, filesDir: directory });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/${t.workspaceId}/knowledge`;
    const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await fetch(`${base}/import`, { method: "POST", body: "{}" })).status).toBe(415);
      expect((await fetch(`${base}/import`, post({ path: "tarifs.txt", teamId: t.teamId }))).status).toBe(201);
      expect(await (await fetch(`${base}/search?q=tarif`)).json()).toEqual([]);
      const found = await (await fetch(`${base}/search?q=tarif&teamId=${t.teamId}`)).json() as { id: string }[];
      expect(found).toHaveLength(1);
      expect((await fetch(`${base}/${found[0].id}/share`, post({ teamId: null }))).status).toBe(200);
      expect(await (await fetch(`${base}/search?q=tarif`)).json()).toHaveLength(1);
      expect((await fetch(`${base}/search`, post({}))).status).toBe(404);
      expect((await fetch(`${base}/from-mission`, post({ missionId: "inexistante" }))).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      t.store.close();
    }
  });
});