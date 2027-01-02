export function inLocalDateRange(value: string | null | undefined, from: string, to: string): boolean {
  if (!from && !to) return true
  if (!value) return false
  const timestamp = new Date(value).getTime()
  if (!Number.isFinite(timestamp)) return false
  if (from && timestamp < new Date(`${from}T00:00:00`).getTime()) return false
  if (to) {
    const end = new Date(`${to}T00:00:00`)
    end.setDate(end.getDate() + 1)
    if (timestamp >= end.getTime()) return false
  }
  return true
}
