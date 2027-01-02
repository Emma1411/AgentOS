import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DiscussionsView from './DiscussionsView'

type JsonResponse = { status: number; ok: boolean; json: () => Promise<unknown> }
const json = (body: unknown, status = 200): JsonResponse => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<JsonResponse>>()

class MockEventSource {
  static instances: MockEventSource[] = []
  listeners: Record<string, (event: MessageEvent<string>) => void> = {}
  onerror: (() => void) | null = null
  close = vi.fn()
  constructor(public url: string) { MockEventSource.instances.push(this) }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) { this.listeners[type] = listener }
  emit(type: string, data: unknown) { this.listeners[type]?.({ data: JSON.stringify(data) } as MessageEvent<string>) }
}

let conversationCreated = false
let decision = ''

beforeEach(() => {
  conversationCreated = false
  decision = ''
  MockEventSource.instances = []
  fetchMock.mockReset().mockImplementation(async (input, init) => {
    const path = String(input)
    if (path === '/api/workspaces') return json([{ id: 'w1', name: 'Espace' }])
    if (path === '/api/agents') return json([{ id: 'a1', name: 'Alice' }, { id: 'a2', name: 'Bob' }])
    if (path === '/api/workspaces/w1/chart') return json({ agents: [{ agentId: 'a1' }, { agentId: 'a2' }] })
    if (path === '/api/conversations?workspaceId=w1') return json(conversationCreated ? [{ id: 'c1', coordinatorId: 'a1', title: 'Nouvelle conversation' }] : [])
    if (path === '/api/conversations' && init?.method === 'POST') {
      conversationCreated = true
      return json({ id: 'c1' }, 201)
    }
    if (path === '/api/conversations/c1/messages' && init?.method === 'POST') return json({ id: 'm2', author: 'assistant', content: 'Plan prêt.' }, 201)
    if (path === '/api/proposals/p1/approve' && init?.method === 'POST') {
      decision = 'approved'
      return json({ status: 'approved', missionId: 'mission-1' }, 202)
    }
    if (path === '/api/conversations/c1' && init?.method === 'DELETE') {
      conversationCreated = false
      return json(undefined, 204)
    }
    throw new Error(`Requête inattendue : ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', MockEventSource)
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('DiscussionsView', () => {
  it('utilise le workspace imposé sans afficher de sélecteur', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input)
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }])
      if (path === '/api/agents') return json([{ id: 'a2', name: 'Bob' }])
      if (path === '/api/workspaces/w2/chart') return json({ agents: [{ agentId: 'a2' }] })
      if (path === '/api/conversations?workspaceId=w2') return json([])
      throw new Error(`Requête inattendue : ${path} ${init?.method}`)
    })
    render(<DiscussionsView fixedWorkspace="w2" />)
    expect(await screen.findByRole('option', { name: 'Bob' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Workspace')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/conversations?workspaceId=w2', expect.anything())
  })

  it('crée une conversation, reçoit son snapshot, envoie un message et approuve un plan', async () => {
    render(<DiscussionsView />)
    const create = await screen.findByRole('button', { name: 'Nouvelle conversation' })
    await waitFor(() => expect(create).toBeEnabled())
    fireEvent.click(create)
    await screen.findByRole('option', { name: 'Nouvelle conversation — Alice' })
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1))
    expect(MockEventSource.instances[0].url).toBe('/api/conversations/c1/stream')

    act(() => MockEventSource.instances[0].emit('snapshot', {
      id: 'c1', coordinatorId: 'a1',
      messages: [{ id: 'm1', author: 'assistant', content: 'Que veux-tu faire ?', proposalId: 'p1' }],
      proposals: [{ id: 'p1', objective: 'Analyser le besoin', status: 'pending', tasks: [{ key: 't1', agentId: 'a2', description: 'Étudier les options' }] }],
      missions: [],
    }))
    expect(await screen.findByText(/Analyser le besoin/)).toBeInTheDocument()
    expect(screen.getByDisplayValue('Étudier les options')).toBeInTheDocument()
    expect(screen.getByLabelText('Agent de la tâche 1')).toHaveValue('a2')
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    await waitFor(() => expect(decision).toBe('approved'))
    expect(fetchMock).toHaveBeenCalledWith('/api/proposals/p1/approve', expect.objectContaining({ method: 'POST' }))

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Avance sur le sujet.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Envoyer' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/conversations/c1/messages', expect.objectContaining({ method: 'POST' })))
    const sent = fetchMock.mock.calls.find(([path]) => path === '/api/conversations/c1/messages')
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ content: 'Avance sur le sujet.' })
  })
})
