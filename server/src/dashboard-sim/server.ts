import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../shared/config'

type Session = { accountId: string; accountName: string; userId: string }

const COOKIE = 'ik_dashboard_sim'
const SESSION_SECRET = process.env.SESSION_SECRET ?? (process.env.NODE_ENV === 'production' ? '' : 'local-session-secret')
if (!SESSION_SECRET) throw new Error('Missing secret SESSION_SECRET')
const API_URL = process.env.API_URL ?? 'http://localhost:3000'
const WEB_URL = process.env.WEB_URL ?? 'http://localhost:8081'
const STATIC_DIR = process.env.STATIC_DIR ?? join(__dirname, '..', '..', 'static', 'dashboard-sim')
const ACCOUNTS = (process.env.DEMO_ACCOUNTS ?? 'demo:Demo Retail Co,acme:Acme Fashion')
  .split(',')
  .map((entry) => entry.split(':'))
  .map(([id, name]) => ({ id: id.trim(), name: (name ?? id).trim() }))

const app = Fastify({ logger: { level: 'info' }, bodyLimit: 2 * 1024 * 1024 })
app.removeAllContentTypeParsers()
app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))

const sign = (value: string) => createHmac('sha256', SESSION_SECRET).update(value).digest('base64url')

function readSession(request: FastifyRequest): Session | undefined {
  const raw = (request.headers.cookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1)
  if (!raw) return undefined
  const [payload, signature] = raw.split('.')
  const expected = Buffer.from(sign(payload ?? ''))
  if (!signature || Buffer.from(signature).length !== expected.length || !timingSafeEqual(Buffer.from(signature), expected)) return undefined
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Session
  } catch {
    return undefined
  }
}

function writeSession(reply: FastifyReply, session: Session | null) {
  if (!session) {
    reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
    return
  }
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url')
  reply.header('set-cookie', `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`)
}

const STATIC_TYPES: Record<string, string> = { css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)

const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/static/shell.css">`

function shell(session: Session, active: 'media' | 'flows', content: string, script = ''): string {
  const link = (key: string, href: string, label: string) => `<a class="nav-item${active === key ? ' is-active' : ''}" href="${href}">${label}</a>`
  return `<!doctype html><html lang="en"><head>${HEAD}<title>${active === 'flows' ? 'DAM Flows' : 'Media Library'} · ImageKit</title></head>
<body class="shell">
<aside class="sidebar">
  <div class="brand"><img src="/static/imagekit-logo.svg" alt="ImageKit"></div>
  <nav>
    ${link('media', '/media-library', 'Media Library')}
    ${link('flows', '/dam-flows', 'DAM Flows')}
  </nav>
  <div class="sim-note">Dashboard simulator for the UAT. The real dashboard replaces this frame.</div>
</aside>
<div class="main">
  <header class="topbar">
    <span class="account">${escapeHtml(session.accountName)}</span>
    <span class="muted">${escapeHtml(session.userId)}</span>
    <a class="link" href="/logout">Sign out</a>
  </header>
  ${content}
</div>
${script}
</body></html>`
}

function loginPage(error?: string): string {
  const options = ACCOUNTS.map((account) => `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} (${escapeHtml(account.id)})</option>`).join('')
  return `<!doctype html><html lang="en"><head>${HEAD}<title>Sign in · ImageKit</title></head>
<body class="login-page">
<form class="login-card" method="post" action="/login">
  <div class="brand"><img src="/static/imagekit-logo.svg" alt="ImageKit"></div>
  <h1>Sign in</h1>
  <p class="muted">Dashboard simulator. Pick the account to act as; the real dashboard uses its own login.</p>
  ${error ? `<div class="alert alert-error">${escapeHtml(error)}</div>` : ''}
  <label>Account<select name="accountId">${options}</select></label>
  <label>Your email<input name="userId" value="alex@example.com" required></label>
  <button class="btn btn-primary" type="submit">Sign in</button>
</form>
</body></html>`
}

async function forward(request: FastifyRequest, reply: FastifyReply, target: string, headers: Record<string, string>) {
  const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : ''
  const pass: Record<string, string> = {}
  for (const name of ['content-type', 'accept', 'if-none-match']) {
    const value = request.headers[name]
    if (typeof value === 'string') pass[name] = value
  }
  const response = await fetch(`${target}${query}`, {
    method: request.method,
    headers: { ...pass, ...headers },
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : (request.body as Buffer | undefined),
    redirect: 'manual',
  })
  reply.code(response.status)
  for (const name of ['content-type', 'cache-control', 'etag', 'location']) {
    const value = response.headers.get(name)
    if (value) reply.header(name, value)
  }
  return reply.send(Buffer.from(await response.arrayBuffer()))
}

