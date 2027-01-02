import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TeamSkills from './TeamSkills'

const skill = { repo: 'anthropics/skills', path: 'test/SKILL.md', name: 'test', reason: 'Adapté', content: 'Tester.', sha256: 'hash', incompatibilities: ['Attention'] }
const response = (body: unknown, status = 200) => ({ ok: status < 400, json: async () => body })

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('TeamSkills', () => {
  it('suggère pour un agent individuel', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response([{ agentId: 'a1', agentName: 'Alice', skills: [skill] }]))
    vi.stubGlobal('fetch', fetchMock)
    render(<TeamSkills agentId="a1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Suggérer des skills' }))
    expect(await screen.findByText('⚠ Attention')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/skill-advice/agent/a1', expect.objectContaining({ method: 'POST' }))
  })

  it('prévisualise, permet de choisir puis installe une seule fois et attribue sans écraser', async () => {
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/skill-advice/s1') return response([
        { agentId: 'a1', agentName: 'Alice', skills: [skill, { ...skill, path: 'autre/SKILL.md', name: 'autre' }] },
        { agentId: 'a2', agentName: 'Bob', skills: [skill] },
      ])
      if (path === '/api/templates?kind=skill') return response([])
      if (path === '/api/skill-catalog/install') return response({ id: 's1', name: 'test', instructions: 'Tester.' })
      if (path.endsWith('/skills') && init?.method === 'GET') return response({ skills: ['ancien'] })
      if (path.endsWith('/skills') && init?.method === 'PUT') return response({})
      throw new Error(path)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<TeamSkills sessionId="s1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Proposer des skills à l’équipe' }))
    expect(await screen.findAllByText('⚠ Attention')).toHaveLength(3)
    expect(screen.getAllByText('Tester.')).toHaveLength(3)
    fireEvent.click(screen.getByRole('checkbox', { name: /autre/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Installer et attribuer la sélection' }))
    expect(await screen.findByText('✓ Skills installés et attribués.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.filter(([path]) => path === '/api/skill-catalog/install')).toHaveLength(1)
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path]) => path === '/api/skill-catalog/install')?.[1]?.body))).toEqual({ repo: skill.repo, path: skill.path, sha256: skill.sha256 })
    const assignments = fetchMock.mock.calls.filter(([path, init]) => path.endsWith('/skills') && init?.method === 'PUT')
    expect(assignments).toHaveLength(2)
    expect(assignments.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ skills: ['ancien', 's1'] }, { skills: ['ancien', 's1'] }])
  })

  it('affiche une erreur et permet de réessayer', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ error: 'Budget épuisé.' }, 409)).mockResolvedValueOnce(response([]))
    vi.stubGlobal('fetch', fetchMock)
    render(<TeamSkills sessionId="s1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Proposer des skills à l’équipe' }))
    expect(await screen.findByText('⚠ Budget épuisé.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Proposer des skills à l’équipe' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Installer et attribuer la sélection' })).toBeInTheDocument())
  })
})