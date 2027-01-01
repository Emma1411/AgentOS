export type Status = 'idle' | 'running' | 'paused' | 'error'
export interface Agent { id: string; name: string; status: Status }
export interface Workspace { id: string; name: string }
export interface Chart {
  units: Array<{ id: string; kind: string; name: string; parentId: string | null }>
  agents: Array<{ agentId: string; teamId: string | null; role: string }>
}
export interface Seat extends Agent { role: string }
export interface Room { id: string; name: string; seats: Seat[] }
