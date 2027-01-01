import type { Agent, MonitoringRuntime } from "@agentflow/agents";
import { isAvatar } from "./avatar.js";
import type { EvolutionService } from "../evolution/evolution.js";
import { MissionError } from "../missions/missions.js";
import { isProviderId, providerForModel } from "../providers/providers.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

const FIELDS = new Set(["name", "instructions", "model", "provider", "avatar"]);

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new MissionError(400, `Champ invalide : ${field}.`);
  }
  return value.trim();
}

/** Modifie un agent au repos. Les permissions gardent leur route dédiée. */
export function updateAgent(
  store: SqliteRunStore, runtime: MonitoringRuntime, evolution: EvolutionService,
  id: string, input: Record<string, unknown>,
) {
  const entry = runtime.getAgent(id);
  const saved = store.listAgents().find((agent) => agent.id === id);
  if (!entry || !saved) throw new MissionError(404, "Agent introuvable.");
  if (entry.status === "running" || entry.status === "paused") {
    throw new MissionError(409, "Cet agent est en cours d'exécution.");
  }
  const keys = Object.keys(input);
  if (!keys.length || keys.some((key) => !FIELDS.has(key))) {
    throw new MissionError(400, "Champs modifiables : name, instructions, model, provider, avatar.");
  }
  const next = { ...saved };
  if (input.name !== undefined) next.name = text(input.name, "name", 80);
  if (input.instructions !== undefined) next.instructions = text(input.instructions, "instructions", 8_000);
  if (input.model !== undefined) next.model = text(input.model, "model", 120);
  if (input.provider !== undefined && !isProviderId(input.provider)) throw new MissionError(400, "Champ invalide : provider.");
  if (input.provider !== undefined || input.model !== undefined) {
    const current = isProviderId(saved.provider) ? saved.provider : "openai";
    next.provider = isProviderId(input.provider) ? input.provider : providerForModel(next.model, current);
  }
  if (input.avatar !== undefined) {
    if (!isAvatar(input.avatar)) throw new MissionError(400, "Champ invalide : avatar.");
    next.avatar = input.avatar;
  }

  store.connection.exec("BEGIN IMMEDIATE");
  try {
    store.updateAgent(next);
    if (next.instructions !== saved.instructions) evolution.recordManualEdit(id, next.instructions);
    store.connection.exec("COMMIT");
  } catch (error) {
    store.connection.exec("ROLLBACK");
    throw error;
  }
  // le même objet Agent est mis à jour : ses outils sont conservés
  const agent = entry.agent as Agent & { providerId?: string };
  agent.name = next.name;
  agent.instructions = next.instructions;
  agent.model = next.model;
  if (next.provider) agent.providerId = next.provider;
  return { id, name: next.name, instructions: next.instructions, model: next.model, provider: next.provider, avatar: next.avatar ?? id };
}