const CUSTOMER_ROUTE = /^\/v1\/[A-Za-z0-9/_.-]*$/

function customerPath(url: string, mount: string): string | undefined {
  const path = url.split('?')[0].slice(mount.length)
  return CUSTOMER_ROUTE.test(path) && !path.includes('..') ? path : undefined
}

const serviceHeaders = (session: Session) => ({
  authorization: `Bearer ${config.serviceToken()}`,
  'x-ik-account-id': session.accountId,
  'x-ik-account-name': session.accountName,
  'x-ik-user-id': session.userId,
})

app.get('/health', async () => ({ ok: true }))

app.get('/login', async (_request, reply) => reply.type('text/html').send(loginPage()))

app.post('/login', async (request, reply) => {
  const form = new URLSearchParams((request.body as Buffer | undefined)?.toString('utf8') ?? '')
  const account = ACCOUNTS.find((candidate) => candidate.id === form.get('accountId'))
  const userId = (form.get('userId') ?? '').trim().slice(0, 120)
  if (!account || !userId) {
    return reply.type('text/html').code(400).send(loginPage('Choose an account and enter an email'))
  }
  writeSession(reply, { accountId: account.id, accountName: account.name, userId })
  return reply.redirect('/media-library')
})

app.get('/logout', async (_request, reply) => {
  writeSession(reply, null)
  return reply.redirect('/login')
})

app.get('/static/:file', async (request, reply) => {
  const file = (request.params as { file: string }).file
  const type = STATIC_TYPES[file.split('.').pop() ?? '']
  if (!/^[a-z-]+\.(css|js|svg)$/.test(file) || !type) return reply.code(404).send()
  const body = readFileSync(join(STATIC_DIR, file), 'utf8')
  return reply.type(type).header('cache-control', 'no-cache').send(body)
})

app.all('/hooks/*', async (request, reply) => forward(request, reply, `${API_URL}${request.url.split('?')[0]}`, {}))

app.get('/oauth/callback', async (request, reply) => forward(request, reply, `${API_URL}/oauth/callback`, {}))

app.register(async (scoped) => {
  scoped.addHook('preHandler', async (request, reply) => {
    const session = readSession(request)
    if (!session) {
      return request.url.includes('/api/') ? reply.code(401).send({ error: 'Signed out' }) : reply.redirect('/login')
    }
    ;(request as FastifyRequest & { session: Session }).session = session
  })
  const sessionOf = (request: FastifyRequest) => (request as FastifyRequest & { session: Session }).session

  scoped.get('/', async (_request, reply) => reply.redirect('/media-library'))

  scoped.get('/media-library', async (request, reply) =>
    reply.type('text/html').send(shell(sessionOf(request), 'media', '<main id="media-app" class="content"></main>', '<script src="/static/media-library.js"></script>')),
  )

  scoped.get('/dam-flows', async (request, reply) => {
    const hash = typeof (request.query as { open?: string }).open === 'string' ? `#${(request.query as { open: string }).open}` : ''
    return reply.type('text/html').send(shell(sessionOf(request), 'flows', `<iframe class="app-frame" title="DAM Flows" src="/dam-flows/app/${escapeHtml(hash)}"></iframe>`))
  })

  scoped.all('/dam-flows/api/*', async (request, reply) => {
    const path = customerPath(request.url, '/dam-flows/api')
    if (!path) return reply.code(404).send({ error: 'Not found' })
    return forward(request, reply, `${API_URL}${path}`, serviceHeaders(sessionOf(request)))
  })

  scoped.all('/media/api/*', async (request, reply) => {
    const path = customerPath(request.url, '/media/api')
    if (!path) return reply.code(404).send({ error: 'Not found' })
    return forward(request, reply, `${config.mediaApiUrl()}${path}`, serviceHeaders(sessionOf(request)))
  })

  scoped.get('/dam-flows/app', async (_request, reply) => reply.redirect('/dam-flows/app/'))

  scoped.get('/dam-flows/app/*', async (request, reply) => {
    const path = request.url.split('?')[0].slice('/dam-flows/app'.length) || '/'
    return forward(request, reply, `${WEB_URL}${path}`, {})
  })
})

app.listen({ host: '0.0.0.0', port: config.port('8080') }).catch((error) => {
  console.error(error)
  process.exit(1)
})
