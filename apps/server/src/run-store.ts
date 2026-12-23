import { DatabaseSync } from 'node:sqlite'
import type { AgentMemoryStore, AgentRunCheckpoint, BudgetLimit, MonitoringRuntimeEvent } from '@agent-ia/agents'
import { migrateSchema } from './schema.js'

const MAX_MEMORY_VALUE_BYTES = 12_000

export function validMemoryIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)
}

function assertMemoryIdentifier(scope: string, key: string): void {
  if (!validMemoryIdentifier(scope) || !validMemoryIdentifier(key)) throw new Error('Invalid memory identifier')
}

export function serializeMemoryValue(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item: unknown) => {
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))) throw new Error('Memory value must be JSON')
    return item
  })
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > MAX_MEMORY_VALUE_BYTES) {
    throw new Error('Memory value is invalid or too large')
  }
  return serialized
}

export interface StoredRun {
  runId: string
  status: 'running' | 'paused' | 'completed' | 'failed' | 'stopped'
  output?: string
  error?: string
  limit?: BudgetLimit
}

export interface StoredAgent {
  id: string
  name: string
  instructions: string
  model: string
  provider?: string
}

export interface StoredProviderSettings {
  provider: string
  model: string
}

export interface StoredTranscript {
  runId: string
  messages: unknown[]
  complete: boolean
  source: 'transcript'
}

export interface ObservedUsage {
  runId: string
  source: 'persisted-model-events'
  reportedTokens: { input: number; output: number; total: number } | null
  reportedResponses: number
  completedResponsesWithoutUsableUsage: number
  observedModelRequests: number
  observedRetries: number
  completeness: 'unknown'
}

