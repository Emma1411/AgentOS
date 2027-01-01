import type { MonitoringRuntimeEvent } from "@agentflow/agents";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRunStore } from "../persistence/run-store.js";
import { priceFor, UsageService, type Price } from "./usage.js";

let store: SqliteRunStore | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

function setup() {
  store = new SqliteRunStore();
  const opened = store;
  const event = (runId: string, type: MonitoringRuntimeEvent["type"], tokens?: number, at = "2026-06-01T00:00:00.000Z") =>
    opened.appendEvent({
      id: crypto.randomUUID(), runId, agentId: "dev", type, timestamp: at,
      ...(tokens === undefined ? {} : { tokenUsage: { input: tokens, output: tokens, total: tokens * 2 } }),
      ...(type === "model.completed" ? { metadata: { model: "m-2026-01-01" } } : {}),
    });
  return { usage: new UsageService(opened), event };
}

const price = (perMillion: number, effectiveFrom: string) =>
  ({ model: "m", inputPerMillion: perMillion, outputPerMillion: perMillion, effectiveFrom });

describe("coûts", () => {
  it("applique le tarif en vigueur à la date de l'appel", () => {
    const { usage, event } = setup();
    usage.addPrice(price(1, "2026-01-01"));
    usage.addPrice(price(10, "2026-07-01"));
    for (const [run, at] of [["a", "2026-06-01"], ["b", "2026-08-01"]]) {
      event(run, "model.requested", undefined, `${at}T00:00:00.000Z`);
      event(run, "model.completed", 1_000_000, `${at}T00:00:00.000Z`);
    }
    const summary = usage.summary();
    expect(summary.total).toMatchObject({ calls: 2, complete: true, estimatedCost: { USD: 22 } });
    expect(usage.summary({ to: "2026-07-01" }).total.estimatedCost.USD).toBe(2);
    expect(summary.byAgent[0]).toMatchObject({ id: "dev", calls: 2 });
  });

  it("ne présente pas un total incomplet comme définitif", () => {
    const { usage, event } = setup();
    event("a", "model.requested");
    event("a", "model.retry");
    event("a", "model.completed", 5);
    event("b", "model.requested");
    expect(usage.summary().total).toMatchObject({
      calls: 3, unknownCalls: 2, unpricedCalls: 1, complete: false, estimatedCost: {},
    });
    expect(() => usage.addPrice({ model: "m", inputPerMillion: -1, outputPerMillion: 1 })).toThrow("Tarif");
  });

  it("ne confond pas un modèle avec sa variante", () => {
    const prices = [{ id: "1", ...price(1, "2026-01-01T00:00:00.000Z"), currency: "USD" }] as Price[];
    expect(priceFor(prices, "m-2026-05-05", "2026-06-01T00:00:00.000Z")).toBeDefined();
    expect(priceFor(prices, "m-mini", "2026-06-01T00:00:00.000Z")).toBeUndefined();
    expect(priceFor(prices, "m", "2025-06-01T00:00:00.000Z")).toBeUndefined();
  });

  it("attribue les appels des missions et filtre par workspace", () => {
    const { usage, event } = setup();
    store!.connection.prepare("INSERT INTO workspaces (id, name) VALUES (?, ?)").run("ws", "Workspace");
    store!.connection.prepare("INSERT INTO missions (id, workspace_id, data) VALUES (?, ?, ?)").run("mission", "ws", JSON.stringify({
      id: "mission", workspaceId: "ws", runIds: ["plan"], tasks: [{ runIds: ["task"] }],
    }));
    event("plan", "model.completed", 3);
    event("task", "model.completed", 4);
    event("other", "model.completed", 5);
    expect(usage.summary({ workspaceId: "ws" }).byMission).toMatchObject([{ id: "mission", calls: 2 }]);
    expect(usage.summary({ workspaceId: "other" }).total.calls).toBe(0);
    expect(() => usage.summary({ from: "not-a-date" })).toThrow("Date invalide");
  });
});