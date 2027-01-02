import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import SchedulesView from './SchedulesView'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('crée et désactive une planification après confirmation', async () => {
  let items: object[] = []
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/chart')) return { ok: true, json: async () => ({ agents: [{ agentId: 'a' }] }) }
    if (path === '/api/agents') return { ok: true, json: async () => [{ id: 'a', name: 'Alice' }] }
    if (path.endsWith('/schedules') && init?.method === 'POST') { items = [{ id: 's1', name: 'Veille', enabled: true }]; return { ok: true, json: async () => ({}) } }
    if (path.endsWith('/schedules/s1') && init?.method === 'PATCH') { items = [{ id: 's1', name: 'Veille', enabled: false }]; return { ok: true, json: async () => ({}) } }
    if (path.endsWith('/schedules')) return { ok: true, json: async () => items }
    throw new Error(path)
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  render(<SchedulesView workspaceId="w" />)
  expect(await screen.findByRole('option', { name: 'Alice' })).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Nom de la planification'), { target: { value: 'Veille' } })
  fireEvent.change(screen.getByLabelText('Objectif planifié'), { target: { value: 'Analyser' } })
  fireEvent.click(screen.getByRole('button', { name: 'Créer la planification' }))
  expect(await screen.findByText('Veille')).toBeInTheDocument()
  expect(JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body))).toEqual({ name: 'Veille', trigger: { type: 'daily', time: '09:00' }, target: { type: 'mission', objective: 'Analyser', coordinatorId: 'a' } })
  fireEvent.click(screen.getByRole('button', { name: 'Désactiver' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Activer' })).toBeInTheDocument())
})
