import { useEffect, useState } from 'react'
import { api, ApiError } from './api'
import { FlowEditor } from './pages/FlowEditor'
import { ConnectionsPage, FlowsPage, RunDetail, RunsPage } from './pages/Pages'

type Me = { id: string; name: string; plan: { runsPerHour: number; maxSteps: number } }

const useHash = () => {
  const [hash, setHash] = useState(window.location.hash || '#/flows')
  useEffect(() => {
    const listener = () => setHash(window.location.hash || '#/flows')
    window.addEventListener('hashchange', listener)
    return () => window.removeEventListener('hashchange', listener)
  }, [])
  return hash
}

export function App() {
  const [me, setMe] = useState<Me | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hash = useHash()
  const navigate = (next: string) => {
    window.location.hash = next
  }

  useEffect(() => {
    api<Me>('GET', '/v1/me').then(setMe, (err: Error) =>
      setError(err instanceof ApiError && err.status === 401 ? 'Your session has ended. Sign in to the dashboard again.' : err.message),
    )
  }, [])

  if (error) {
    return <div className="page"><div className="banner error">{error}</div></div>
  }
  if (!me) {
    return null
  }

  const [route, query] = hash.slice(1).split('?')
  const parts = route.split('/').filter(Boolean)
  const params = new URLSearchParams(query ?? '')
  if (parts[0] === 'flows' && parts[1]) {
    return <FlowEditor key={parts[1]} flowId={parts[1]} onNavigate={navigate} />
  }
  let page: JSX.Element
  if (parts[0] === 'connections') {
    page = <ConnectionsPage />
  } else if (parts[0] === 'runs' && parts[1]) {
    page = <RunDetail runId={parts[1]} />
  } else if (parts[0] === 'runs') {
    page = <RunsPage flowId={params.get('flowId') ?? undefined} />
  } else {
    page = <FlowsPage onNavigate={navigate} />
  }
  const tab = (key: string, label: string) => (
    <a className={`tab ${parts[0] === key || (!parts[0] && key === 'flows') ? 'is-active' : ''}`} href={`#/${key}`}>
      {label}
    </a>
  )

  return (
    <div className="app">
      <header className="app-head">
        <div className="app-title">
          <h1>DAM Flows</h1>
          <span className="muted">
            Automate work on your media. Plan limits: {me.plan.runsPerHour} runs an hour, {me.plan.maxSteps} steps a run.
          </span>
        </div>
        <nav className="tabs">
          {tab('flows', 'Flows')}
          {tab('runs', 'Run history')}
          {tab('connections', 'Connected accounts')}
        </nav>
      </header>
      <main>{page}</main>
    </div>
  )
}
