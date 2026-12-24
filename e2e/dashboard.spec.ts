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

test('crée un agent et exécute un run via le navigateur, le proxy et SQLite', async ({ page, context }) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-ia-browser-e2e-'))
  const { child, ready, exited } = start(directory)
  try {
    const origin = await ready
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      return route.abort('blockedbyclient')
    })
    await page.goto(origin)
    await expect(page.getByText('API disponible')).toBeVisible()
    await expect(page.getByText('Flux connecté')).toBeVisible()
    await expect(page.getByText('Aucun agent chargé.')).toBeVisible()
    const health = await page.request.get(`${origin}/api/health`)
    expect(await health.json()).toEqual({ status: 'ok', provider: 'e2e-fake' })

    await page.getByRole('button', { name: 'Plus tard' }).click()
    await page.getByLabel('Nom', { exact: true }).fill('Agent navigateur')
    await page.getByLabel('Instructions').fill('Réponds à la question de test.')
    await page.getByLabel('Modèle de l’agent').fill('e2e-model')
    const createdResponse = page.waitForResponse((response) => response.url() === `${origin}/api/agents` && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Créer l’agent' }).click()
    const created = await createdResponse
    expect(created.status()).toBe(201)
    const agent = await created.json() as { id: string }
    expect(agent.id).toBeTruthy()
    await expect(page.getByText('Agent créé.')).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Agent', exact: true })).toHaveValue(agent.id)

    await page.getByLabel('Prompt').fill('Quelle est la réponse de test ?')
    await page.getByLabel('Tokens maximum').fill('100')
    const runResponse = page.waitForResponse((response) => response.url() === `${origin}/api/runs` && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Lancer', exact: true }).click()
    const launched = await runResponse
    expect(launched.status()).toBe(202)
    expect(launched.request().postDataJSON()).toMatchObject({ agentId: agent.id, prompt: 'Quelle est la réponse de test ?', budget: { maxTotalTokens: 100 } })
    const { runId } = await launched.json() as { runId: string }
    expect(runId).toBeTruthy()
    const row = page.getByRole('listitem').filter({ hasText: `Exécution ${runId}` }).filter({ hasText: 'Agent observé' })
    await expect(row).toContainText('Agent navigateur')
    await expect(row).toContainText('Terminée')
    await expect(row.getByLabel(`Résultat de ${runId}`)).toHaveText('Réponse du fournisseur de test.')
    const activity = page.getByRole('region', { name: 'Activité récente' })
    await expect(activity.getByText('Modèle terminé', { exact: true })).toBeVisible()
    await expect(activity.getByText('Exécution terminée', { exact: true })).toBeVisible()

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