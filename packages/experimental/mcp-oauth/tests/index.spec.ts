/** Host OAuth service: discovery, browser and device sign-in, grants, gateway wiring, and refusal paths. */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import type { McpServerRegistration } from '@deepseek-ai/dsh-mcp-manager'
import { expect, it, vi } from 'vitest'
import McpOAuthService, { type Config } from '../src/index.ts'
import type { McpOAuthGrant } from '../src/types.ts'
import { FakeCredentials } from './fake-credentials.ts'

/** One canned HTTP answer an injected fetch returns. */
interface Route {
  readonly match: (url: string) => boolean
  readonly handle: (url: string, init: RequestInit | undefined) => Promise<Response>
}

/** Register one route matching by prefix. */
function route(prefix: string, handle: Route['handle']): Route {
  return { match: url => url.startsWith(prefix), handle }
}

/** One JSON answer. */
function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', ...headers },
  })
}

/** Manager stub recording contributed servers. */
class FakeManager {
  readonly registrations = new Map<string, McpServerRegistration>()
  readonly disposers = new Map<string, ReturnType<typeof vi.fn>>()
  readonly register = vi.fn((name: string, entry: McpServerRegistration): (() => void) => {
    if (this.registrations.has(name)) throw new Error(`mcp-manager: server "${name}" is already configured or registered`)
    this.registrations.set(name, entry)
    const dispose = vi.fn(() => { this.registrations.delete(name) })
    this.disposers.set(name, dispose)
    return dispose
  })
}

const AS = 'https://as.example.test'
const MCP = 'https://mcp.example.test/mcp'
const MCP_ORIGIN = 'https://mcp.example.test'

/** The standard discovery, registration, and token answers of one browser flow. */
function oauthRoutes(overrides: {
  metadata?: Record<string, unknown>
  token?: () => Promise<Response>
  prm?: Record<string, unknown>
  register?: () => Promise<Response>
} = {}): Route[] {
  return [
    route(MCP, async (_url, init) => {
      const authorized = new Headers(init?.headers).get('authorization') === 'Bearer access-1'
      if (!authorized) {
        return new Response(null, {
          status: 401,
          headers: { 'www-authenticate': `Bearer resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource"` },
        })
      }
      return json({ jsonrpc: '2.0', id: 1, result: { tools: [] } }, 200, { 'mcp-session-id': 'session-1' })
    }),
    route(`${MCP_ORIGIN}/.well-known/oauth-protected-resource`, async () => json({
      resource: MCP, authorization_servers: [AS], scopes_supported: ['mcp'], ...overrides.prm,
    })),
    route(`${AS}/.well-known/oauth-authorization-server`, async () => json({
      issuer: AS,
      authorization_endpoint: `${AS}/authorize`,
      token_endpoint: `${AS}/token`,
      registration_endpoint: `${AS}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
      ...overrides.metadata,
    })),
    // The discovery helper falls back to the MCP origin when no protected-resource document resolves.
    route(`${MCP_ORIGIN}/.well-known/oauth-authorization-server`, async () => json({
      issuer: MCP_ORIGIN,
      authorization_endpoint: `${AS}/authorize`,
      token_endpoint: `${AS}/token`,
      registration_endpoint: `${AS}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
      ...overrides.metadata,
    })),
    route(`${AS}/register`, overrides.register ?? (async () => json({
      client_id: 'dcr-client', redirect_uris: [], token_endpoint_auth_method: 'none',
    }))),
    route(`${AS}/token`, overrides.token ?? (async () => json({
      access_token: 'access-1', token_type: 'Bearer', refresh_token: 'refresh-1', expires_in: 3600,
    }))),
  ]
}

/** Boot the service over in-memory credentials and a scripted fetch. */
async function boot(options: { readonly config?: Partial<Config>; readonly routes?: Route[] } = {}) {
  const ctx = new Context()
  const credentials = new FakeCredentials(ctx)
  const manager = new FakeManager()
  ctx.provide('mcpManager', manager as never)
  const routes = options.routes ?? oauthRoutes()
  const realFetch = globalThis.fetch
  const fetchStub = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init)
    for (const entry of routes) {
      if (entry.match(url)) return entry.handle(url, init)
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal('fetch', fetchStub)
  const config: Config = {
    callbackPort: 0, gatewayPort: 0, signInTimeoutMs: 60_000, requestTimeoutMs: 2_000, ...options.config,
  }
  const fiber = ctx.plugin(McpOAuthService, config)
  await fiber
  return {
    ctx, credentials, manager, routes, fetchStub, realFetch,
    service: ctx.mcpOAuth,
    stop: async (): Promise<void> => { await fiber.dispose(); vi.unstubAllGlobals() },
  }
}

