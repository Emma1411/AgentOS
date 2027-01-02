import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SqliteRunStore } from './run-store.js'

/** Export SQLite cohérent ; ne contient ni fichiers externes ni coffre de clés. */
export function handleBackup(request: IncomingMessage, response: ServerResponse, path: string, store: SqliteRunStore): boolean {
  if (path !== '/api/backup') return false
  if (request.method !== 'POST' || !/^application\/json\s*(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
    response.writeHead(415, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Requête non prise en charge.' }))
    return true
  }
  let directory: string | undefined
  try {
    directory = mkdtempSync(join(tmpdir(), 'agentflow-backup-'))
    const file = join(directory, 'agentflow.sqlite')
    store.connection.prepare('VACUUM INTO ?').run(file)
    const size = statSync(file).size
    const cleanup = () => { try { rmSync(directory!, { recursive: true, force: true }) } catch { console.error('Nettoyage de la sauvegarde temporaire impossible.') } }
    const stream = createReadStream(file)
    stream.on('error', () => response.destroy())
    stream.on('close', cleanup)
    response.on('close', () => stream.destroy())
    response.writeHead(200, { 'content-type': 'application/vnd.sqlite3', 'content-length': size, 'content-disposition': 'attachment; filename="agentflow-sauvegarde.sqlite"', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    stream.pipe(response)
  } catch {
    if (directory) rmSync(directory, { recursive: true, force: true })
    response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Sauvegarde impossible.' }))
  }
  return true
}
