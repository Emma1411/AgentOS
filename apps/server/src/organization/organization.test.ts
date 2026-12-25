import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { OrganizationService } from "./organization.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

let store: SqliteRunStore;
let service: OrganizationService;

beforeEach(() => {
  store = new SqliteRunStore();
  service = new OrganizationService(store.connection);
  for (const id of ["a1", "a2"])
    store.saveAgent({ id, name: id, instructions: "x", model: "m" });
});
afterEach(() => store.close());

function team(workspaceId: string) {
  const org = service.createUnit(workspaceId, {
    kind: "organization",
    name: "Org",
  });
  const dep = service.createUnit(workspaceId, {
    kind: "department",
    name: "Dev",
    parentId: org.id,
  });
  return String(
    service.createUnit(workspaceId, {
      kind: "team",
      name: "API",
      parentId: dep.id,
    }).id,
  );
}

describe("organisation", () => {
  it("isole deux workspaces", () => {
    const a = service.createWorkspace("A");
    const b = service.createWorkspace("B");
    const teamA = team(a.id);
    service.saveProfile(a.id, "a1", { role: "Dev", teamId: teamA });

    expect(() => service.getUnit(b.id, teamA)).toThrow("introuvable");
    expect(() => service.getProfile(b.id, "a1")).toThrow("introuvable");
    expect(() => service.saveProfile(b.id, "a1", { role: "Dev" })).toThrow(
      "autre workspace",
    );
    expect(() =>
      service.saveProfile(b.id, "a2", { role: "Dev", teamId: teamA }),
    ).toThrow("introuvable");
    expect(service.chart(b.id, () => "idle")).toMatchObject({
      units: [],
      agents: [],
    });
  });

  it("impose la hiérarchie et un responsable membre", () => {
    const { id } = service.createWorkspace("A");
    const teamId = team(id);
    expect(() =>
      service.createUnit(id, { kind: "team", name: "X", parentId: teamId }),
    ).toThrow("department");
    expect(() => service.updateUnit(id, teamId, { leadAgentId: "a1" })).toThrow(
      "membre",
    );
    service.saveProfile(id, "a1", { role: "Lead", teamId });
    expect(
      service.updateUnit(id, teamId, { leadAgentId: "a1" }).leadAgentId,
    ).toBe("a1");
    service.saveProfile(id, "a1", { role: "Dev" });
    expect(service.getUnit(id, teamId).leadAgentId).toBeNull();
  });

  it("refuse de supprimer un élément non vide", () => {
    const { id } = service.createWorkspace("A");
    const teamId = team(id);
    service.saveProfile(id, "a1", { role: "Dev", teamId });
    expect(() => service.deleteUnit(id, teamId)).toThrow("Videz");
    expect(() => service.deleteWorkspace(id)).toThrow("Videz");
  });

  it("expose les routes HTTP", async () => {
    const server = createMonitoringServer(undefined, { store });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/api/workspaces`;
    try {
      const created = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"name":"A"}',
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      const createUnit = async (value: Record<string, unknown>) => {
        const response = await fetch(`${base}/${id}/units`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value),
        });
        expect(response.status).toBe(201);
        return response.json() as Promise<{ id: string }>;
      };
      const org = await createUnit({ kind: "organization", name: "Org" });
      const department = await createUnit({
        kind: "department",
        name: "Dev",
        parentId: org.id,
      });
      const squad = await createUnit({
        kind: "team",
        name: "API",
        parentId: department.id,
      });
      const profile = await fetch(`${base}/${id}/agents/a1`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "Lead", teamId: squad.id }),
      });
      expect(profile.status).toBe(200);
      expect(
        (
          await fetch(`${base}/${id}/units/${squad.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ leadAgentId: "a1" }),
          })
        ).status,
      ).toBe(200);
      expect(await (await fetch(`${base}/${id}/chart`)).json()).toMatchObject({
        units: expect.arrayContaining([
          expect.objectContaining({ id: squad.id, leadAgentId: "a1" }),
        ]),
        agents: [
          expect.objectContaining({
            agentId: "a1",
            teamId: squad.id,
            status: "idle",
          }),
        ],
      });
      expect(
        (await fetch(base, { method: "POST", body: '{"name":"B"}' })).status,
      ).toBe(415);
      expect((await fetch(`${base}/${id}`, { method: "DELETE" })).status).toBe(
        409,
      );
      expect(
        (await fetch(`${base}/${id}/agents/a1`, { method: "DELETE" })).status,
      ).toBe(204);
      await fetch(`${base}/${id}/units/${squad.id}`, { method: "DELETE" });
      await fetch(`${base}/${id}/units/${department.id}`, { method: "DELETE" });
      await fetch(`${base}/${id}/units/${org.id}`, { method: "DELETE" });
      expect((await fetch(`${base}/${id}`, { method: "DELETE" })).status).toBe(
        204,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