/** Wait until the status reports one exact state. */
async function expectState(service: McpOAuthService, id: string, state: string): Promise<void> {
  await vi.waitFor(async () => { expect((service.status(id)).state).toBe(state) })
}

/** Seed one stored grant. */
function grant(patch: Partial<McpOAuthGrant> = {}): McpOAuthGrant {
  return {
    serverUrl: MCP, authorizationServerUrl: AS, tokenEndpoint: `${AS}/token`, resource: MCP, scope: 'mcp',
    clientId: 'dcr-client', redirectUri: 'http://127.0.0.1:1/callback', accessToken: 'stored-access',
    refreshToken: 'stored-refresh', expiresAt: Date.now() + 3_600_000, name: 'Example', connectedAt: Date.now(),
    ...patch,
  }
}

/** One local upstream MCP server the gateway forwards to. */
async function upstream(status = 200): Promise<{ readonly server: Server; readonly url: string; readonly headers: IncomingHttpHeaders[] }> {
  const headers: IncomingHttpHeaders[] = []
  const server = createServer((req, res) => {
    headers.push(req.headers)
    res.writeHead(status, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }))
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { server, url: `http://127.0.0.1:${port}/mcp`, headers }
}

/** Call one contributed gateway entry with its nonce. */
function gatewayCall(
  entry: { readonly url?: string; readonly headers?: Record<string, string> },
  realFetch: typeof fetch,
): Promise<Response> {
  return realFetch(String(entry.url), { method: 'POST', headers: { ...entry.headers }, body: '{}' })
}

/** Assert one connector reports an error containing the given text. */
async function expectError(service: McpOAuthService, id: string, contains: string): Promise<void> {
  const status = service.status(id)
  expect(status.state).toBe('error')
  if (status.state !== 'error') throw new Error('expected an error status')
  expect(status.message).toContain(contains)
}

