import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import OrganizationView from './OrganizationView'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('affiche la hiérarchie et affecte un agent sans effacer son profil', async () => {
  const chart = { units: [{ id: 'o', name: 'Société', kind: 'organization', parentId: null }, { id: 'd', name: 'Produit', kind: 'department', parentId: 'o' }, { id: 't', name: 'Équipe', kind: 'team', parentId: 'd' }], agents: [{ agentId: 'a', teamId: null as string | null, role: 'Dev', specialty: 'Web', personality: 'Calme' }] }
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => ({ ok: true, json: async () => {
    if (init?.method === 'PUT') { chart.agents[0].teamId = 't'; return {} }
    return path === '/api/agents' ? [{ id: 'a', name: 'Alice' }] : chart
  } }))
  vi.stubGlobal('fetch', fetchMock)
  const changed = vi.fn()
  render(<OrganizationView workspaceId="w" onChanged={changed} />)
  expect(await screen.findByText('Société')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Alice — équipe'), { target: { value: 't' } })
  await waitFor(() => expect(changed).toHaveBeenCalled())
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ role: 'Dev', specialty: 'Web', personality: 'Calme', teamId: 't' })
})
