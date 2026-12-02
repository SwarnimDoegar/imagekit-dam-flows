import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, ApiError } from './api'
import { FlowEditor } from './pages/FlowEditor'
import { ConnectionsPage, FlowRuns, FlowsPage, RunsPage } from './pages/Pages'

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
    return <div className="pad"><div className="banner error">{error}</div></div>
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
  if (parts[0] === 'runs' && (parts[1] || params.get('flowId'))) {
    return <FlowRuns key="flow-runs" flowId={params.get('flowId') ?? undefined} runId={parts[1]} />
  }
  let page: JSX.Element
  if (parts[0] === 'connections') {
    page = <ConnectionsPage />
  } else if (parts[0] === 'runs') {
    page = <RunsPage />
  } else {
    page = <FlowsPage onNavigate={navigate} />
  }
  const tab = (key: string, label: string) => (
    <a className={`tab ${parts[0] === key || (!parts[0] && key === 'flows') ? 'is-active' : ''}`} href={`#/${key}`} aria-current={parts[0] === key || (!parts[0] && key === 'flows') ? 'page' : undefined}>
      {label}
    </a>
  )

  return (
    <div className="app">
      <header className="app-head">
        <div className="app-title">
          <h1>Flows</h1>
          <span className="muted">
            Automate work on your media · {me.plan.runsPerHour} runs an hour · {me.plan.maxSteps} steps a run
          </span>
        </div>
        <span className="spacer" />
        <button className="primary" onClick={() => navigate('#/flows/new')}>
          <Plus />
          Create flow
        </button>
      </header>
      <nav className="tabs" aria-label="Sections">
        {tab('flows', 'Flows')}
        {tab('connections', 'Connections')}
        {tab('runs', 'Runs')}
      </nav>
      <main>{page}</main>
    </div>
  )
}
