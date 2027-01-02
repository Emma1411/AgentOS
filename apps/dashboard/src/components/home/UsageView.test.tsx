import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import UsageView from './UsageView'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('affiche des estimations et signale les tarifs manquants', async () => {
  const bucket = { id: 'a', calls: 2, unknownCalls: 1, unpricedCalls: 1, tokens: { input: 5, output: 5, total: 10 }, estimatedCost: { USD: 0.02 }, complete: false }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => ({ ok: true, json: async () => path.startsWith('/api/usage') ? { total: bucket, byAgent: [bucket], byModel: [], byMission: [] } : path === '/api/agents' ? [{ id: 'a', name: 'Alice' }] : [] })))
  render(<UsageView workspaceId="w" />)
  expect(await screen.findByText(/Estimations, pas factures/)).toHaveTextContent('sans tarif : 1')
  fireEvent.click(screen.getByText('Par agent'))
  expect(screen.getByText(/Alice : 10 tokens/)).toHaveTextContent('incomplet')
})
