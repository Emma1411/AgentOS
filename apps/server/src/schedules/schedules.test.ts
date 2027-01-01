import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncPersonas, withPersona } from "../extensions/extensions.js";
import { LibraryService } from "../library/library.js";
import { MissionService } from "../missions/missions.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { WorkflowService } from "../workflows/workflows.js";
import { nextRun, ScheduleService } from "./schedules.js";

let store: SqliteRunStore | undefined;
let drain: () => Promise<unknown> = async () => {};
afterEach(async () => {
  await Promise.resolve();
  await drain();
  store?.close();
  store = undefined;
  drain = async () => {};
});

const HOUR = 3_600_000;

function setup() {
  store = new SqliteRunStore();
  const complete = vi.fn<AgentModelProvider["complete"]>().mockResolvedValue({
    choices: [{ message: { role: "assistant", content: "ok" } }],
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  } as never);
  const runtime = new MonitoringRuntime({ name: "fake", complete });
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  for (const name of ["ceo", "dev"]) {
    store.saveAgent({ id: name, name, instructions: "x", model: "m" });
    runtime.registerAgent(name, new Agent({ name, instructions: "x" }));
    organization.saveProfile(workspaceId, name, { role: name });
  }
  let ready = true;
  const missions = new MissionService(store, runtime, { ready: () => ready, begin: () => {}, end: () => {} });
  const workflows = new WorkflowService(store, missions);
  const schedules = new ScheduleService(store, missions, workflows);
  const library = new LibraryService(store, missions);
  drain = () => Promise.all(missions.list(workspaceId).map((m) => missions.wait(m.id)));
  const target = { type: "mission", objective: "rapport", coordinatorId: "ceo" };
  return { opened: store, runtime, missions, workflows, schedules, library, workspaceId, target, complete, setReady: (v: boolean) => { ready = v; } };
}

describe("planification", () => {
  it("lance une seule fois à l'heure prévue, même après redémarrage", () => {
    const t = setup();
    const now = Date.now();
    t.schedules.create(t.workspaceId, { name: "n", target: t.target, trigger: { type: "once", at: new Date(now + HOUR).toISOString() } });
    t.schedules.tick(now);
    expect(t.missions.list(t.workspaceId)).toHaveLength(0);
    t.schedules.tick(now + 2 * HOUR);
    new ScheduleService(t.opened, t.missions, t.workflows).tick(now + 3 * HOUR);
    expect(t.missions.list(t.workspaceId)).toHaveLength(1);
    expect(t.schedules.list(t.workspaceId)[0]).toMatchObject({ enabled: false });
  });

  it("ne rattrape qu'une fois et attend qu'un modèle soit configuré", () => {
    const t = setup();
    const now = Date.now();
    t.schedules.create(t.workspaceId, { name: "n", target: t.target, trigger: { type: "interval", minutes: 60 } }, now);
    t.setReady(false);
    t.schedules.tick(now + 10 * HOUR);
    expect(t.missions.list(t.workspaceId)).toHaveLength(0);
    expect(t.schedules.list()[0].lastError).toContain("modèle");
    t.setReady(true);
    t.schedules.tick(now + 10 * HOUR);
    t.schedules.tick(now + 10 * HOUR + 60_000);
    expect(t.missions.list(t.workspaceId)).toHaveLength(1);
  });

  it("calcule l'heure quotidienne et valide le déclencheur", () => {
    const t = setup();
    const now = new Date(2026, 0, 1, 10, 0).getTime();
    expect(new Date(nextRun({ type: "daily", time: "09:00" }, now)!).getDate()).toBe(2);
    expect(() => t.schedules.create(t.workspaceId, { name: "n", target: t.target, trigger: { type: "interval", minutes: 1 } })).toThrow("Déclencheur");
  });

  it("traite chaque nouvelle alerte sans rejouer les anciennes", () => {
    const t = setup();
    t.opened.connection.prepare("INSERT INTO watches (id, workspace_id, data) VALUES (?, ?, ?)").run("watch", t.workspaceId, "{}");
    const add = (id: string) => t.opened.connection.prepare("INSERT INTO alerts (id, workspace_id, watch_id, data) VALUES (?, ?, ?, ?)").run(id, t.workspaceId, "watch", "{}");
    add("old");
    t.schedules.create(t.workspaceId, { name: "n", target: t.target, trigger: { type: "alert", watchId: "watch" } });
    t.schedules.tick();
    expect(t.missions.list(t.workspaceId)).toHaveLength(0);
    add("new1"); add("new2");
    t.schedules.tick(); t.schedules.tick(); t.schedules.tick();
    expect(t.missions.list(t.workspaceId)).toHaveLength(2);
    expect(t.schedules.list()[0].lastAlertId).toBe("new2");
  });

  it("ne démarre pas de modèle si l'enregistrement de la planification échoue", async () => {
    const t = setup();
    const now = Date.now();
    t.schedules.create(t.workspaceId, { name: "n", target: t.target, trigger: { type: "once", at: new Date(now).toISOString() } });
    t.opened.connection.exec("CREATE TRIGGER fail_schedule BEFORE INSERT ON settings WHEN NEW.id LIKE 'schedule:%' BEGIN SELECT RAISE(ABORT, 'failure'); END");
    expect(() => t.schedules.tick(now)).toThrow();
    await Promise.resolve();
    expect(t.complete).not.toHaveBeenCalled();
    expect(t.missions.list(t.workspaceId)).toHaveLength(0);
  });

  it("lance un workflow et remet les intervalles en route à la réactivation", () => {
    const t = setup();
    const workflow = t.workflows.save(t.workspaceId, { name: "flow", inputs: [], steps: [{ key: "a", agentId: "dev", description: "travail" }] });
    const now = Date.now();
    const s = t.schedules.create(t.workspaceId, { name: "n", target: { type: "workflow", workflowId: workflow.id, coordinatorId: "ceo" }, trigger: { type: "interval", minutes: 5 } }, now);
    t.schedules.setEnabled(t.workspaceId, s.id, false);
    const enabled = t.schedules.setEnabled(t.workspaceId, s.id, true, now + HOUR);
    t.schedules.tick(now + HOUR);
    expect(t.missions.list(t.workspaceId)).toHaveLength(0);
    t.schedules.tick(Date.parse(enabled.nextRunAt!));
    expect(t.missions.list(t.workspaceId)).toHaveLength(1);
    t.schedules.delete(t.workspaceId, s.id);
    expect(t.schedules.list()).toHaveLength(0);
  });
});

