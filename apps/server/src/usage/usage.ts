import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MonitoringRuntimeEvent } from "@agentflow/agents";
import { MissionError, type Mission } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

/** Un tarif n'est jamais modifié : un changement de prix est une nouvelle version. */
export interface Price {
  id: string;
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
  currency: string;
  effectiveFrom: string;
}

export interface Bucket {
  calls: number;
  /** Appels sans consommation remontée : ils ont pu être facturés. */
  unknownCalls: number;
  /** Appels dont les tokens sont connus mais sans tarif applicable. */
  unpricedCalls: number;
  tokens: { input: number; output: number; total: number };
  /** Estimation à partir de vos tarifs, par devise. Jamais un montant facturé. */
  estimatedCost: Record<string, number>;
  /** Faux dès qu'un appel est inconnu ou sans tarif : les totaux sont alors des minimums. */
  complete: boolean;
}

const empty = (): Bucket => ({
  calls: 0, unknownCalls: 0, unpricedCalls: 0,
  tokens: { input: 0, output: 0, total: 0 }, estimatedCost: {}, complete: true,
});

/** Dernier tarif en vigueur. « gpt-x » couvre « gpt-x-2026-01-01 », mais pas « gpt-x-mini ». */
export function priceFor(prices: Price[], model: string, at: string): Price | undefined {
  const matches = (price: Price) => price.effectiveFrom <= at &&
    (model === price.model || (model.startsWith(`${price.model}-`) && /^\d{4}/.test(model.slice(price.model.length + 1))));
  return prices.filter(matches).sort((a, b) =>
    b.model.length - a.model.length || b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
}

interface Call {
  runId: string;
  agentId: string;
  model: string;
  at: string;
  tokens?: { input: number; output: number; total: number };
}

/** Reconstitue les appels : une demande sans réponse exploitable reste « inconnue ». */
export function toCalls(events: Iterable<MonitoringRuntimeEvent>): Call[] {
  const calls: Call[] = [];
  const pending = new Map<string, Call>();
  for (const event of events) {
    const unknown = { runId: event.runId, agentId: event.agentId, model: "inconnu", at: event.timestamp };
    if (event.type === "model.requested") {
      const previous = pending.get(event.runId);
      if (previous) calls.push(previous);
      pending.set(event.runId, unknown);
    } else if (event.type === "model.retry") {
      // la tentative échouée a pu être facturée en plus de la suivante
      calls.push(unknown);
    } else if (event.type === "model.completed") {
      pending.delete(event.runId);
      const usage = event.tokenUsage;
      const valid = usage && [usage.input, usage.output, usage.total].every((v) => Number.isSafeInteger(v) && v >= 0);
      calls.push({ ...unknown, model: String(event.metadata?.model ?? "inconnu"), tokens: valid ? usage : undefined });
    }
  }
  return [...calls, ...pending.values()];
}

function add(bucket: Bucket, call: Call, price: Price | undefined): void {
  bucket.calls += 1;
  if (!call.tokens) {
    bucket.unknownCalls += 1;
    bucket.complete = false;
    return;
  }
  bucket.tokens.input += call.tokens.input;
  bucket.tokens.output += call.tokens.output;
  bucket.tokens.total += call.tokens.total;
  if (!price) {
    bucket.unpricedCalls += 1;
    bucket.complete = false;
    return;
  }
  const cost = (call.tokens.input * price.inputPerMillion + call.tokens.output * price.outputPerMillion) / 1_000_000;
  bucket.estimatedCost[price.currency] = (bucket.estimatedCost[price.currency] ?? 0) + cost;
}

export class UsageService {
  constructor(private readonly store: SqliteRunStore) {}

  prices(): Price[] {
    return this.store.connection.prepare("SELECT data FROM settings WHERE id LIKE 'price:%' ORDER BY rowid").all()
      .map((row) => JSON.parse(String(row.data)) as Price);
  }

  addPrice(input: Record<string, unknown>): Price {
    const { model, inputPerMillion, outputPerMillion, currency = "USD", effectiveFrom } = input;
    const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (typeof model !== "string" || !model.trim() || model.length > 120 || !amount(inputPerMillion) ||
        !amount(outputPerMillion) || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
      throw new MissionError(400, "Tarif invalide : model, inputPerMillion, outputPerMillion et currency.");
    }
    const from = effectiveFrom === undefined ? new Date() : new Date(String(effectiveFrom));
    if (Number.isNaN(from.getTime())) throw new MissionError(400, "Champ invalide : effectiveFrom.");
    const price = { id: randomUUID(), model: model.trim(), inputPerMillion, outputPerMillion, currency, effectiveFrom: from.toISOString() };
    this.store.connection.prepare("INSERT INTO settings (id, data) VALUES (?, ?)").run(`price:${price.id}`, JSON.stringify(price));
    return price;
  }

  deletePrice(id: string): void {
    const result = this.store.connection.prepare("DELETE FROM settings WHERE id = ?").run(`price:${id}`);
    if (!result.changes) throw new MissionError(404, "Tarif introuvable.");
  }

  summary(filter: { workspaceId?: string; from?: string; to?: string } = {}) {
    const date = (value: string | undefined) => {
      if (value === undefined) return undefined;
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) throw new MissionError(400, "Date invalide.");
      return parsed.toISOString();
    };
    const from = date(filter.from);
    const to = date(filter.to);
    const rows = this.store.connection.prepare("SELECT data FROM events ORDER BY seq").all();
    const events = rows.map((row) => JSON.parse(String(row.data)) as MonitoringRuntimeEvent);

    const profiles = new Map(this.store.connection.prepare("SELECT agent_id, workspace_id, team_id FROM agent_profiles").all()
      .map((row) => [String(row.agent_id), row]));
    const missions = new Map<string, Mission>();
    for (const row of this.store.connection.prepare("SELECT data FROM missions").all()) {
      const mission = JSON.parse(String(row.data)) as Mission;
      for (const runId of [...(mission.runIds ?? []), ...mission.tasks.flatMap((t) => t.runIds)]) missions.set(runId, mission);
    }

    const prices = this.prices();
    const total = empty();
    const groups = { byAgent: new Map<string, Bucket>(), byModel: new Map<string, Bucket>(),
      byMission: new Map<string, Bucket>(), byTeam: new Map<string, Bucket>() };
    for (const call of toCalls(events)) {
      const mission = missions.get(call.runId);
      const profile = profiles.get(call.agentId);
      if ((from && call.at < from) || (to && call.at > to)) continue;
      if (filter.workspaceId && (mission?.workspaceId ?? profile?.workspace_id) !== filter.workspaceId) continue;
      const price = priceFor(prices, call.model, call.at);
      add(total, call, price);
      const keys = {
        byAgent: call.agentId, byModel: call.model,
        byMission: mission?.id ?? "hors mission", byTeam: String(profile?.team_id ?? "sans équipe"),
      };
      for (const [name, key] of Object.entries(keys) as [keyof typeof groups, string][]) {
        const bucket = groups[name].get(key) ?? empty();
        add(bucket, call, price);
        groups[name].set(key, bucket);
      }
    }
    const list = (map: Map<string, Bucket>) => [...map].map(([id, bucket]) => ({ id, ...bucket }))
      .sort((a, b) => b.tokens.total - a.tokens.total);
    return {
      basis: "estimation à partir des tokens remontés et de vos tarifs ; les remises et les recherches Web ne sont pas comptées",
      total,
      byAgent: list(groups.byAgent), byModel: list(groups.byModel),
      byMission: list(groups.byMission), byTeam: list(groups.byTeam),
    };
  }
}

export interface UsageHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Retourne false si la route ne concerne ni les tarifs ni le résumé. */
export async function handleUsage(
  request: IncomingMessage, response: ServerResponse, url: URL, service: UsageService, http: UsageHttp,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/(?:(usage\/summary)|pricing(?:\/([\w-]+))?)$/);
  if (!match) return false;
  const [, summary, id] = match;
  const method = request.method ?? "GET";
  try {
    if (summary && method === "GET") {
      const value = (name: string) => url.searchParams.get(name) ?? undefined;
      http.send(response, 200, service.summary({ workspaceId: value("workspaceId"), from: value("from"), to: value("to") }));
    } else if (!summary && method === "GET" && !id) http.send(response, 200, service.prices());
    else if (!summary && method === "POST" && !id) {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const body = await http.readJson(request, response);
      if (body) http.send(response, 201, service.addPrice(body));
    } else if (!summary && method === "DELETE" && id) {
      service.deletePrice(id);
      response.writeHead(204).end();
    } else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else {
      console.error("Erreur du service d'usage.");
      http.send(response, 500, { error: "Erreur interne." });
    }
  }
  return true;
}