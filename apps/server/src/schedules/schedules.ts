import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MissionError, type Mission, type MissionService } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";
import type { WorkflowService } from "../workflows/workflows.js";

export type Trigger =
  | { type: "once"; at: string }
  | { type: "interval"; minutes: number }
  /** Heure locale de la machine, au format HH:MM. */
  | { type: "daily"; time: string }
  | { type: "alert"; watchId: string };

export type Target =
  | { type: "mission"; objective: string; coordinatorId: string; budget?: object }
  | { type: "workflow"; workflowId: string; coordinatorId: string; inputs?: object; budget?: object };

export interface Schedule {
  id: string;
  workspaceId: string;
  name: string;
  trigger: Trigger;
  target: Target;
  enabled: boolean;
  nextRunAt?: string;
  lastAlertId?: string;
  lastRunAt?: string;
  lastMissionId?: string;
  lastError?: string;
}

/** Prochaine échéance strictement après « now » : les occurrences manquées ne s'empilent pas. */
export function nextRun(trigger: Trigger, now: number): string | undefined {
  if (trigger.type === "interval") return new Date(now + trigger.minutes * 60_000).toISOString();
  if (trigger.type !== "daily") return undefined;
  const [hours, minutes] = trigger.time.split(":").map(Number);
  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

function parseTrigger(value: unknown): Trigger {
  const t = (value ?? {}) as Record<string, unknown>;
  if (t.type === "once" && typeof t.at === "string" && !Number.isNaN(Date.parse(t.at))) {
    return { type: "once", at: new Date(t.at).toISOString() };
  }
  if (t.type === "interval" && Number.isSafeInteger(t.minutes) && (t.minutes as number) >= 5 && (t.minutes as number) <= 43_200) {
    return { type: "interval", minutes: t.minutes as number };
  }
  if (t.type === "daily" && typeof t.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.time)) {
    return { type: "daily", time: t.time };
  }
  if (t.type === "alert" && typeof t.watchId === "string" && t.watchId) return { type: "alert", watchId: t.watchId };
  throw new MissionError(400, "Déclencheur invalide : once, interval (5 minutes minimum), daily ou alert.");
}

export class ScheduleService {
  private timer?: NodeJS.Timeout;

