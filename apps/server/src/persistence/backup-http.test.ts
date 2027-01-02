import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createMonitoringServer } from '../server.js'
import { SqliteRunStore } from './run-store.js'
import { CURRENT_SCHEMA_VERSION } from './schema.js'

describe('sauvegarde et restauration', () => {
  it('exporte un instantané cohérent et restaure sans écraser avec automatisations en pause', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'backup-test-'))
    const store = new SqliteRunStore()
    const server = createMonitoringServer(undefined, { store })
    store.connection.prepare('INSERT INTO workspaces (id, name) VALUES (?, ?)').run('w', 'Mon espace')
    store.connection.prepare('INSERT INTO missions (id, workspace_id, data) VALUES (?, ?, ?)').run('m', 'w', JSON.stringify({ status: 'running', tasks: [{ status: 'running', sideEffect: 'write' }] }))
    store.connection.prepare('INSERT INTO settings (id, data) VALUES (?, ?)').run('schedule:s', JSON.stringify({ enabled: true }))
    store.connection.prepare('INSERT INTO watches (id, workspace_id, data) VALUES (?, ?, ?)').run('v', 'w', JSON.stringify({ enabled: true }))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      expect((await fetch(`${base}/api/backup`)).status).toBe(415)
      const response = await fetch(`${base}/api/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const source = join(directory, 'saved.sqlite')
      const target = join(directory, 'restored.sqlite')
      writeFileSync(source, Buffer.from(await response.arrayBuffer()))
      const script = resolve(process.cwd(), '../../scripts/restore-backup.mjs')
      expect(readFileSync(script, 'utf8')).toContain(`const CURRENT_SCHEMA_VERSION = ${CURRENT_SCHEMA_VERSION}`)
      const result = spawnSync(process.execPath, [script, source, target], { encoding: 'utf8' })
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
      const db = new DatabaseSync(target, { readOnly: true })
      try {
        expect(db.prepare('SELECT name FROM workspaces WHERE id = ?').get('w')).toMatchObject({ name: 'Mon espace' })
        expect(JSON.parse(String(db.prepare('SELECT data FROM missions WHERE id = ?').get('m')!.data))).toMatchObject({ status: 'paused', tasks: [{ status: 'pending', sideEffect: 'write' }] })
        expect(JSON.parse(String(db.prepare('SELECT data FROM settings WHERE id = ?').get('schedule:s')!.data))).toMatchObject({ enabled: false })
        expect(JSON.parse(String(db.prepare('SELECT data FROM watches WHERE id = ?').get('v')!.data))).toMatchObject({ enabled: false })
      } finally { db.close() }
      const original = readFileSync(target)
      const retry = spawnSync(process.execPath, [script, source, target], { encoding: 'utf8' })
      expect(retry.status).not.toBe(0)
      expect(readFileSync(target)).toEqual(original)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      store.close(); rmSync(directory, { recursive: true, force: true })
    }
  })
})
