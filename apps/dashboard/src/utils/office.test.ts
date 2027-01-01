import { describe, expect, it } from 'vitest'
import type { Agent, Chart } from '../interfaces/office'
import { buildRooms } from './office'

describe('buildRooms', () => {
  it('répartit les agents par département, sans équipe ou en salle de repos', () => {
    const chart: Chart = {
      units: [
        { id: 'd1', kind: 'department', name: 'Produit', parentId: null },
        { id: 'd2', kind: 'department', name: 'Recherche', parentId: null },
        { id: 'empty', kind: 'department', name: 'Vide', parentId: null },
        { id: 't1', kind: 'team', name: 'Équipe 1', parentId: 'd1' },
        { id: 't2', kind: 'team', name: 'Équipe 2', parentId: 'd2' },
        { id: 'orphan', kind: 'team', name: 'Orpheline', parentId: 'missing' },
      ],
      agents: [
        { agentId: 'a', teamId: 't1', role: 'Responsable' },
        { agentId: 'b', teamId: 't2', role: 'Chercheuse' },
        { agentId: 'c', teamId: 't1', role: 'Disponible' },
        { agentId: 'd', teamId: null, role: '' },
        { agentId: 'e', teamId: 'orphan', role: 'En pause' },
        { agentId: 'f', teamId: 'missing', role: 'Sans équipe' },
        { agentId: 'absent', teamId: 't1', role: 'Absent' },
      ],
    }
    const agents: Agent[] = [
      { id: 'a', name: 'Alice', status: 'running' },
      { id: 'b', name: 'Bob', status: 'error' },
      { id: 'c', name: 'Claire', status: 'idle' },
      { id: 'd', name: 'David', status: 'running' },
      { id: 'e', name: 'Emma', status: 'paused' },
      { id: 'f', name: 'Farid', status: 'running' },
      { id: 'unlisted', name: 'Hors organigramme', status: 'running' },
    ]
    const originalChart = structuredClone(chart)
    const originalAgents = structuredClone(agents)

    expect(buildRooms(chart, agents)).toEqual([
      { id: 'd1', name: 'Produit', seats: [{ ...agents[0], role: 'Responsable' }] },
      { id: 'd2', name: 'Recherche', seats: [{ ...agents[1], role: 'Chercheuse' }] },
      { id: 'empty', name: 'Vide', seats: [] },
      { id: 'open', name: 'Sans équipe', seats: [
        { ...agents[3], role: '' }, { ...agents[4], role: 'En pause' }, { ...agents[5], role: 'Sans équipe' },
      ] },
      { id: 'rest', name: 'Salle de repos', seats: [{ ...agents[2], role: 'Disponible' }] },
    ])
    expect(chart).toEqual(originalChart)
    expect(agents).toEqual(originalAgents)
  })

  it('conserve la salle de repos vide mais omet la salle sans équipe vide', () => {
    const chart: Chart = {
      units: [{ id: 'd', kind: 'department', name: 'Département', parentId: null }],
      agents: [{ agentId: 'idle', teamId: null, role: 'Repos' }],
    }
    expect(buildRooms(chart, [{ id: 'idle', name: 'Iris', status: 'idle' }])).toEqual([
      { id: 'd', name: 'Département', seats: [] },
      { id: 'rest', name: 'Salle de repos', seats: [{ id: 'idle', name: 'Iris', status: 'idle', role: 'Repos' }] },
    ])
    expect(buildRooms({ units: [], agents: [] }, [])).toEqual([{ id: 'rest', name: 'Salle de repos', seats: [] }])
  })
})