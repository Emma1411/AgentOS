import type { Agent, Chart, Room, Seat, Status } from '../interfaces/office'

/** Le serveur renvoie aussi completed, failed et stopped : on les ramène aux états affichés. */
function toStatus(value: string): Status {
  if (value === 'running' || value === 'paused') return value
  return value === 'failed' || value === 'error' ? 'error' : 'idle'
}

/** Une pièce par département ; les agents disponibles vont en salle de repos. */
export function buildRooms(chart: Chart, agents: Agent[]): Room[] {
  const units = new Map(chart.units.map((unit) => [unit.id, unit]))
  const rooms = new Map<string, Room>(chart.units.filter((u) => u.kind === 'department').map((u) => [u.id, { id: u.id, name: u.name, seats: [] }]))
  const open: Room = { id: 'open', name: 'Sans équipe', seats: [] }
  const rest: Room = { id: 'rest', name: 'Salle de repos', seats: [] }
  for (const profile of chart.agents) {
    const agent = agents.find((item) => item.id === profile.agentId)
    if (!agent) continue
    const seat: Seat = { ...agent, status: toStatus(agent.status), role: profile.role }
    const department = units.get(units.get(profile.teamId ?? '')?.parentId ?? '')
    const room = seat.status === 'idle' ? rest : rooms.get(department?.id ?? '') ?? open
    room.seats.push(seat)
  }
  return [...rooms.values(), ...(open.seats.length ? [open] : []), rest]
}
