import type { AddressInfo } from "node:net";
import { MonitoringRuntime, type AgentModelProvider } from "@agentflow/agents";
import { describe, expect, it } from "vitest";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("API des coûts", () => {
  it("crée, liste et supprime des tarifs et valide les requêtes", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({ name: "fake", complete: async () => { throw new Error("unused"); } } as AgentModelProvider);
    const server = createMonitoringServer(runtime, { store });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const body = JSON.stringify({ model: "m", inputPerMillion: 1, outputPerMillion: 2, effectiveFrom: "2026-01-01" });
      expect((await fetch(`${base}/api/pricing`, { method: "POST", body })).status).toBe(415);
      const headers = { "Content-Type": "application/json" };
      expect((await fetch(`${base}/api/pricing`, { method: "POST", headers, body: "{" })).status).toBe(400);
      expect((await fetch(`${base}/api/pricing`, { method: "POST", headers, body: "{}" })).status).toBe(400);
      const created = await fetch(`${base}/api/pricing`, { method: "POST", headers, body });
      expect(created.status).toBe(201);
      const price = await created.json() as { id: string; currency: string };
      expect(price.currency).toBe("USD");
      expect(await (await fetch(`${base}/api/pricing`)).json()).toMatchObject([{ id: price.id }]);
      expect(await (await fetch(`${base}/api/usage/summary`)).json()).toMatchObject({ total: { calls: 0, complete: true } });
      expect((await fetch(`${base}/api/usage/summary?from=invalid`)).status).toBe(400);
      expect((await fetch(`${base}/api/pricing/${price.id}`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${base}/api/pricing/${price.id}`, { method: "DELETE" })).status).toBe(404);
      expect(await (await fetch(`${base}/api/pricing`)).json()).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });
});