  constructor(private readonly store: SqliteRunStore, private readonly missions: MissionService, private readonly workflows: WorkflowService) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.tick(); } catch { console.error("Planification en échec."); }
    }, 30_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  list(workspaceId?: string): Schedule[] {
    return this.store.connection.prepare("SELECT data FROM settings WHERE id LIKE 'schedule:%' ORDER BY rowid").all()
      .map((row) => JSON.parse(String(row.data)) as Schedule)
      .filter((s) => workspaceId === undefined || s.workspaceId === workspaceId);
  }

  create(workspaceId: string, input: Record<string, unknown>, now = Date.now()): Schedule {
    if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 80) {
      throw new MissionError(400, "Champ invalide : name.");
    }
    const trigger = parseTrigger(input.trigger);
    const target = (input.target ?? {}) as Target;
    if (target.type !== "mission" && target.type !== "workflow") throw new MissionError(400, "Cible invalide : mission ou workflow.");
    if (!this.missions.members(workspaceId).some((m) => m.agentId === target.coordinatorId)) {
      throw new MissionError(404, "Coordinateur introuvable dans ce workspace.");
    }
    if (target.type === "workflow") this.workflows.get(workspaceId, target.workflowId);
    else if (typeof target.objective !== "string" || !target.objective.trim() || target.objective.length > 4_000) {
      throw new MissionError(400, "Champ invalide : objective.");
    }
    let lastAlertId: string | undefined;
    if (trigger.type === "alert") {
      if (!this.store.connection.prepare("SELECT 1 FROM watches WHERE id = ? AND workspace_id = ?").get(trigger.watchId, workspaceId)) {
        throw new MissionError(404, "Surveillance introuvable.");
      }
      const last = this.store.connection.prepare("SELECT id FROM alerts WHERE watch_id = ? ORDER BY rowid DESC LIMIT 1").get(trigger.watchId);
      lastAlertId = last ? String(last.id) : undefined;
    }
    const schedule: Schedule = {
      id: randomUUID(), workspaceId, name: input.name.trim(), trigger, target, enabled: true, lastAlertId,
      nextRunAt: trigger.type === "once" ? trigger.at : nextRun(trigger, now),
    };
    this.save(schedule);
    return schedule;
  }

  setEnabled(workspaceId: string, id: string, enabled: unknown, now = Date.now()): Schedule {
    const schedule = this.find(workspaceId, id);
    if (typeof enabled !== "boolean") throw new MissionError(400, "Champ invalide : enabled.");
    const next = { ...schedule, enabled };
    if (enabled && !schedule.enabled && schedule.trigger.type !== "once") next.nextRunAt = nextRun(schedule.trigger, now);
    this.save(next);
    return next;
  }

  delete(workspaceId: string, id: string): void {
    this.find(workspaceId, id);
    this.store.connection.prepare("DELETE FROM settings WHERE id = ?").run(`schedule:${id}`);
  }

  /** L'échéance et la mission en file sont validées dans la même transaction. */
  tick(now = Date.now()): void {
    for (const candidate of this.list()) {
      this.store.connection.exec("BEGIN IMMEDIATE");
      let schedule: Schedule | undefined;
      let claimed: Schedule | undefined;
      try {
        // Relire sous verrou évite deux lancements par des processus concurrents.
        const row = this.store.connection.prepare("SELECT data FROM settings WHERE id = ?").get(`schedule:${candidate.id}`);
        schedule = row ? JSON.parse(String(row.data)) as Schedule : undefined;
        if (!schedule?.enabled) { this.store.connection.exec("COMMIT"); continue; }
        let alertId: string | undefined;
        if (schedule.trigger.type === "alert") {
          const found = this.store.connection.prepare(`SELECT id FROM alerts WHERE watch_id = ? AND workspace_id = ?
            AND rowid > COALESCE((SELECT rowid FROM alerts WHERE id = ?), 0) ORDER BY rowid LIMIT 1`)
            .get(schedule.trigger.watchId, schedule.workspaceId, schedule.lastAlertId ?? "");
          if (found) alertId = String(found.id);
          if (!alertId) { this.store.connection.exec("COMMIT"); continue; }
        } else if (!schedule.nextRunAt || Date.parse(schedule.nextRunAt) > now) {
          this.store.connection.exec("COMMIT"); continue;
        }
        claimed = {
          ...schedule, lastRunAt: new Date(now).toISOString(), lastError: undefined,
          lastAlertId: alertId ?? schedule.lastAlertId,
          nextRunAt: nextRun(schedule.trigger, now), enabled: schedule.trigger.type !== "once",
        };
        this.store.connection.exec("SAVEPOINT launch");
        try {
          const mission = this.launch(schedule);
          this.save({ ...claimed, lastMissionId: mission.id });
          this.store.connection.exec("RELEASE launch");
        } catch (error) {
          this.store.connection.exec("ROLLBACK TO launch; RELEASE launch");
          const message = error instanceof MissionError ? error.message : "Lancement impossible.";
          this.save(error instanceof MissionError && error.status === 503
            ? { ...schedule, lastError: message } : { ...claimed, lastError: message });
        }
        this.store.connection.exec("COMMIT");
      } catch (error) {
        this.store.connection.exec("ROLLBACK");
        throw error;
      }
    }
  }

  private launch({ workspaceId, target }: Schedule): Mission {
    if (target.type === "workflow") return this.workflows.run(workspaceId, target.workflowId, { ...target }, true);
    const mission = this.missions.create(workspaceId, { ...target });
    return this.missions.start(workspaceId, mission.id, true);
  }

  private find(workspaceId: string, id: string): Schedule {
    const schedule = this.list(workspaceId).find((s) => s.id === id);
    if (!schedule) throw new MissionError(404, "Planification introuvable.");
    return schedule;
  }

  private save(schedule: Schedule): void {
    this.store.connection.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)")
      .run(`schedule:${schedule.id}`, JSON.stringify(schedule));
  }
}

export interface ScheduleHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

export async function handleSchedules(
  request: IncomingMessage, response: ServerResponse, path: string, service: ScheduleService, http: ScheduleHttp,
): Promise<boolean> {
  const match = path.match(/^\/api\/workspaces\/([\w-]+)\/schedules(?:\/([\w-]+))?$/);
  if (!match) return false;
  const [, workspaceId, id] = match;
  const method = request.method ?? "GET";
  try {
    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "PATCH") {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const parsed = await http.readJson(request, response);
      if (!parsed) return true;
      body = parsed;
    }
    if (method === "GET" && !id) http.send(response, 200, service.list(workspaceId));
    else if (method === "POST" && !id) http.send(response, 201, service.create(workspaceId, body));
    else if (method === "PATCH" && id) http.send(response, 200, service.setEnabled(workspaceId, id, body.enabled));
    else if (method === "DELETE" && id) { service.delete(workspaceId, id); response.writeHead(204).end(); }
    else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else { console.error("Erreur du service de planification."); http.send(response, 500, { error: "Erreur interne." }); }
  }
  return true;
}