describe("bibliothèque", () => {
  it("borne la taille et le nombre de compétences sans modifier une affectation refusée", () => {
    const t = setup();
    const add = (size: number) => t.library.add({ kind: "skill", name: "s", instructions: "a".repeat(size) }).id;
    const large = Array.from({ length: 4 }, () => add(20_000));
    expect(() => add(20_001)).toThrow("instructions");
    expect(t.library.setSkills("dev", large.slice(0, 3))).toEqual(large.slice(0, 3));
    expect(() => t.library.setSkills("dev", large)).toThrow("60000 caractères");
    expect(t.library.skillsOf("dev")).toEqual(large.slice(0, 3));
    const small = Array.from({ length: 16 }, () => add(1));
    expect(t.library.setSkills("dev", small.slice(0, 15))).toHaveLength(15);
    expect(() => t.library.setSkills("dev", small)).toThrow("15 compétences");
    expect(() => t.library.setSkills("dev", [small[0], small[0]])).toThrow("skills");
  });

  it("crée une mission depuis un modèle et ajoute une compétence à un agent", () => {
    const t = setup();
    const mission = t.library.add({ kind: "mission", name: "veille", objective: "Étudie {{sujet}}" });
    expect(t.library.missionFrom(mission.id, { workspaceId: t.workspaceId, coordinatorId: "ceo", inputs: { sujet: "Acme" } })).toMatchObject({ objective: "Étudie Acme", status: "draft" });
    expect(() => t.library.missionFrom(mission.id, { workspaceId: t.workspaceId, coordinatorId: "ceo", inputs: {} })).toThrow("inputs.sujet");
    const skill = t.library.add({ kind: "skill", name: "sources", instructions: "Cite tes sources." });
    t.library.setSkills("dev", [skill.id]);
    syncPersonas(t.opened, t.runtime);
    const agent = t.runtime.getAgent("dev")!.agent;
    expect((agent as { persona?: string }).persona).toContain("Cite tes sources.");
    expect(withPersona(agent).instructions).toContain("Cite tes sources.");
    expect(agent.instructions).toBe("x");
    expect(() => t.library.setSkills("dev", ["inconnue"])).toThrow("skills");
    t.library.delete(skill.id);
    expect(t.library.skillsOf("dev")).toEqual([]);
    syncPersonas(t.opened, t.runtime);
    expect((agent as { persona?: string }).persona).not.toContain("Cite tes sources.");
  });
});