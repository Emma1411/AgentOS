const overview = [
  { label: 'Agents actifs', value: '—', note: 'Connexion à venir' },
  { label: 'Exécutions aujourd’hui', value: '—', note: 'Données non connectées' },
  { label: 'Taux de réussite', value: '—', note: 'Données non connectées' },
]

export default function App() {
  return (
    <main className="dashboard-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Agent IA, accueil">
          <span className="brand-mark" aria-hidden="true">A</span>
          <span>agent<span className="brand-accent">.ia</span></span>
        </a>
        <span className="environment"><span className="status-dot" /> Espace local</span>
      </header>

      <section className="intro" aria-labelledby="page-title">
        <p className="eyebrow">SUPERVISION</p>
        <h1 id="page-title">Vue d’ensemble</h1>
        <p className="intro-copy">Suivez l’activité de vos agents et leurs exécutions depuis un seul endroit.</p>
      </section>

      <section className="metrics" aria-label="Indicateurs clés">
        {overview.map((item) => (
          <article className="metric-card" key={item.label}>
            <p className="metric-label">{item.label}</p>
            <p className="metric-value">{item.value}</p>
            <p className="metric-note">{item.note}</p>
          </article>
        ))}
      </section>

      <section className="activity-card" aria-labelledby="activity-title">
        <div className="activity-heading">
          <div>
            <p className="eyebrow">OBSERVABILITÉ</p>
            <h2 id="activity-title">Activité récente</h2>
          </div>
          <span className="soon-badge">En préparation</span>
        </div>
        <div className="empty-state">
          <span className="empty-icon" aria-hidden="true">↗</span>
          <h3>Les exécutions apparaîtront ici</h3>
          <p>Le tableau de bord sera relié au moteur d’agents dans une prochaine étape.</p>
        </div>
      </section>

      <footer className="footer">Projet open source · Tableau de bord en développement</footer>
    </main>
  )
}
