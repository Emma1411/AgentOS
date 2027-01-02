import { test, expect } from '@playwright/test'
import { fork, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const helper = resolve(__dirname, 'server-helper.mts')
const safeEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key, value]) => value !== undefined &&
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)),
) as Record<string, string>

function start(directory: string): { child: ChildProcess; ready: Promise<string>; exited: Promise<number | null> } {
  const child = fork(helper, [directory], {
    execArgv: ['--import', 'tsx'], env: { ...safeEnv, NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let logs = ''
  child.stdout?.on('data', (data: Buffer) => { logs += data.toString() })
  child.stderr?.on('data', (data: Buffer) => { logs += data.toString() })
  const exited = new Promise<number | null>((done) => child.once('exit', done))
  const ready = new Promise<string>((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`E2E startup timed out: ${logs}`)), 30_000)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`E2E helper exited ${code}: ${logs}`)) })
    child.once('message', (message: unknown) => {
      clearTimeout(timer)
      if (typeof message !== 'object' || message === null || !('origin' in message) || typeof message.origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(message.origin)) {
        reject(new Error('Invalid E2E server address'))
      } else done(message.origin)
    })
  })
  return { child, ready, exited }
}

test('affiche l’équipe et exécute un run via le proxy et SQLite', async ({ page, context }) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-ia-browser-e2e-'))
  const { child, ready, exited } = start(directory)
  try {
    const origin = await ready
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      return route.abort('blockedbyclient')
    })
    const health = await page.request.get(`${origin}/api/health`)
    expect(await health.json()).toEqual({ status: 'ok', provider: 'e2e-fake' })
    const headers = { origin }
    const created = await page.request.post(`${origin}/api/agents`, { headers, data: { name: 'Agent navigateur', instructions: 'Réponds à la question de test.', model: 'e2e-model' } })
    expect(created.status()).toBe(201)
    const agent = await created.json() as { id: string }
    expect(agent.id).toBeTruthy()
    const workspaceResponse = await page.request.post(`${origin}/api/workspaces`, { headers, data: { name: 'Espace navigateur' } })
    expect(workspaceResponse.status()).toBe(201)
    const workspace = await workspaceResponse.json() as { id: string }
    const profile = await page.request.put(`${origin}/api/workspaces/${workspace.id}/agents/${agent.id}`, { headers, data: { role: 'Analyste' } })
    expect(profile.status()).toBe(200)

    await page.goto(origin)
    await expect(page.getByRole('heading', { name: 'Discussions' })).toBeVisible()
    await page.getByRole('link', { name: 'Équipes' }).click()
    await page.getByRole('button', { name: '+ Nouvelle équipe avec Emma' }).click()
    await expect(page.getByRole('heading', { name: 'Emma' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Bureau' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Agent navigateur/ })).toBeVisible()
    await page.getByRole('link', { name: 'Accueil' }).click()
    await expect(page.getByRole('heading', { name: 'Missions' })).toBeVisible()
    await expect(page.locator('section').filter({ has: page.getByRole('heading', { name: 'Missions' }) }).getByLabel('Coordinateur')).toHaveValue(agent.id)

    const launched = await page.request.post(`${origin}/api/runs`, { headers, data: { agentId: agent.id, prompt: 'Quelle est la réponse de test ?', budget: { maxTotalTokens: 100 } } })
    expect(launched.status()).toBe(202)
    const { runId } = await launched.json() as { runId: string }
    expect(runId).toBeTruthy()
    await expect.poll(async () => (await (await page.request.get(`${origin}/api/runs/${runId}`)).json()).status).toBe('completed')

    // Read the actual isolated file, independently of the in-memory runtime.
    const db = new DatabaseSync(join(directory, 'e2e.sqlite'), { readOnly: true })
    try {
      const savedAgent = db.prepare('SELECT data FROM agents WHERE id = ?').get(agent.id)
      const savedRun = db.prepare('SELECT data FROM runs WHERE id = ?').get(runId)
      expect(JSON.parse(String(savedAgent?.data))).toMatchObject({ id: agent.id, name: 'Agent navigateur', model: 'e2e-model' })
      expect(JSON.parse(String(savedRun?.data))).toMatchObject({ runId, status: 'completed', output: 'Réponse du fournisseur de test.' })
      const events = db.prepare('SELECT data FROM events WHERE run_id = ?').all(runId).map((record) => JSON.parse(String(record.data)).type)
      expect(events).toEqual(expect.arrayContaining(['model.completed', 'run.completed']))
    } finally { db.close() }
  } finally {
    await page.close()
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send('shutdown')
      const timer = setTimeout(() => child.kill(), 10_000)
      try { expect(await exited, 'E2E helper must shut down cleanly').toBe(0) } finally { clearTimeout(timer) }
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})