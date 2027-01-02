import { useState } from 'react'
import EmmaView from '../emma/EmmaView'
import OfficeView from '../office/OfficeView'

export default function TeamsView() {
  const [creating, setCreating] = useState(() => location.hash === '#emma')
  return (
    <>
      <p className="teams-actions">
        <button type="button" aria-expanded={creating} onClick={() => setCreating(!creating)}>{creating ? 'Fermer Emma' : '+ Nouvelle équipe avec Emma'}</button>
      </p>
      {creating && <EmmaView />}
      <OfficeView />
    </>
  )
}