/** Local, single-process storage. Outputs and event data are stored unencrypted. */
export class SqliteRunStore implements AgentMemoryStore {
  private readonly db: DatabaseSync

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path)
    try {
      migrateSchema(this.db)
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  saveRun(run: StoredRun): void {
    this.db.prepare('INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(run.runId, JSON.stringify(run))
  }

  getRun(runId: string): StoredRun | undefined {
    const row = this.db.prepare('SELECT data FROM runs WHERE id = ?').get(runId)
    return row ? JSON.parse(String(row.data)) as StoredRun : undefined
  }

  saveCompletedRun(run: StoredRun, messages: unknown[]): void {
    if (run.status !== 'completed') throw new Error('Transcript requires a completed run')
    const data = this.serializeTranscript(run.runId, messages, true)
    this.db.exec('BEGIN')
    try {
      this.writeTranscript(run.runId, data)
      this.saveRun(run)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getTranscript(runId: string): StoredTranscript | undefined {
    const row = this.db.prepare('SELECT data FROM run_transcripts WHERE run_id = ?').get(runId)
    if (!row) return undefined
    const transcript = JSON.parse(String(row.data)) as { runId: string; messages: unknown[]; complete?: unknown }
    return {
      runId: transcript.runId,
      messages: transcript.messages,
      complete: transcript.complete !== false,
      source: 'transcript',
    }
  }

  savePartialTranscript(runId: string, messages: unknown[]): void {
    this.writeTranscript(runId, this.serializeTranscript(runId, messages, false))
  }

  saveRunWithPartialTranscript(run: StoredRun, messages: unknown[]): void {
    const data = this.serializeTranscript(run.runId, messages, false)
    this.db.exec('BEGIN')
    try {
      this.saveRun(run)
      this.writeTranscript(run.runId, data)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Stable creation order; changing a run's status does not move it to another page. */
  listRuns(limit: number, before?: string): StoredRun[] {
    const rows = before === undefined
      ? this.db.prepare('SELECT data FROM runs ORDER BY rowid DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT data FROM runs WHERE rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY rowid DESC LIMIT ?').all(before, limit)
    return rows.map((row) => JSON.parse(String(row.data)) as StoredRun)
  }

  saveAgent(agent: StoredAgent): void {
    this.db.prepare('INSERT INTO agents (id, data) VALUES (?, ?)').run(agent.id, JSON.stringify(agent))
  }

  listAgents(): StoredAgent[] {
    return this.db.prepare('SELECT data FROM agents').all().map((row) => JSON.parse(String(row.data)) as StoredAgent)
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)').run('model-provider', JSON.stringify(settings))
  }

  getProviderSettings(): StoredProviderSettings | undefined {
    const row = this.db.prepare('SELECT data FROM settings WHERE id = ?').get('model-provider')
    return row ? JSON.parse(String(row.data)) as StoredProviderSettings : undefined
  }

  async get(scope: string, key: string): Promise<unknown> {
    assertMemoryIdentifier(scope, key)
    const row = this.db.prepare('SELECT value FROM memory_items WHERE scope = ? AND key = ?').get(scope, key)
    return row ? JSON.parse(String(row.value)) as unknown : undefined
  }

  async set(scope: string, key: string, value: unknown): Promise<void> {
    assertMemoryIdentifier(scope, key)
    const serialized = serializeMemoryValue(value)
    this.db.prepare('INSERT INTO memory_items (scope, key, value) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value')
      .run(scope, key, serialized)
  }

  async delete(scope: string, key: string): Promise<void> {
    assertMemoryIdentifier(scope, key)
    this.db.prepare('DELETE FROM memory_items WHERE scope = ? AND key = ?').run(scope, key)
  }

  saveCheckpoint(runId: string, checkpoint: AgentRunCheckpoint): void {
    const eventSequence = Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE run_id = ?').get(runId)?.seq ?? 0)
    this.db.prepare('INSERT OR REPLACE INTO checkpoints (run_id, data) VALUES (?, ?)')
      .run(runId, JSON.stringify({ ...checkpoint, eventSequence, recoverySafe: true }))
  }

  markCheckpointUnsafe(runId: string): void {
    const row = this.db.prepare('SELECT data FROM checkpoints WHERE run_id = ?').get(runId)
    if (!row) return
    const checkpoint = JSON.parse(String(row.data)) as AgentRunCheckpoint
    this.db.prepare('UPDATE checkpoints SET data = ? WHERE run_id = ?')
      .run(JSON.stringify({ ...checkpoint, recoverySafe: false }), runId)
  }

  getCheckpoint(runId: string): AgentRunCheckpoint | undefined {
    const row = this.db.prepare('SELECT data FROM checkpoints WHERE run_id = ?').get(runId)
    return row ? JSON.parse(String(row.data)) as AgentRunCheckpoint : undefined
  }

  hasUnsafeActivityAfterCheckpoint(runId: string, eventSequence: number): boolean {
    const rows = this.db.prepare('SELECT data FROM events WHERE run_id = ? AND seq > ? ORDER BY seq').iterate(runId, eventSequence)
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as MonitoringRuntimeEvent
      if (!['run.failed', 'run.stopped', 'run.cancelled', 'run.paused', 'run.resumed'].includes(event.type)) return true
    }
    return false
  }

  saveRecoveryRun(run: StoredRun, checkpoint: AgentRunCheckpoint): void {
    this.db.exec('BEGIN')
    try {
      this.saveRun(run)
      this.saveCheckpoint(run.runId, checkpoint)
      this.savePartialTranscript(run.runId, checkpoint.messages)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private serializeTranscript(runId: string, messages: unknown[], complete: boolean): string {
    const data = JSON.stringify({ runId, messages, complete })
    if (Buffer.byteLength(data, 'utf8') > 2_000_000) throw new Error('Transcript too large')
    return data
  }

  private writeTranscript(runId: string, data: string): void {
    this.db.prepare('INSERT INTO run_transcripts (run_id, data) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET data = excluded.data')
      .run(runId, data)
  }

  appendEvent(event: MonitoringRuntimeEvent): void {
    this.db.prepare('INSERT OR IGNORE INTO events (id, run_id, data) VALUES (?, ?, ?)')
      .run(event.id, event.runId, JSON.stringify(event))
  }

  /** Observations only: events can be missing and failed requests can incur unreported usage. */
  getObservedUsage(runId: string): ObservedUsage {
    const usage: ObservedUsage = {
      runId,
      source: 'persisted-model-events',
      reportedTokens: null,
      reportedResponses: 0,
      completedResponsesWithoutUsableUsage: 0,
      observedModelRequests: 0,
      observedRetries: 0,
      completeness: 'unknown',
    }
    const rows = this.db.prepare('SELECT data FROM events WHERE run_id = ? ORDER BY seq').iterate(runId)
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as MonitoringRuntimeEvent
      if (event.type === 'model.requested') usage.observedModelRequests += 1
      else if (event.type === 'model.retry') usage.observedRetries += 1
      else if (event.type === 'model.completed') {
        const tokens = event.tokenUsage
        if (!tokens || ![tokens.input, tokens.output, tokens.total].every((value) => Number.isSafeInteger(value) && value >= 0)) {
          usage.completedResponsesWithoutUsableUsage += 1
          continue
        }
        const previous = usage.reportedTokens ?? { input: 0, output: 0, total: 0 }
        const next = { input: previous.input + tokens.input, output: previous.output + tokens.output, total: previous.total + tokens.total }
        if (![next.input, next.output, next.total].every(Number.isSafeInteger)) throw new Error('Usage total exceeds safe integer range')
        usage.reportedTokens = next
        usage.reportedResponses += 1
      }
    }
    return usage
  }

  /** Events are returned newest first, as in the in-memory store. */
  listEvents(runId: string | undefined, limit: number): MonitoringRuntimeEvent[] {
    const rows = runId === undefined
      ? this.db.prepare('SELECT data FROM events ORDER BY seq DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT data FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?').all(runId, limit)
    return rows.map((row) => JSON.parse(String(row.data)) as MonitoringRuntimeEvent)
  }

  markInterrupted(): void {
    this.db.exec('BEGIN')
    try {
      for (const row of this.db.prepare('SELECT data FROM runs').all()) {
        const run = JSON.parse(String(row.data)) as StoredRun
        if (run.status === 'running' || run.status === 'paused') {
          this.saveRun({ ...run, status: 'failed', error: 'Exécution interrompue par un redémarrage.' })
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}