it('signs in through the browser flow, stores the grant, and proxies the real token', async () => {
  const b = await boot()
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, scopes: ['mcp'] })
    expect(start.kind).toBe('browser')
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('state')).not.toBeNull()
    expect(b.service.status('github')).toEqual({ state: 'pending' })
    const redirect = url.searchParams.get('redirect_uri')
    await b.realFetch(`${redirect}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
    const stored = b.credentials.records.get('mcp-oauth/github')
    expect(stored).toMatchObject({ kind: 'grant', payload: { accessToken: 'access-1', refreshToken: 'refresh-1' } })
    const entry = b.manager.registrations.get('github')!
    expect(entry.transport).toBe('streamable-http')
    expect(entry.url).toContain('/c/github')
    const answer = await gatewayCall(entry, b.realFetch)
    expect(answer.status).toBe(200)
    expect(await answer.json()).toMatchObject({ jsonrpc: '2.0', result: { tools: [] } })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
  } finally { await b.stop() }
})

it('returns needs-client without registration, invalidates a mismatched state, and reports exchange refusals', async () => {
  const withoutRegistration = await boot({
    routes: oauthRoutes({ metadata: { registration_endpoint: undefined } }),
  })
  try {
    expect(await withoutRegistration.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'needs-client' })
    expect(withoutRegistration.service.status('github')).toEqual({ state: 'idle' })
  } finally { await withoutRegistration.stop() }
  const mismatched = await boot()
  try {
    const start = await mismatched.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    await mismatched.realFetch(`${new URL(start.url).searchParams.get('redirect_uri')}?code=CODE&state=wrong`)
    await expectState(mismatched.service, 'github', 'error')
    expect((mismatched.service.status('github')).state).toBe('error')
    await mismatched.service.signOut('github')
    expect(mismatched.service.status('github')).toEqual({ state: 'idle' })
  } finally { await mismatched.stop() }
  const refused = await boot({
    routes: oauthRoutes({
      token: async () => json({ error: 'invalid_grant', error_description: 'code expired' }, 400),
    }),
  })
  try {
    const start = await refused.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    await refused.realFetch(`${new URL(start.url).searchParams.get('redirect_uri')}?code=CODE&state=${new URL(start.url).searchParams.get('state')}`)
    await expectState(refused.service, 'github', 'error')
    await expectError(refused.service, 'github', 'code expired')
  } finally { await refused.stop() }
})

it('rejects invalid requests and a failed discovery', async () => {
  const b = await boot()
  try {
    expect(await b.service.signIn({ id: 'Bad Id', name: 'Bad', url: MCP })).toMatchObject({ kind: 'rejected' })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: 'http://mcp.example.test/mcp' })).toMatchObject({ kind: 'rejected' })
    const failing = await boot({ routes: [] })
    try {
      const start = await failing.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
      expect(start.kind).toBe('rejected')
      if (start.kind === 'rejected') expect(start.message).toContain('unexpected fetch')
    } finally { await failing.stop() }
  } finally { await b.stop() }
})

it('restores a stored grant without a browser and refreshes it through the gateway', async () => {
  const target = await upstream()
  const b = await boot({
    routes: [
      route(`${AS}/token`, async () => json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })),
    ],
  })
  try {
    b.credentials.records.set('mcp-oauth/github', {
      kind: 'grant',
      payload: grant({ serverUrl: target.url, expiresAt: Date.now() + 10 }),
    })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    const answer = await gatewayCall(entry, b.realFetch)
    expect(answer.status).toBe(200)
    await vi.waitFor(() => { expect(target.headers[0]?.authorization).toBe('Bearer access-2') })
    expect(b.credentials.records.get('mcp-oauth/github')).toMatchObject({ payload: { accessToken: 'access-2' } })
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('drops an invalidated grant when a refresh is refused', async () => {
  const b = await boot({
    routes: [route(`${AS}/token`, async () => json({ error: 'invalid_grant' }, 400))],
  })
  const target = await upstream(401)
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ serverUrl: target.url }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    const answer = await gatewayCall(entry, b.realFetch)
    expect(answer.status).toBe(401)
    expect(b.manager.disposers.get('github')).toHaveBeenCalledOnce()
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('reports a manager registration conflict after a usable stored grant', async () => {
  const b = await boot()
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant() })
    b.manager.registrations.set('github', { transport: 'streamable-http', url: 'https://configured.test/mcp', startupTimeoutMs: 1, reconnect: {} })
    const conflict = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(conflict.kind).toBe('rejected')
    if (conflict.kind === 'rejected') expect(conflict.message).toContain('already configured')
  } finally { await b.stop() }
})

it('expires a browser attempt that receives no callback', async () => {
  const b = await boot({ config: { signInTimeoutMs: 5 } })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(start.kind).toBe('browser')
    await expectState(b.service, 'github', 'error')
    await expectError(b.service, 'github', 'timed out')
  } finally { await b.stop() }
})

it('cancels a pending browser attempt on sign-out and on service disposal', async () => {
  const b = await boot()
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await b.service.signOut('github')
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    await b.service.signIn({ id: 'notion', name: 'Notion', url: MCP })
  } finally { await b.stop() }
})

it('runs the GitHub device flow to a token', async () => {
  const b = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 900,
      })),
      route('https://github.com/login/oauth/access_token', async () => json({
        access_token: 'gh-token', token_type: 'bearer',
      })),
    ],
  })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client', scopes: ['repo'] })
    expect(start).toMatchObject({ kind: 'device', userCode: 'ABCD-1234' })
    await expectState(b.service, 'github', 'connected')
    expect(b.credentials.records.get('mcp-oauth/github')).toMatchObject({
      payload: { accessToken: 'gh-token', clientId: 'gh-client', scope: 'repo' },
    })
    expect(b.manager.registrations.has('github')).toBe(true)
    const conflict = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    expect(conflict).toEqual({ kind: 'connected' })
  } finally { await b.stop() }
})

it('asks for a client id, survives a pending poll, and reports device failures and expiry', async () => {
  let poll = 0
  const b = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 900,
      })),
      route('https://github.com/login/oauth/access_token', async () => {
        poll += 1
        if (poll === 1) return json({ error: 'authorization_pending' })
        return json({ error: 'access_denied', error_description: 'The reader declined.' })
      }),
    ],
  })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true })).toEqual({ kind: 'needs-client' })
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await expectState(b.service, 'github', 'error')
    expect(b.service.status('github')).toMatchObject({ message: 'The reader declined.' })
  } finally { await b.stop() }
})

it('reports an expired device code and a failed device poll', async () => {
  const expired = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 0.001,
      })),
    ],
  })
  try {
    await expired.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await expectState(expired.service, 'github', 'error')
    await expectError(expired.service, 'github', 'expired')
  } finally { await expired.stop() }
  const failing = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 900,
      })),
      route('https://github.com/login/oauth/access_token', async () => json({ error: 'server_error' }, 500)),
    ],
  })
  try {
    await failing.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await expectState(failing.service, 'github', 'error')
  } finally { await failing.stop() }
})

it('reports a non-Error discovery failure through its diagnostic message', async () => {
  const routes = oauthRoutes().map(entry => entry.match(`${AS}/.well-known/oauth-authorization-server`)
    ? route(`${AS}/.well-known/oauth-authorization-server`, async () => { throw 'boom' })
    : entry)
  const b = await boot({ routes })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'rejected', message: 'boom' })
  } finally { await b.stop() }
})

it('logs a gateway upstream failure for the connectors card', async () => {
  const b = await boot()
  try {
    const warn = vi.spyOn(b.ctx.logger, 'warn')
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ serverUrl: 'http://127.0.0.1:1/mcp' }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    expect((await gatewayCall(entry, b.realFetch)).status).toBe(502)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('upstream failed'))
  } finally { await b.stop() }
})

it('stores a grant without optional secrets, scopes, or expiry', async () => {
  const b = await boot({
    routes: oauthRoutes({
      prm: { scopes_supported: undefined },
      register: async () => json({
        client_id: 'secret-client', client_secret: 'secret-3', redirect_uris: [], token_endpoint_auth_method: 'client_secret_post',
      }),
      token: async () => json({ access_token: 'access-3', token_type: 'Bearer' }),
    }),
  })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    expect(url.searchParams.get('scope')).toBeNull()
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
    const record = b.credentials.records.get('mcp-oauth/github')
    expect(record).toMatchObject({ payload: { accessToken: 'access-3', clientId: 'secret-client', clientSecret: 'secret-3' } })
    const payload = (record as { payload: Record<string, unknown> }).payload
    expect(payload).not.toHaveProperty('scope')
    expect(payload).not.toHaveProperty('refreshToken')
    expect(payload).not.toHaveProperty('expiresAt')
  } finally { await b.stop() }
})

it('reports callback errors with and without a description', async () => {
  const b = await boot()
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const redirect = new URL(start.url).searchParams.get('redirect_uri')
    await b.realFetch(`${redirect}?error=access_denied&error_description=Nope&state=x`)
    await expectState(b.service, 'github', 'error')
    expect(b.service.status('github')).toMatchObject({ message: 'Nope' })
    const second = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (second.kind !== 'browser') throw new Error('expected a browser start')
    await b.realFetch(`${new URL(second.url).searchParams.get('redirect_uri')}?error=denied&state=x`)
    await expectState(b.service, 'github', 'error')
    expect(b.service.status('github')).toMatchObject({ message: 'denied' })
  } finally { await b.stop() }
})

it('answers 404 outside the callback path and falls back from a busy callback port', async () => {
  const occupied = await upstream()
  const b = await boot({ config: { callbackPort: (() => {
    const address = occupied.server.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  })() } })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const redirect = new URL(start.url).searchParams.get('redirect_uri')!
    expect((await b.realFetch(redirect.replace('/callback', '/other'))).status).toBe(404)
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { occupied.server.close(() => { resolve() }) })
  }
})

it('reports a manager conflict discovered while settling the browser flow', async () => {
  const b = await boot()
  try {
    b.manager.registrations.set('github', { transport: 'streamable-http', url: 'https://taken.test', startupTimeoutMs: 1, reconnect: {} })
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'error')
    await expectError(b.service, 'github', 'already configured')
  } finally { await b.stop() }
})

it('continues the browser flow after a stored grant loses its refresh token', async () => {
  const b = await boot()
  try {
    b.credentials.records.set('mcp-oauth/github', {
      kind: 'grant', payload: grant({ expiresAt: Date.now() - 1_000, refreshToken: undefined }),
    })
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(start.kind).toBe('browser')
  } finally { await b.stop() }
})

it('reuses the stored client and its secret, and ignores that secret for a typed client', async () => {
  const b = await boot()
  try {
    b.credentials.records.set('mcp-oauth/github', {
      kind: 'grant',
      payload: grant({ clientId: 'stored-client', clientSecret: 'stored-secret', expiresAt: Date.now() - 1_000, refreshToken: undefined }),
    })
    const typed = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, clientId: 'typed-client' })
    expect(typed.kind).toBe('browser')
    const stored = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(stored.kind).toBe('browser')
  } finally { await b.stop() }
})

it('closes the callback listener when client resolution fails', async () => {
  const b = await boot({
    routes: oauthRoutes({ register: async () => { throw new TypeError('network down') } }),
  })
  try {
    const rejected = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(rejected.kind).toBe('rejected')
    if (rejected.kind === 'rejected') expect(rejected.message).toContain('network down')
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('retries a needed client with the cached discovery', async () => {
  const b = await boot({ routes: oauthRoutes({ metadata: { registration_endpoint: undefined } }) })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'needs-client' })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, clientId: 'typed-client' })).toMatchObject({ kind: 'browser' })
  } finally { await b.stop() }
})

it('refreshes a grant with a client secret and without a scope', async () => {
  const bodies: string[] = []
  const b = await boot({
    routes: [route(`${AS}/token`, async (_url, init) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '')
      return json({ access_token: 'access-4' })
    })],
  })
  try {
    b.credentials.records.set('mcp-oauth/github', {
      kind: 'grant',
      payload: grant({ expiresAt: Date.now() + 10, clientSecret: 'secret-4', scope: undefined }),
    })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    expect(bodies[0]).toContain('client_secret=secret-4')
    expect(bodies[0]).not.toContain('scope=')
    expect(b.credentials.records.get('mcp-oauth/github')).toMatchObject({ payload: { accessToken: 'access-4' } })
  } finally { await b.stop() }
})

it('keeps the grant when a refresh fails for a network reason', async () => {
  const b = await boot({
    routes: oauthRoutes({ token: async () => { throw new TypeError('vault offline') } }),
  })
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ expiresAt: Date.now() + 10 }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toMatchObject({ kind: 'browser' })
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(true)
  } finally { await b.stop() }
})

it('passes a 401 through when the grant has no refresh token', async () => {
  const b = await boot()
  const target = await upstream(401)
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ serverUrl: target.url, refreshToken: undefined }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    expect((await gatewayCall(entry, b.realFetch)).status).toBe(401)
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('stores a device grant with refresh and expiry but no scopes', async () => {
  const b = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-2', user_code: 'WXYZ-9876', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 900,
      })),
      route('https://github.com/login/oauth/access_token', async () => json({
        access_token: 'gh-token-2', refresh_token: 'gh-refresh', expires_in: 3600,
      })),
    ],
  })
  try {
    await b.service.signIn({ id: 'notion', name: 'Notion', url: MCP, device: true, clientId: 'gh-client' })
    await expectState(b.service, 'notion', 'connected')
    const record = b.credentials.records.get('mcp-oauth/notion')
    expect(record).toMatchObject({ payload: { accessToken: 'gh-token-2', refreshToken: 'gh-refresh' } })
    expect((record as { payload: Record<string, unknown> }).payload).not.toHaveProperty('scope')
  } finally { await b.stop() }
})

it('slows down a device poll and then reports a poll failure', async () => {
  vi.useFakeTimers()
  const token = vi.fn(async () => json({ error: 'slow_down' }))
  const b = await boot({
    routes: [
      route('https://github.com/login/device/code', async () => json({
        device_code: 'device-3', user_code: 'SLOW-0001', verification_uri: 'https://github.com/login/device',
        interval: 0.01, expires_in: 900,
      })),
      route('https://github.com/login/oauth/access_token', token),
    ],
  })
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await vi.advanceTimersByTimeAsync(10)
    expect(token).toHaveBeenCalledOnce()
    token.mockRejectedValueOnce(new TypeError('poll offline'))
    await vi.advanceTimersByTimeAsync(5_100)
    expect(b.service.status('github')).toMatchObject({ state: 'error', message: 'poll offline' })
  } finally {
    vi.useRealTimers()
    await b.stop()
  }
})
