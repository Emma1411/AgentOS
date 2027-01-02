import { useEffect, useMemo, useState } from 'react'
import type { Agent, Chart, Workspace } from '../interfaces/office'
import { buildRooms } from '../utils/office'

async function get<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error ?? 'Requête impossible.')
  return body as T
}

export function useOffice() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [data, setData] = useState<{ chart: Chart; agents: Agent[] }>()
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision((value) => value + 1)

  useEffect(() => {
    const abort = new AbortController()
    let timer: number
    const load = async () => {
      try {
        const list = await get<Workspace[]>('/api/workspaces', abort.signal)
        if (abort.signal.aborted) return
        setWorkspaces(list)
        const id = list.some((item) => item.id === workspaceId) ? workspaceId : list[0]?.id
        if (workspaceId && id !== workspaceId) setWorkspaceId(id ?? '')
        if (id) {
          const [chart, agents] = await Promise.all([
            get<Chart>(`/api/workspaces/${id}/chart`, abort.signal),
            get<Agent[]>('/api/agents', abort.signal),
          ])
          if (abort.signal.aborted) return
          setData({ chart, agents })
        } else setData(undefined)
        setError('')
        setLoaded(true)
      } catch (cause) {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Serveur injoignable.')
      }
      if (!abort.signal.aborted) timer = window.setTimeout(load, 3000)
    }
    void load()
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [workspaceId, revision])

  const rooms = useMemo(() => (data ? buildRooms(data.chart, data.agents) : []), [data])
  return { workspaces, workspaceId, setWorkspaceId, rooms, error, loaded, refresh }
}
