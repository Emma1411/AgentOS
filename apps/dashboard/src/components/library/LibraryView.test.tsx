import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LibraryView from './LibraryView'

type JsonResponse = { ok: boolean; status: number; json: () => Promise<unknown> }
const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<JsonResponse>>()
const json = (body: unknown, status = 200): JsonResponse => ({ ok: status >= 200 && status < 300, status, json: async () => body })

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(async (input, init) => {
    const path = String(input)
    if (path === '/api/skill-catalog/find' && init?.method === 'POST') return json([{ repo: 'mattpocock/skills', path: 'tdd/SKILL.md', name: 'TDD' }])
    if (path === '/api/skill-catalog/preview' && init?.method === 'POST') return json({ repo: 'mattpocock/skills', path: 'tdd/SKILL.md', content: 'Test avant code.', sha256: 'hash-1', incompatibilities: [] })
    if (path === '/api/skill-catalog/install' && init?.method === 'POST') {
      return json({ id: 'skill-2', kind: 'skill', name: 'Recherche', instructions: 'Chercher.' }, 201)
    }
    throw new Error(`Requête inattendue : ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('LibraryView', () => {
  it('recherche, prévisualise et installe une compétence', async () => {
    render(<LibraryView />)
    fireEvent.change(screen.getByLabelText('Nom du skill'), { target: { value: 'test driven' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rechercher' }))
    expect(await screen.findByText('mattpocock/skills')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Aperçu' }))
    expect(await screen.findByText('Test avant code.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/skill-catalog/find', expect.objectContaining({ method: 'POST' }))
    expect(fetchMock).toHaveBeenCalledWith('/api/skill-catalog/preview', expect.objectContaining({ method: 'POST' }))

    fireEvent.click(screen.getByRole('button', { name: 'Installer' }))
    expect(await screen.findByText('✓ Skill installé.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/skill-catalog/install', expect.objectContaining({ method: 'POST' }))
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path]) => path === '/api/skill-catalog/install')?.[1]?.body))).toEqual({ repo: 'mattpocock/skills', path: 'tdd/SKILL.md', sha256: 'hash-1' })
  })
})
