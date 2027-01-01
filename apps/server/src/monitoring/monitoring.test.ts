import { Agent, MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { MissionService } from "../missions/missions.js";
import { isPublicAddress, MonitoringService, safeFetch } from "./monitoring.js";
import { OrganizationService } from "../organization/organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";

let store: SqliteRunStore;
afterEach(() => store.close());

const HOUR = 3_600_000;

function setup() {
  store = new SqliteRunStore();
  const provider: AgentModelProvider = {
    name: "fake",
    complete: async () => ({
      choices: [{ message: { role: "assistant", content: "à vérifier" } }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }) as never,
  };
  const runtime = new MonitoringRuntime(provider);
  const organization = new OrganizationService(store.connection);
  const { id: workspaceId } = organization.createWorkspace("A");
  store.saveAgent({ id: "veille", name: "veille", instructions: "x", model: "m" });
  runtime.registerAgent("veille", new Agent({ name: "veille" }));
  organization.saveProfile(workspaceId, "veille", { role: "veille" });
  const page = { content: "version 1" };
  const create = () => new MonitoringService(store, runtime, new MissionService(store, runtime), undefined, async () => page.content);
  const service = create();
  service.updateSettings(workspaceId, { allowedHosts: ["example.com"] });
  const watch = { agentId: "veille", name: "page", url: "https://example.com/a", rule: { type: "changed" } };
  return { service, create, workspaceId, page, watch };
}

describe("surveillance", () => {
  it("produit une seule alerte pour un changement, même après redémarrage", async () => {
    const { service, create, workspaceId, page, watch } = setup();
    service.createWatch(workspaceId, watch);
    const start = Date.now() + 1_000;
    await service.tick(start);
    expect(service.alerts(workspaceId)).toEqual([]);

    page.content = "version 2";
    await service.tick(start + 2 * HOUR);
    await create().tick(start + 4 * HOUR);
    const alerts = service.alerts(workspaceId);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ analysis: "à vérifier", evidence: { excerpt: "version 2" } });
  });

  it("respecte la pause et le budget quotidien", async () => {
    const { service, workspaceId, page, watch } = setup();
    service.createWatch(workspaceId, { ...watch, rule: { type: "contains", value: "solde" } });
    service.updateSettings(workspaceId, { dailyTokenBudget: 0 });
    page.content = "grand solde";
    service.setPaused(true);
    await service.tick(Date.now() + 1_000);
    expect(service.alerts(workspaceId)).toEqual([]);
    service.setPaused(false);
    await service.tick(Date.now() + 1_000);
    expect(service.alerts(workspaceId)[0].analysis).toBeUndefined();
  });

  it("refuse les sources non autorisées ou privées", async () => {
    const { service, workspaceId, watch } = setup();
    expect(() => service.createWatch(workspaceId, { ...watch, url: "https://autre.com" })).toThrow("autorisée");
    for (const address of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fd00::1"]) {
      expect(isPublicAddress(address)).toBe(false);
    }
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    await expect(safeFetch(new URL("https://127.0.0.1/"))).rejects.toThrow("refusée");
    await expect(safeFetch(new URL("https://localhost/"))).rejects.toThrow("privée");
  });
});
