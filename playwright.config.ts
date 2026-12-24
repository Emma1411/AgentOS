import { defineConfig } from '@playwright/test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Do not inherit credentials, proxy settings or an existing server configuration.
const browserEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key, value]) => value !== undefined &&
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)),
) as Record<string, string>

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  timeout: 60_000,
  outputDir: join(tmpdir(), 'agent-ia-playwright-results', String(process.pid)),
  use: {
    browserName: 'chromium',
    launchOptions: { env: browserEnv },
  },
})