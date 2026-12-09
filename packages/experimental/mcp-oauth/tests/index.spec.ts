/** Host OAuth service: discovery, browser and device sign-in, grants, gateway wiring, and refusal paths. */
import { createServer, type IncomingHttpHeaders, Server } from 'node:http'
import { connect } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import type { McpServerRegistration } from '@deepseek-ai/dsh-mcp-manager'
import { expect, it, vi } from 'vitest'
import McpOAuthService, { type Config } from '../src/index.ts'
import { parseGrant } from '../src/grants.ts'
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
  token?: (url: string, init?: RequestInit) => Promise<Response>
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

/** One controlled promise for lifecycle races. */
function deferred<T>(): PromiseWithResolvers<T> {
  return Promise.withResolvers<T>()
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
    if (redirect === null) throw new Error('expected a redirect uri')
    await b.realFetch(`${redirect}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
    await expect(b.realFetch(redirect)).rejects.toThrow()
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

it('shares one nonzero gateway bind across concurrent browser completions', async () => {
  const b = await boot()
  try {
    const starts = await Promise.all([
      b.service.signIn({ id: 'github', name: 'GitHub', url: MCP }),
      b.service.signIn({ id: 'notion', name: 'Notion', url: MCP }),
    ])
    await Promise.all(starts.map(async (start) => {
      if (start.kind !== 'browser') throw new Error('expected a browser start')
      const url = new URL(start.url)
      await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    }))
    await Promise.all([expectState(b.service, 'github', 'connected'), expectState(b.service, 'notion', 'connected')])
    const urls = [b.manager.registrations.get('github')!.url, b.manager.registrations.get('notion')!.url]
    const ports = urls.map(url => new URL(url!).port)
    expect(ports[0]).not.toBe('0')
    expect(ports[1]).toBe(ports[0])
  } finally { await b.stop() }
})

it('does not register a port-zero gateway after a failed bind and retries later', async () => {
  const occupied = await upstream()
  const address = occupied.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const b = await boot({ config: { gatewayPort: port } })
  try {
    const complete = async (): Promise<void> => {
      const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
      if (start.kind !== 'browser') throw new Error('expected a browser start')
      const url = new URL(start.url)
      await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    }
    await complete()
    await expectError(b.service, 'github', 'EADDRINUSE')
    expect(b.manager.registrations.has('github')).toBe(false)
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
    await new Promise<void>((resolve) => { occupied.server.close(() => { resolve() }) })
    await complete()
    await expectState(b.service, 'github', 'connected')
    expect(new URL(b.manager.registrations.get('github')!.url!).port).not.toBe('0')
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { occupied.server.close(() => { resolve() }) })
  }
})

it('returns needs-client without registration, invalidates a mismatched state, and reports exchange refusals', async () => {
  const withoutRegistration = await boot({
    routes: oauthRoutes({ metadata: { registration_endpoint: undefined } }),
  })
  try {
    const needed = await withoutRegistration.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(needed).toMatchObject({ kind: 'needs-client', tokenEndpointAuthMethod: 'none' })
    expect(needed.kind).toBe('needs-client')
    if (needed.kind === 'needs-client') expect(needed.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/u)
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

it.each(['cancel', 'signOut', 'dispose'] as const)('%s aborts and awaits an in-flight gateway refresh', async (operation) => {
  const target = await upstream(401)
  const refreshGate = deferred<Response>()
  let refreshSignal: AbortSignal | null | undefined
  const b = await boot({ routes: [route(`${AS}/token`, async (_url, init) => {
    refreshSignal = init?.signal
    return await refreshGate.promise
  })] })
  let stopped = false
  try {
    const stored = { kind: 'grant' as const, payload: grant({ serverUrl: target.url }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const request = gatewayCall(b.manager.registrations.get('github')!, b.realFetch).catch(() => undefined)
    await vi.waitFor(() => { expect(refreshSignal).toBeDefined() })
    const retiring = operation === 'dispose'
      ? b.stop().then(() => { stopped = true })
      : b.service[operation]('github')
    await vi.waitFor(() => { expect(refreshSignal?.aborted).toBe(true) })
    refreshGate.resolve(json({ access_token: 'late-access', refresh_token: 'late-refresh' }))
    await retiring
    await request
    if (operation === 'cancel') {
      expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
      expect(b.manager.registrations.has('github')).toBe(true)
    } else if (operation === 'signOut') {
      expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
      expect(b.manager.registrations.has('github')).toBe(false)
    } else {
      expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
      expect(b.manager.registrations.has('github')).toBe(false)
    }
  } finally {
    if (!stopped) await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('shares one in-flight refresh between concurrent gateway requests', async () => {
  const refreshGate = deferred<Response>()
  const target = await upstream(401)
  const b = await boot({ routes: [route(`${AS}/token`, () => refreshGate.promise)] })
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ serverUrl: target.url }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    const requests = [gatewayCall(entry, b.realFetch), gatewayCall(entry, b.realFetch)]
    await vi.waitFor(() => { expect(b.fetchStub.mock.calls.filter(([input]) => String(input) === `${AS}/token`)).toHaveLength(1) })
    refreshGate.resolve(json({ access_token: 'access-2' }))
    expect((await Promise.all(requests)).map(answer => answer.status)).toEqual([401, 401])
    expect(b.fetchStub.mock.calls.filter(([input]) => String(input) === `${AS}/token`)).toHaveLength(1)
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

it('cancels a pending attempt without deleting a stored grant and clears its last error', async () => {
  const b = await boot({ config: { signInTimeoutMs: 5 } })
  try {
    const stored = { kind: 'grant' as const, payload: grant({ expiresAt: Date.now() - 1, refreshToken: undefined }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(b.service.status('github')).toEqual({ state: 'pending' })
    await b.service.cancel('github')
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)

    await b.service.signIn({ id: 'notion', name: 'Notion', url: MCP })
    await expectState(b.service, 'notion', 'error')
    await b.service.cancel('notion')
    expect(b.service.status('notion')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('restores the pre-existing grant when cancellation wins after finish writes', async () => {
  const b = await boot()
  try {
    const stored = { kind: 'grant' as const, payload: grant({ expiresAt: Date.now() - 1, refreshToken: undefined }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    const modify = b.credentials.modifyRecord.bind(b.credentials)
    const written = deferred<undefined>()
    const release = deferred<undefined>()
    let held = false
    vi.spyOn(b.credentials, 'modifyRecord').mockImplementation(async (key, mutate) => {
      const record = await modify(key, mutate)
      if (String(key) === 'mcp-oauth/github' && !held) {
        held = true
        written.resolve(undefined)
        await release.promise
      }
      return record
    })
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await written.promise
    expect(b.credentials.records.get('mcp-oauth/github')).toMatchObject({ payload: { accessToken: 'access-1' } })
    const cancelling = b.service.cancel('github')
    release.resolve(undefined)
    await cancelling
    expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
    expect(b.manager.registrations.has('github')).toBe(false)
    expect(b.service.status('github')).toEqual({ state: 'idle' })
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

it('closes an active partial callback connection on cancel', async () => {
  const b = await boot()
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const redirect = new URL(new URL(start.url).searchParams.get('redirect_uri')!)
    const socket = connect(Number(redirect.port), '127.0.0.1')
    const closed = deferred<undefined>()
    socket.once('close', () => { closed.resolve(undefined) })
    socket.on('error', () => { closed.resolve(undefined) })
    await new Promise<void>((resolve) => { socket.once('connect', () => { resolve() }) })
    socket.write('GET /callback HTTP/1.1\r\nHost: 127.0.0.1\r\n')
    await b.service.cancel('github')
    await closed.promise
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('bounds callback listener teardown when its close callback never settles', async () => {
  const b = await boot()
  const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
  if (start.kind !== 'browser') throw new Error('expected a browser start')
  const attempts = Reflect.get(b.service, 'attempts') as Map<string, unknown>
  const listenerOf = Reflect.get(b.service, 'listenerOf') as (attempt: unknown) => Server
  const listener = listenerOf.call(b.service, attempts.get('github'))
  const close = listener.close.bind(listener)
  listener.close = () => listener
  vi.useFakeTimers()
  try {
    let settled = false
    const cancelling = b.service.cancel('github').then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(1_000)
    await cancelling
    expect(settled).toBe(true)
  } finally {
    listener.close = close
    vi.useRealTimers()
    await new Promise<void>((resolve) => { listener.close(() => { resolve() }) })
    await b.stop()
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
    const needed = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(needed).toMatchObject({ kind: 'needs-client', tokenEndpointAuthMethod: 'none' })
    expect(needed.kind).toBe('needs-client')
    if (needed.kind === 'needs-client') expect(needed.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/u)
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

it.each([
  { label: 'authorization endpoint', metadata: { authorization_endpoint: undefined } },
  { label: 'token endpoint', metadata: { token_endpoint: undefined } },
  { label: 'S256 PKCE support', metadata: { code_challenge_methods_supported: undefined } },
  { label: 'a supported PKCE method', metadata: { code_challenge_methods_supported: ['plain'] } },
])('returns unsupported when the $label is missing', async ({ metadata }) => {
  const b = await boot({ routes: oauthRoutes({ metadata }) })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toMatchObject({ kind: 'unsupported' })
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('returns unsupported when no authorization-server metadata resolves', async () => {
  const b = await boot({ routes: [
    route(MCP, async () => new Response('', { status: 401 })),
    route(`${MCP_ORIGIN}/.well-known/oauth-protected-resource`, async () => json({ resource: MCP, authorization_servers: [AS] })),
    route(`${AS}/.well-known/`, async () => new Response('', { status: 404 })),
  ] })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toMatchObject({ kind: 'unsupported' })
  } finally { await b.stop() }
})

it.each([400, 429, 500])('classifies dynamic registration status %i at the Host boundary', async (status) => {
  const b = await boot({ routes: oauthRoutes({ register: async () => json({ error: 'registration refused' }, status) }) })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (status === 400) {
      expect(start).toMatchObject({ kind: 'needs-client', tokenEndpointAuthMethod: 'none' })
    } else {
      expect(start.kind).toBe('rejected')
      expect(b.service.status('github')).toEqual({ state: 'idle' })
    }
  } finally { await b.stop() }
})

it('reuses the callback listener and discovery when a needed client is continued', async () => {
  const b = await boot({ routes: oauthRoutes({ metadata: { registration_endpoint: undefined } }) })
  try {
    const needed = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (needed.kind !== 'needs-client' || needed.redirectUri === undefined) throw new Error('expected manual client setup')
    const discoveryCalls = b.fetchStub.mock.calls.filter(([input]) => String(input).includes('/.well-known/')).length
    const registrationCalls = b.fetchStub.mock.calls.filter(([input]) => String(input) === `${AS}/register`).length
    const started = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, clientId: 'typed-client' })
    if (started.kind !== 'browser') throw new Error('expected a browser start')
    expect(new URL(started.url).searchParams.get('redirect_uri')).toBe(needed.redirectUri)
    expect(b.fetchStub.mock.calls.filter(([input]) => String(input).includes('/.well-known/'))).toHaveLength(discoveryCalls)
    expect(b.fetchStub.mock.calls.filter(([input]) => String(input) === `${AS}/register`)).toHaveLength(registrationCalls)
  } finally { await b.stop() }
})

it.each(['cancel', 'signOut', 'dispose'] as const)('closes a retained callback listener on %s', async (operation) => {
  const b = await boot({ routes: oauthRoutes({ metadata: { registration_endpoint: undefined } }) })
  let stopped = false
  try {
    const needed = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (needed.kind !== 'needs-client' || needed.redirectUri === undefined) throw new Error('expected manual client setup')
    if (operation === 'dispose') {
      await b.stop()
      stopped = true
    } else {
      await b.service[operation]('github')
    }
    await expect(b.realFetch(needed.redirectUri)).rejects.toThrow()
  } finally {
    if (!stopped) await b.stop()
  }
})

it('reports starting and cancels discovery before it can publish a late result', async () => {
  const gate = deferred<Response>()
  let discoverySignal: AbortSignal | null | undefined
  const routes = oauthRoutes()
  routes[0] = route(MCP, async (_url, init) => {
    discoverySignal = init?.signal
    return await gate.promise
  })
  const b = await boot({ routes })
  try {
    const starting = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await expectState(b.service, 'github', 'starting')
    await vi.waitFor(() => { expect(discoverySignal).toBeDefined() })
    const cancelling = b.service.cancel('github')
    gate.resolve(new Response('', { status: 401 }))
    expect(await starting).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    await cancelling
    expect(discoverySignal?.aborted).toBe(true)
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.manager.registrations.size).toBe(0)
  } finally { await b.stop() }
})

it('rejects a stale start after a newer attempt replaces it', async () => {
  const firstGate = deferred<Response>()
  let probes = 0
  const routes = oauthRoutes()
  routes[0] = route(MCP, async () => {
    probes += 1
    return probes === 1 ? await firstGate.promise : new Response('', { status: 401 })
  })
  const b = await boot({ routes })
  try {
    const first = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await vi.waitFor(() => { expect(probes).toBe(1) })
    const second = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    firstGate.resolve(new Response('', { status: 401 }))
    expect(await first).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    expect((await second).kind).toBe('browser')
    expect(b.service.status('github')).toEqual({ state: 'pending' })
  } finally { await b.stop() }
})

it('cancels client registration before a late refusal can publish needs-client', async () => {
  const gate = deferred<Response>()
  const b = await boot({ routes: oauthRoutes({ register: () => gate.promise }) })
  try {
    const starting = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await expectState(b.service, 'github', 'starting')
    const cancelling = b.service.cancel('github')
    gate.resolve(json({ error: 'refused' }, 400))
    expect(await starting).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    await cancelling
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('aborts an in-flight browser code exchange and prevents its late grant', async () => {
  const gate = deferred<Response>()
  const b = await boot({ routes: oauthRoutes({ token: () => gate.promise }) })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await vi.waitFor(() => { expect(b.fetchStub.mock.calls.some(([input]) => String(input) === `${AS}/token`)).toBe(true) })
    const cancelling = b.service.cancel('github')
    gate.resolve(json({ access_token: 'late-token', refresh_token: 'late-refresh' }))
    await cancelling
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
  } finally { await b.stop() }
})

it('ignores a callback carrying a retired attempt generation', async () => {
  const b = await boot()
  try {
    const first = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (first.kind !== 'browser') throw new Error('expected a browser start')
    const firstState = new URL(first.url).searchParams.get('state')
    await b.service.cancel('github')
    const second = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (second.kind !== 'browser') throw new Error('expected a replacement browser start')
    const complete = (Reflect.get(b.service, 'completeBrowser') as (
      id: string,
      generation: number,
      result: { code: string | null; state: string | null; error: string | null; errorDescription: string | null },
    ) => Promise<void>).bind(b.service)
    await complete('github', -1, { code: 'OLD', state: firstState, error: null, errorDescription: null })
    expect(b.service.status('github')).toEqual({ state: 'pending' })
  } finally {
    await b.stop()
  }
})

it('cancels device setup before a late device code can publish', async () => {
  const gate = deferred<Response>()
  const b = await boot({ routes: [
    route('https://github.com/login/device/code', () => gate.promise),
  ] })
  try {
    const starting = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await expectState(b.service, 'github', 'starting')
    const cancelling = b.service.cancel('github')
    gate.resolve(json({ device_code: 'late-device', user_code: 'LATE-0001', interval: 0.01, expires_in: 900 }))
    expect(await starting).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    await cancelling
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally { await b.stop() }
})

it('aborts an in-flight device poll and prevents its late grant', async () => {
  const gate = deferred<Response>()
  const b = await boot({ routes: [
    route('https://github.com/login/device/code', async () => json({
      device_code: 'device-1', user_code: 'ABCD-1234', interval: 0.01, expires_in: 900,
    })),
    route('https://github.com/login/oauth/access_token', () => gate.promise),
  ] })
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await vi.waitFor(() => { expect(b.fetchStub.mock.calls.some(([input]) => String(input) === 'https://github.com/login/oauth/access_token')).toBe(true) })
    const cancelling = b.service.cancel('github')
    gate.resolve(json({ access_token: 'late-token' }))
    await cancelling
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
  } finally { await b.stop() }
})

it('accumulates device slow_down intervals', async () => {
  vi.useFakeTimers()
  const times: number[] = []
  let polls = 0
  const token = vi.fn(async () => {
    times.push(Date.now())
    polls += 1
    if (polls === 1) return json({ error: 'slow_down' })
    if (polls === 2) return json({ error: 'slow_down' })
    return json({ access_token: 'gh-token' })
  })
  const b = await boot({ routes: [
    route('https://github.com/login/device/code', async () => json({
      device_code: 'device-1', user_code: 'ABCD-1234', interval: 0.01, expires_in: 900,
    })),
    route('https://github.com/login/oauth/access_token', token),
  ] })
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await vi.advanceTimersByTimeAsync(10)
    expect(token).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5_010)
    expect(token).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10_010)
    expect(token).toHaveBeenCalledTimes(3)
    expect(times.slice(1).map(time => time - times[0]!)).toEqual([5_010, 15_020])
    await expectState(b.service, 'github', 'connected')
  } finally {
    vi.useRealTimers()
    await b.stop()
  }
})

it('never overlaps device polls while one request is in flight', async () => {
  vi.useFakeTimers()
  const firstPoll = deferred<Response>()
  let polls = 0
  const token = vi.fn(async () => {
    polls += 1
    return polls === 1 ? await firstPoll.promise : json({ access_token: 'gh-token' })
  })
  const b = await boot({ routes: [
    route('https://github.com/login/device/code', async () => json({
      device_code: 'device-1', user_code: 'ABCD-1234', interval: 0.01, expires_in: 900,
    })),
    route('https://github.com/login/oauth/access_token', token),
  ] })
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await vi.advanceTimersByTimeAsync(10)
    expect(token).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(token).toHaveBeenCalledOnce()
    firstPoll.resolve(json({ error: 'authorization_pending' }))
    await vi.advanceTimersByTimeAsync(10)
    expect(token).toHaveBeenCalledTimes(2)
    await expectState(b.service, 'github', 'connected')
  } finally {
    vi.useRealTimers()
    await b.stop()
  }
})

it('uses a manual confidential client secret and persists Basic authentication for refresh', async () => {
  const auth: string[] = []
  let tokenCalls = 0
  const b = await boot({ routes: oauthRoutes({
    metadata: { registration_endpoint: undefined, token_endpoint_auth_methods_supported: ['client_secret_basic'] },
    token: async (_url, init) => {
      tokenCalls += 1
      auth.push(new Headers(init?.headers).get('authorization') ?? '')
      return tokenCalls === 1
        ? json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
        : json({ access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 })
    },
  }) })
  try {
    const needed = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(needed).toMatchObject({ kind: 'needs-client', tokenEndpointAuthMethod: 'client_secret_basic' })
    const start = await b.service.signIn({
      id: 'github', name: 'GitHub', url: MCP, clientId: 'manual client', clientSecret: 'manual:secret',
    })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
    const record = b.credentials.records.get('mcp-oauth/github')
    const stored = record?.kind === 'grant' ? parseGrant(record.payload) : undefined
    if (stored === undefined) throw new Error('expected a stored grant')
    expect(stored).toMatchObject({ clientSecret: 'manual:secret', tokenEndpointAuthMethod: 'client_secret_basic' })
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: { ...stored, expiresAt: Date.now() - 1 } })
    const answer = await gatewayCall(b.manager.registrations.get('github')!, b.realFetch)
    expect(answer.status).toBe(200)
    expect(auth).toEqual([
      `Basic ${Buffer.from('manual+client:manual%3Asecret').toString('base64')}`,
      `Basic ${Buffer.from('manual+client:manual%3Asecret').toString('base64')}`,
    ])
  } finally { await b.stop() }
})

it('defaults omitted DCR token authentication to Basic and persists it for refresh', async () => {
  const auth: string[] = []
  let tokenCalls = 0
  const b = await boot({ routes: oauthRoutes({
    metadata: { token_endpoint_auth_methods_supported: undefined },
    register: async () => json({
      client_id: 'dcr-client', client_secret: 'dcr-secret', redirect_uris: [], token_endpoint_auth_method: 'client_secret_basic',
    }),
    token: async (_url, init) => {
      tokenCalls += 1
      auth.push(new Headers(init?.headers).get('authorization') ?? '')
      return tokenCalls === 1
        ? json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
        : json({ access_token: 'access-1' })
    },
  }) })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    if (start.kind !== 'browser') throw new Error('expected a browser start')
    const url = new URL(start.url)
    await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
    await expectState(b.service, 'github', 'connected')
    const record = b.credentials.records.get('mcp-oauth/github')
    const stored = record?.kind === 'grant' ? parseGrant(record.payload) : undefined
    if (stored === undefined) throw new Error('expected a stored grant')
    expect(stored).toMatchObject({ clientSecret: 'dcr-secret', tokenEndpointAuthMethod: 'client_secret_basic' })
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: { ...stored, expiresAt: Date.now() - 1 } })
    expect((await gatewayCall(b.manager.registrations.get('github')!, b.realFetch)).status).toBe(200)
    expect(auth).toEqual(Array.from({ length: 2 }, () => `Basic ${Buffer.from('dcr-client:dcr-secret').toString('base64')}`))
  } finally { await b.stop() }
})

it('keeps legacy grants with a secret on client_secret_post during refresh', async () => {
  const bodies: string[] = []
  const b = await boot({ routes: [route(`${AS}/token`, async (_url, init) => {
    bodies.push(typeof init?.body === 'string' ? init.body : '')
    return json({ access_token: 'access-legacy' })
  })] })
  try {
    b.credentials.records.set('mcp-oauth/github', {
      kind: 'grant', payload: grant({ expiresAt: Date.now() + 10, clientSecret: 'legacy-secret', tokenEndpointAuthMethod: undefined }),
    })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    expect(bodies[0]).toContain('client_secret=legacy-secret')
    expect(bodies[0]).not.toContain('Authorization=')
  } finally { await b.stop() }
})

/** The GitHub device-flow routes with a scripted token answer. */
function deviceRoutes(token: Route['handle']): Route[] {
  return [
    route('https://github.com/login/device/code', async () => json({
      device_code: 'device-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device',
      interval: 0.01, expires_in: 900,
    })),
    route('https://github.com/login/oauth/access_token', token),
  ]
}

/** A route answer that rejects once its request signal aborts. */
function abortable(init: RequestInit | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) }, { once: true })
  })
}

/** Open the callback a browser start points at with its own state. */
async function callback(b: Awaited<ReturnType<typeof boot>>, start: Awaited<ReturnType<McpOAuthService['signIn']>>): Promise<Response> {
  if (start.kind !== 'browser') throw new Error('expected a browser start')
  const url = new URL(start.url)
  return await b.realFetch(`${url.searchParams.get('redirect_uri')}?code=CODE&state=${url.searchParams.get('state')}`)
}

it('keeps the newer attempt when cancel waits on a start that a fresh sign-in replaces', async () => {
  const gate = deferred<undefined>()
  const routes = oauthRoutes()
  routes[0] = route(MCP, async () => {
    await gate.promise
    return new Response('', { status: 401 })
  })
  const b = await boot({ routes })
  try {
    const first = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await expectState(b.service, 'github', 'starting')
    const cancelling = b.service.cancel('github')
    const second = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    gate.resolve(undefined)
    expect(await first).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    await cancelling
    expect((await second).kind).toBe('browser')
    expect(b.service.status('github')).toEqual({ state: 'pending' })
  } finally { await b.stop() }
})

it('closes the callback of a starting attempt that a newer sign-in replaces', async () => {
  const gate = deferred<undefined>()
  const b = await boot({ routes: oauthRoutes({
    register: async () => {
      await gate.promise
      return json({ client_id: 'dcr-client', redirect_uris: [], token_endpoint_auth_method: 'none' })
    },
  }) })
  try {
    const first = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await vi.waitFor(() => { expect(b.fetchStub.mock.calls.some(([input]) => String(input) === `${AS}/register`)).toBe(true) })
    const second = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    gate.resolve(undefined)
    expect(await first).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    const start = await second
    expect(start.kind).toBe('browser')
    await callback(b, start)
    await expectState(b.service, 'github', 'connected')
  } finally { await b.stop() }
})

it('returns unsupported when the server offers no token authentication method it can send', async () => {
  const b = await boot({ routes: oauthRoutes({ metadata: { token_endpoint_auth_methods_supported: ['private_key_jwt'] } }) })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(start).toMatchObject({ kind: 'unsupported' })
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.fetchStub.mock.calls.some(([input]) => String(input) === `${AS}/register`)).toBe(false)
  } finally { await b.stop() }
})

it('reports no failure when a device poll fails after its attempt was cancelled', async () => {
  let polled = false
  const b = await boot({ routes: deviceRoutes(async (_url, init) => {
    polled = true
    return await abortable(init)
  }) })
  try {
    await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP, device: true, clientId: 'gh-client' })
    await vi.waitFor(() => { expect(polled).toBe(true) })
    await b.service.cancel('github')
    expect(b.service.status('github')).toEqual({ state: 'idle' })
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
  } finally { await b.stop() }
})

it('deletes the new grant when cancellation wins after finish writes it over no earlier grant', async () => {
  const b = await boot()
  try {
    const modify = b.credentials.modifyRecord.bind(b.credentials)
    const written = deferred<undefined>()
    const release = deferred<undefined>()
    vi.spyOn(b.credentials, 'modifyRecord').mockImplementation(async (key, mutate) => {
      const record = await modify(key, mutate)
      written.resolve(undefined)
      await release.promise
      return record
    })
    await callback(b, await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP }))
    await written.promise
    const cancelling = b.service.cancel('github')
    release.resolve(undefined)
    await cancelling
    expect(b.credentials.records.has('mcp-oauth/github')).toBe(false)
    expect(b.manager.registrations.has('github')).toBe(false)
  } finally { await b.stop() }
})

it('restores the earlier grant when cancel aborts a refresh after it wrote new tokens', async () => {
  const target = await upstream(401)
  const b = await boot({ routes: [route(`${AS}/token`, async () => json({ access_token: 'refreshed-access' }))] })
  try {
    const stored = { kind: 'grant' as const, payload: grant({ serverUrl: target.url }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const modify = b.credentials.modifyRecord.bind(b.credentials)
    const written = deferred<undefined>()
    const release = deferred<undefined>()
    let held = false
    vi.spyOn(b.credentials, 'modifyRecord').mockImplementation(async (key, mutate) => {
      const record = await modify(key, mutate)
      if (!held) {
        held = true
        written.resolve(undefined)
        await release.promise
      }
      return record
    })
    const request = gatewayCall(b.manager.registrations.get('github')!, b.realFetch)
    await written.promise
    const cancelling = b.service.cancel('github')
    release.resolve(undefined)
    await cancelling
    expect((await request).status).toBe(502)
    expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('restores the grant when cancel aborts an invalid-grant refresh while it deletes the grant', async () => {
  const target = await upstream(401)
  const b = await boot({ routes: [route(`${AS}/token`, async () => json({ error: 'invalid_grant' }, 400))] })
  try {
    const stored = { kind: 'grant' as const, payload: grant({ serverUrl: target.url }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const remove = b.credentials.deleteRecord.bind(b.credentials)
    const deleted = deferred<undefined>()
    const release = deferred<undefined>()
    vi.spyOn(b.credentials, 'deleteRecord').mockImplementationOnce(async (key) => {
      await remove(key)
      deleted.resolve(undefined)
      await release.promise
    })
    const request = gatewayCall(b.manager.registrations.get('github')!, b.realFetch)
    await deleted.promise
    const cancelling = b.service.cancel('github')
    release.resolve(undefined)
    await cancelling
    expect((await request).status).toBe(502)
    expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
    expect(b.manager.registrations.has('github')).toBe(true)
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('rejects a sign-in whose callback listener cannot bind for a reason other than a busy port', async () => {
  const b = await boot()
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server) {
    process.nextTick(() => { this.emit('error', Object.assign(new Error('callback bind refused'), { code: 'EACCES' })) })
    return this
  })
  try {
    const start = await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    expect(start).toEqual({ kind: 'rejected', message: 'callback bind refused' })
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally {
    listen.mockRestore()
    await b.stop()
  }
})

it('closes the callback listener when cancellation lands while it binds', async () => {
  const b = await boot()
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: Server, port: unknown, host: unknown) {
    const server = this.listen(Number(port), String(host))
    void b.service.cancel('github')
    return server
  })
  try {
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    expect(b.service.status('github')).toEqual({ state: 'idle' })
  } finally {
    listen.mockRestore()
    await b.stop()
  }
})

it('passes a 401 through without a second refresh while cancel stops the first', async () => {
  const target = await upstream(401)
  const gate = deferred<undefined>()
  let refreshes = 0
  const b = await boot({ routes: [route(`${AS}/token`, async () => {
    refreshes += 1
    await gate.promise
    return json({ access_token: 'late-access' })
  })] })
  try {
    b.credentials.records.set('mcp-oauth/github', { kind: 'grant', payload: grant({ serverUrl: target.url }) })
    expect(await b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })).toEqual({ kind: 'connected' })
    const entry = b.manager.registrations.get('github')!
    const first = gatewayCall(entry, b.realFetch)
    await vi.waitFor(() => { expect(refreshes).toBe(1) })
    const cancelling = b.service.cancel('github')
    expect((await gatewayCall(entry, b.realFetch)).status).toBe(401)
    expect(refreshes).toBe(1)
    gate.resolve(undefined)
    await cancelling
    expect((await first).status).toBe(502)
  } finally {
    await b.stop()
    await new Promise<void>((resolve) => { target.server.close(() => { resolve() }) })
  }
})

it('aborts a stored-grant refresh when the sign-in that started it is cancelled', async () => {
  const gate = deferred<undefined>()
  let refreshSignal: AbortSignal | null | undefined
  const b = await boot({ routes: [route(`${AS}/token`, async (_url, init) => {
    refreshSignal = init?.signal
    await gate.promise
    return json({ access_token: 'late-access' })
  })] })
  try {
    const stored = { kind: 'grant' as const, payload: grant({ expiresAt: Date.now() - 1 }) }
    b.credentials.records.set('mcp-oauth/github', stored)
    const starting = b.service.signIn({ id: 'github', name: 'GitHub', url: MCP })
    await vi.waitFor(() => { expect(refreshSignal).toBeDefined() })
    const cancelling = b.service.cancel('github')
    await vi.waitFor(() => { expect(refreshSignal?.aborted).toBe(true) })
    gate.resolve(undefined)
    expect(await starting).toEqual({ kind: 'rejected', message: 'Sign-in was cancelled.' })
    await cancelling
    expect(b.credentials.records.get('mcp-oauth/github')).toEqual(stored)
    expect(b.manager.registrations.has('github')).toBe(false)
  } finally { await b.stop() }
})

it('ignores callbacks, expiries, and device polls that arrive while disposal retires another attempt', async () => {
  const exchange = deferred<undefined>()
  let polls = 0
  const b = await boot({
    config: { signInTimeoutMs: 1_500 },
    routes: [
      ...deviceRoutes(async () => {
        polls += 1
        return json({ error: 'authorization_pending' })
      }),
      ...oauthRoutes({
        token: async () => {
          await exchange.promise
          return json({ access_token: 'late-access' })
        },
      }),
    ],
  })
  let stopped = false
  try {
    const first = await b.service.signIn({ id: 'first', name: 'First', url: MCP })
    const second = await b.service.signIn({ id: 'second', name: 'Second', url: MCP })
    await b.service.signIn({ id: 'third', name: 'Third', url: MCP, device: true, clientId: 'gh-client' })
    await vi.waitFor(() => { expect(polls).toBeGreaterThan(0) })
    await callback(b, first)
    await vi.waitFor(() => { expect(b.fetchStub.mock.calls.some(([input]) => String(input) === `${AS}/token`)).toBe(true) })
    const stopping = b.stop().then(() => { stopped = true })
    await new Promise((resolve) => { setTimeout(resolve, 100) })
    const pollsWhileDisposing = polls
    await new Promise((resolve) => { setTimeout(resolve, 1_600) })
    expect(polls).toBe(pollsWhileDisposing)
    expect((await callback(b, second)).status).toBe(200)
    exchange.resolve(undefined)
    await stopping
    expect(b.manager.registrations.size).toBe(0)
    expect(b.credentials.records.size).toBe(0)
  } finally {
    if (!stopped) await b.stop()
  }
})
