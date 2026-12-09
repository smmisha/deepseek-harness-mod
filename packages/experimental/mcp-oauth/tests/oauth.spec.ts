/** OAuth flow module: discovery, dynamic registration, PKCE, token exchange, refresh, and the device flow. */
import { createHash } from 'node:crypto'
import type { AuthorizationServerMetadata } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  beginBrowser,
  beginDevice,
  discoverOAuth,
  exchangeCode,
  isInvalidGrant,
  pollDevice,
  refreshAccessToken,
  resolveOAuthClient,
  type OAuthDiscovery,
} from '../src/oauth.ts'

/** MCP endpoint that requires sign-in; its origin is the fallback authorization server. */
const CONNECTOR_URL = 'https://mcp.example.com'
/** RFC 8707 resource indicator the flows carry. */
const RESOURCE_URL = 'https://mcp.example.com/mcp'
/** Authorization server every fixture names. */
const AS_ORIGIN = 'https://as.example.com'
/** Loopback redirect the browser flow registers. */
const REDIRECT_URI = 'http://127.0.0.1:38517/callback'
/** Protected-resource metadata the well-known lookup requests for a pathless connector. */
const PRM_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource'
/** Authorization-server metadata the well-known lookup requests. */
const AS_METADATA_URL = 'https://as.example.com/.well-known/oauth-authorization-server'
/** GitHub's device-code endpoint, the device flow's default. */
const GITHUB_CODE_URL = 'https://github.com/login/device/code'
/** GitHub's token endpoint, the device poll's default. */
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'

/** Authorization-server metadata without a registration endpoint. */
const AS_METADATA: AuthorizationServerMetadata = {
  issuer: AS_ORIGIN,
  authorization_endpoint: `${AS_ORIGIN}/authorize`,
  token_endpoint: `${AS_ORIGIN}/token`,
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
}

/** The same metadata advertising RFC 7591 registration. */
const REGISTERING_METADATA: AuthorizationServerMetadata = {
  ...AS_METADATA,
  registration_endpoint: `${AS_ORIGIN}/register`,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The URL one recorded request named. */
function urlOf(input: string | URL): string {
  return typeof input === 'string' ? input : input.href
}

/** Form fields of one recorded request body. */
function formOf(init: RequestInit | undefined): URLSearchParams {
  return new URLSearchParams(init?.body as string)
}

/** Headers of one recorded request. */
function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers)
}

/** One JSON response with an optional status and extra headers. */
function json(body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** Fake fetch answering a URL table, and failing loudly on any request it does not own. */
function routedFetch(routes: Readonly<Record<string, (init: RequestInit | undefined) => Response>>) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = urlOf(input)
    const route = routes[url]
    if (route === undefined) throw new Error(`unexpected request: ${url}`)
    return route(init)
  })
}

/** A fetch that never answers until its request signal aborts. */
function abortableFetch() {
  return vi.fn((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted'))
    }, { once: true })
  }))
}

/** Fake fetch answering a URL table until the request named `hang`, which waits for its signal to abort. */
function hangingFetch(hang: string, routes: Readonly<Record<string, () => Response>>) {
  return vi.fn((input: string | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const url = urlOf(input)
    const route = routes[url]
    if (route !== undefined) {
      resolve(route())
      return
    }
    if (url !== hang) {
      reject(new Error(`unexpected request: ${url}`))
      return
    }
    init?.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted'))
    }, { once: true })
  }))
}

/** One discovery result naming the given authorization-server metadata. */
function discoveryOf(metadata: AuthorizationServerMetadata | undefined): OAuthDiscovery {
  return { authorizationServerUrl: AS_ORIGIN, metadata, resource: RESOURCE_URL, scope: 'files:read' }
}

/** The challenge one 401 probe answered with. */
function challengeResponse(): Response {
  return new Response('', {
    status: 401,
    headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM_URL}", scope="files:read"` },
  })
}

describe('discoverOAuth', () => {
  it('rejects a connector address that is not https', async () => {
    const fetcher = routedFetch({})
    await expect(discoverOAuth('http://mcp.example.com', { fetch: fetcher }))
      .rejects.toThrow('Connector addresses must start with https://')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reads the challenge, the protected-resource metadata, and the authorization-server metadata', async () => {
    const fetcher = routedFetch({
      [CONNECTOR_URL]: () => challengeResponse(),
      [PRM_URL]: () => json({ resource: RESOURCE_URL, authorization_servers: [AS_ORIGIN], scopes_supported: ['files:read', 'files:write'] }),
      [AS_METADATA_URL]: () => json(AS_METADATA),
    })
    const discovery = await discoverOAuth(CONNECTOR_URL, { fetch: fetcher, timeoutMs: 5_000 })
    expect(discovery).toMatchObject({
      authorizationServerUrl: AS_ORIGIN,
      resource: RESOURCE_URL,
      scope: 'files:read',
    })
    expect(discovery.metadata?.authorization_endpoint).toBe(`${AS_ORIGIN}/authorize`)
    expect(fetcher.mock.calls.map(([input]) => urlOf(input))).toEqual([CONNECTOR_URL, PRM_URL, AS_METADATA_URL])
    const probe = fetcher.mock.calls[0]![1]
    expect(probe?.method).toBe('POST')
    expect(probe?.body).toBe('{}')
    expect(headersOf(probe).get('accept')).toBe('application/json, text/event-stream')
    expect(headersOf(probe).get('content-type')).toBe('application/json')
  })

  it('falls back to the connector origin when the server publishes no metadata', async () => {
    const originMetadata: AuthorizationServerMetadata = { ...AS_METADATA, issuer: CONNECTOR_URL }
    const fetcher = routedFetch({
      [CONNECTOR_URL]: () => { throw new TypeError('connector is offline') },
      [PRM_URL]: () => new Response('', { status: 404 }),
      [`${CONNECTOR_URL}/.well-known/oauth-authorization-server`]: () => json(originMetadata),
    })
    const discovery = await discoverOAuth(CONNECTOR_URL, { fetch: fetcher })
    expect(discovery.authorizationServerUrl).toBe(CONNECTOR_URL)
    expect(discovery.metadata?.issuer).toBe(CONNECTOR_URL)
    expect(discovery.resource).toBe(CONNECTOR_URL)
    expect(discovery.scope).toBeUndefined()
  })

  it('retries authorization-server discovery when the published issuer does not match', async () => {
    const misissued: AuthorizationServerMetadata = { ...AS_METADATA, issuer: 'https://misissued.example.com' }
    const fetcher = routedFetch({
      [CONNECTOR_URL]: () => new Response('', { status: 401 }),
      [PRM_URL]: () => json({ resource: RESOURCE_URL, authorization_servers: [AS_ORIGIN] }),
      [AS_METADATA_URL]: () => json(misissued),
    })
    const discovery = await discoverOAuth(CONNECTOR_URL, { fetch: fetcher })
    expect(discovery.metadata?.issuer).toBe('https://misissued.example.com')
    expect(fetcher.mock.calls.filter(([input]) => urlOf(input) === AS_METADATA_URL)).toHaveLength(2)
  })

  it('leaves the metadata undefined when the issuer-mismatch retry fails too', async () => {
    let metadataCalls = 0
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = urlOf(input)
      if (url === CONNECTOR_URL) return new Response('', { status: 401 })
      if (url === PRM_URL) return json({ resource: RESOURCE_URL, authorization_servers: [AS_ORIGIN] })
      if (url === AS_METADATA_URL) {
        metadataCalls += 1
        return metadataCalls === 1
          ? json({ ...AS_METADATA, issuer: 'https://misissued.example.com' })
          : new Response('', { status: 500 })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const discovery = await discoverOAuth(CONNECTOR_URL, { fetch: fetcher })
    expect(discovery.metadata).toBeUndefined()
    expect(discovery.authorizationServerUrl).toBe(AS_ORIGIN)
  })

  it('surfaces an authorization-server discovery failure that is not an issuer mismatch', async () => {
    const fetcher = routedFetch({
      [CONNECTOR_URL]: () => new Response('', { status: 200 }),
      [PRM_URL]: () => new Response('', { status: 404 }),
      [`${CONNECTOR_URL}/.well-known/oauth-authorization-server`]: () => new Response('', { status: 500 }),
    })
    await expect(discoverOAuth(CONNECTOR_URL, { fetch: fetcher })).rejects.toThrow('HTTP 500')
  })

  it('takes the scope from the protected-resource metadata when the challenge names none', async () => {
    const fetcher = routedFetch({
      [CONNECTOR_URL]: () => new Response('', { status: 200 }),
      [PRM_URL]: () => json({ resource: RESOURCE_URL, authorization_servers: [], scopes_supported: ['files:read', 'files:write'] }),
      [`${CONNECTOR_URL}/.well-known/oauth-authorization-server`]: () => json({ ...AS_METADATA, issuer: CONNECTOR_URL }),
    })
    const discovery = await discoverOAuth(CONNECTOR_URL, { fetch: fetcher })
    expect(discovery.scope).toBe('files:read files:write')
    expect(discovery.authorizationServerUrl).toBe(CONNECTOR_URL)
    expect(discovery.resource).toBe(RESOURCE_URL)
  })

  it('aborts an in-flight discovery through the caller signal', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = discoverOAuth(CONNECTOR_URL, { fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetcher.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  })

  it('propagates caller cancellation during protected-resource discovery', async () => {
    const controller = new AbortController()
    const fetcher = hangingFetch(PRM_URL, { [CONNECTOR_URL]: () => challengeResponse() })
    const pending = discoverOAuth(CONNECTOR_URL, { fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(2) })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('propagates caller cancellation during authorization-server discovery', async () => {
    const controller = new AbortController()
    const fetcher = hangingFetch(AS_METADATA_URL, {
      [CONNECTOR_URL]: () => new Response('', { status: 401 }),
      [PRM_URL]: () => json({ resource: RESOURCE_URL, authorization_servers: [AS_ORIGIN] }),
    })
    const pending = discoverOAuth(CONNECTOR_URL, { fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(3) })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('propagates caller cancellation during the issuer-mismatch retry', async () => {
    const controller = new AbortController()
    let metadataCalls = 0
    const fetcher = vi.fn((input: string | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const url = urlOf(input)
      if (url === CONNECTOR_URL) { resolve(new Response('', { status: 401 })); return }
      if (url === PRM_URL) { resolve(json({ resource: RESOURCE_URL, authorization_servers: [AS_ORIGIN] })); return }
      metadataCalls += 1
      if (metadataCalls === 1) { resolve(json({ ...AS_METADATA, issuer: 'https://misissued.example.com' })); return }
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason as Error) }, { once: true })
    }))
    const pending = discoverOAuth(CONNECTOR_URL, { fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(metadataCalls).toBe(2) })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('keeps the per-request deadline active when the caller also supplies a signal', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    await expect(discoverOAuth(CONNECTOR_URL, { fetch: fetcher, signal: controller.signal, timeoutMs: 5 }))
      .rejects.toMatchObject({ name: 'TimeoutError' })
    expect(controller.signal.aborted).toBe(false)
  })

  it('uses the ambient fetch when none is injected', async () => {
    const ambient = vi.fn(async () => new Response('', { status: 404 }))
    vi.stubGlobal('fetch', ambient)
    const discovery = await discoverOAuth(CONNECTOR_URL)
    expect(discovery.authorizationServerUrl).toBe(CONNECTOR_URL)
    expect(discovery.metadata).toBeUndefined()
    expect(ambient).toHaveBeenCalled()
  })
})

describe('resolveOAuthClient', () => {
  it('returns a reader-supplied client id without touching the network', async () => {
    const fetcher = routedFetch({})
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(AS_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      clientId: 'reader-client',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'client', client: { clientId: 'reader-client', tokenEndpointAuthMethod: 'client_secret_basic' } })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('keeps the secret of a reader-supplied confidential client', async () => {
    const fetcher = routedFetch({})
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(AS_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      clientId: 'reader-client',
      clientSecret: 'reader-secret',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'client', client: { clientId: 'reader-client', clientSecret: 'reader-secret', tokenEndpointAuthMethod: 'client_secret_basic' } })
  })

  it('registers a confidential client with the RFC 8414 default and keeps the issued secret', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/register`]: () => json({ client_id: 'dcr-client', client_secret: 'dcr-secret', redirect_uris: [REDIRECT_URI] }),
    })
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({
      kind: 'client', client: { clientId: 'dcr-client', clientSecret: 'dcr-secret', tokenEndpointAuthMethod: 'client_secret_basic' },
    })
    const registration = fetcher.mock.calls[0]![1]
    expect(urlOf(fetcher.mock.calls[0]![0])).toBe(`${AS_ORIGIN}/register`)
    expect(registration?.method).toBe('POST')
    expect(headersOf(registration).get('content-type')).toBe('application/json')
    const body = JSON.parse(registration?.body as string) as Record<string, unknown>
    expect(body).toEqual({
      client_name: 'DeepSeek Harness',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: 'files:read',
    })
  })

  it('registers an explicitly public client that receives no secret and names no scope', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/register`]: () => json({ client_id: 'dcr-client', redirect_uris: [REDIRECT_URI] }),
    })
    const resolution = await resolveOAuthClient({
      discovery: { ...discoveryOf({ ...REGISTERING_METADATA, token_endpoint_auth_methods_supported: ['none'] }), scope: undefined },
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'client', client: { clientId: 'dcr-client', tokenEndpointAuthMethod: 'none' } })
    const body = JSON.parse(fetcher.mock.calls[0]![1]?.body as string) as Record<string, unknown>
    expect(body).not.toHaveProperty('scope')
  })

  it('asks the reader for a client id when registration is refused', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/register`]: () => json({ error: 'invalid_redirect_uri' }, 400),
    })
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'needs-client', tokenEndpointAuthMethod: 'client_secret_basic' })
  })

  it('asks the reader for a client id when the server advertises no registration endpoint', async () => {
    const fetcher = routedFetch({})
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(AS_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'needs-client', tokenEndpointAuthMethod: 'client_secret_basic' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('reports unsupported when no authorization-server metadata was found', async () => {
    const fetcher = routedFetch({})
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(undefined),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'unsupported', message: 'The authorization server does not publish OAuth metadata.' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  const withoutAuthorization: Partial<AuthorizationServerMetadata> = { ...AS_METADATA }
  delete withoutAuthorization.authorization_endpoint
  const withoutToken: Partial<AuthorizationServerMetadata> = { ...AS_METADATA }
  delete withoutToken.token_endpoint
  it.each([
    { field: 'authorization_endpoint', metadata: withoutAuthorization },
    { field: 'token_endpoint', metadata: withoutToken },
  ] as const)('reports unsupported when $field is missing', async ({ field, metadata }) => {
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(metadata as AuthorizationServerMetadata),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: routedFetch({}),
    })
    expect(resolution).toMatchObject({ kind: 'unsupported' })
    if (resolution.kind === 'unsupported') expect(resolution.message).toContain(field === 'authorization_endpoint' ? 'authorization endpoint' : 'token endpoint')
  })

  it.each([
    { supported: ['client_secret_basic', 'client_secret_post', 'none'], expected: 'none' },
    { supported: ['client_secret_basic', 'client_secret_post'], expected: 'client_secret_post' },
    { supported: ['client_secret_basic'], expected: 'client_secret_basic' },
  ] as const)('selects $expected from the advertised DCR methods', async ({ supported, expected }) => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/register`]: () => json({ client_id: 'dcr-client', client_secret: 'dcr-secret', redirect_uris: [REDIRECT_URI] }),
    })
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf({ ...REGISTERING_METADATA, token_endpoint_auth_methods_supported: [...supported] }),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({
      kind: 'client', client: { clientId: 'dcr-client', clientSecret: 'dcr-secret', tokenEndpointAuthMethod: expected },
    })
    const body = JSON.parse(fetcher.mock.calls[0]![1]?.body as string) as Record<string, unknown>
    expect(body.token_endpoint_auth_method).toBe(expected)
  })

  it.each([
    { label: 'empty', supported: [] },
    { label: 'unsupported-only', supported: ['private_key_jwt'] },
  ] as const)('rejects an explicit $label token authentication list before registration', async ({ supported }) => {
    const fetcher = routedFetch({})
    const discovery = discoveryOf({ ...REGISTERING_METADATA, token_endpoint_auth_methods_supported: [...supported] })
    await expect(resolveOAuthClient({
      discovery,
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })).resolves.toMatchObject({ kind: 'unsupported' })
    await expect(resolveOAuthClient({
      discovery,
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      clientId: 'reader-client',
      clientSecret: 'reader-secret',
      fetch: fetcher,
    })).resolves.toMatchObject({ kind: 'unsupported' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('prefers the registered token authentication method over the requested one', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/register`]: () => json({
        client_id: 'dcr-client', client_secret: 'dcr-secret', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'client_secret_basic',
      }),
    })
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf({ ...REGISTERING_METADATA, token_endpoint_auth_methods_supported: ['client_secret_post'] }),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({
      kind: 'client', client: { clientId: 'dcr-client', clientSecret: 'dcr-secret', tokenEndpointAuthMethod: 'client_secret_basic' },
    })
  })

  it('tells manual clients which token authentication the provider advertises', async () => {
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf({
        ...AS_METADATA, token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      }),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      clientId: 'reader-client',
      clientSecret: 'reader-secret',
      fetch: routedFetch({}),
    })
    expect(resolution).toEqual({
      kind: 'client',
      client: { clientId: 'reader-client', clientSecret: 'reader-secret', tokenEndpointAuthMethod: 'client_secret_post' },
    })
  })

  it.each([400, 401, 403, 404, 405, 422])('treats registration status %i as a definitive refusal', async (status) => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/register`]: () => json({ error: 'refused' }, status) })
    const resolution = await resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })
    expect(resolution).toEqual({ kind: 'needs-client', tokenEndpointAuthMethod: 'client_secret_basic' })
  })

  it.each([409, 429, 500, 503])('keeps registration status %i retryable', async (status) => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/register`]: () => json({ error: 'retry' }, status) })
    await expect(resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
    })).rejects.toMatchObject({ status })
  })

  it('propagates caller cancellation during registration instead of asking for a client', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: fetcher,
      signal: controller.signal,
    })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rethrows a registration failure that is not an HTTP refusal', async () => {
    const offline = vi.fn(async (): Promise<Response> => { throw new TypeError('registration is offline') })
    await expect(resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: offline,
    })).rejects.toThrow('registration is offline')
    const busy = vi.fn(async (): Promise<Response> => { throw { status: 'busy' } })
    await expect(resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: busy,
    })).rejects.toEqual({ status: 'busy' })
    const blank = vi.fn(async (): Promise<Response> => { throw null })
    await expect(resolveOAuthClient({
      discovery: discoveryOf(REGISTERING_METADATA),
      redirectUri: REDIRECT_URI,
      clientName: 'DeepSeek Harness',
      fetch: blank,
    })).rejects.toBeNull()
  })
})

describe('beginBrowser', () => {
  it('refuses to build an authorization URL after caller cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(beginBrowser({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      redirectUri: REDIRECT_URI,
      state: 'state-1',
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('refuses to build an authorization URL without authorization-server metadata', async () => {
    await expect(beginBrowser({
      discovery: discoveryOf(undefined),
      client: { clientId: 'browser-client' },
      redirectUri: REDIRECT_URI,
      state: 'state-1',
    })).rejects.toThrow('does not publish an authorization endpoint')
  })

  it.each([
    { label: 'omitted', methods: undefined },
    { label: 'plain-only', methods: ['plain'] },
  ] as const)('refuses browser PKCE when S256 support is $label', async ({ methods }) => {
    await expect(beginBrowser({
      discovery: discoveryOf({ ...AS_METADATA, code_challenge_methods_supported: methods === undefined ? undefined : [...methods] }),
      client: { clientId: 'browser-client' },
      redirectUri: REDIRECT_URI,
      state: 'state-1',
    })).rejects.toThrow('does not support S256 PKCE')
  })

  it('builds the PKCE authorization URL and returns the matching verifier', async () => {
    const { url, codeVerifier } = await beginBrowser({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      redirectUri: REDIRECT_URI,
      state: 'state-1',
    })
    const params = new URL(url).searchParams
    expect(params.get('response_type')).toBe('code')
    expect(params.get('client_id')).toBe('browser-client')
    expect(params.get('redirect_uri')).toBe(REDIRECT_URI)
    expect(params.get('scope')).toBe('files:read')
    expect(params.get('state')).toBe('state-1')
    expect(params.get('resource')).toBe(RESOURCE_URL)
    expect(params.get('code_challenge_method')).toBe('S256')
    expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(params.get('code_challenge')).toBe(createHash('sha256').update(codeVerifier).digest('base64url'))
  })

  it('leaves the scope parameter out when the discovery names no scope', async () => {
    const { url } = await beginBrowser({
      discovery: { ...discoveryOf(AS_METADATA), scope: undefined },
      client: { clientId: 'browser-client' },
      redirectUri: REDIRECT_URI,
      state: 'state-2',
    })
    expect(new URL(url).searchParams.has('scope')).toBe(false)
  })
})

describe('exchangeCode', () => {
  it('exchanges the code and maps the whole token response', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'files:read' }),
    })
    const tokens = await exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client', clientSecret: 'browser-secret' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })
    expect(tokens).toEqual({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 3600, scope: 'files:read' })
    const request = fetcher.mock.calls[0]![1]
    expect(headersOf(request).get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(headersOf(request).get('accept')).toBe('application/json')
    expect(Object.fromEntries(formOf(request))).toEqual({
      grant_type: 'authorization_code',
      code: 'auth-code',
      redirect_uri: REDIRECT_URI,
      client_id: 'browser-client',
      code_verifier: 'verifier-1',
      resource: RESOURCE_URL,
      client_secret: 'browser-secret',
    })
  })

  it('sends percent-encoded HTTP Basic credentials without body client credentials', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-basic' }) })
    await exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: {
        clientId: 'client id+&', clientSecret: 's:e/cret?', tokenEndpointAuthMethod: 'client_secret_basic',
      },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })
    const request = fetcher.mock.calls[0]![1]
    const encoded = new URLSearchParams({ id: 'client id+&', secret: 's:e/cret?' })
    const id = encoded.toString().slice('id='.length).split('&')[0]
    const secret = encoded.toString().slice(`id=${id}&secret=`.length)
    expect(headersOf(request).get('authorization')).toBe(`Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`)
    expect(formOf(request).has('client_id')).toBe(false)
    expect(formOf(request).has('client_secret')).toBe(false)
  })

  it('does not send a secret for a public client even when one is present', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-public' }) })
    await exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'public-client', clientSecret: 'unused', tokenEndpointAuthMethod: 'none' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })
    expect(formOf(fetcher.mock.calls[0]![1]).has('client_secret')).toBe(false)
  })

  it.each(['client_secret_post', 'client_secret_basic'] as const)('refuses %s without a client secret', async (method) => {
    const fetcher = routedFetch({})
    await expect(exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'confidential-client', tokenEndpointAuthMethod: method },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('requires a client secret')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('propagates caller cancellation during code exchange', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
      signal: controller.signal,
    })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('refuses a token authentication method it does not implement', async () => {
    const fetcher = routedFetch({})
    await expect(exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'jwt-client', tokenEndpointAuthMethod: 'private_key_jwt' as never },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('Unsupported token endpoint authentication method: private_key_jwt')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('omits optional credentials and token fields that are absent', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-1' }) })
    const tokens = await exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'public-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })
    expect(tokens).toEqual({ accessToken: 'access-1' })
    expect(formOf(fetcher.mock.calls[0]![1]).has('client_secret')).toBe(false)
  })

  it('fails with the error description the server answered', async () => {
    const fetcher = routedFetch({
      [`${AS_ORIGIN}/token`]: () => json({ error: 'invalid_request', error_description: 'The code expired' }, 400),
    })
    await expect(exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('The code expired')
  })

  it('fails when the authorization server publishes no token endpoint', async () => {
    const fetcher = routedFetch({})
    await expect(exchangeCode({
      discovery: discoveryOf(undefined),
      client: { clientId: 'browser-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('does not publish a token endpoint')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('fails when a successful answer carries no access token', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ token_type: 'bearer' }) })
    await expect(exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('OAuth token request failed (200)')
  })

  it('fails with the bare status when the server answer is not JSON', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => new Response('refused', { status: 400 }) })
    await expect(exchangeCode({
      discovery: discoveryOf(AS_METADATA),
      client: { clientId: 'browser-client' },
      code: 'auth-code',
      codeVerifier: 'verifier-1',
      redirectUri: REDIRECT_URI,
      fetch: fetcher,
    })).rejects.toThrow('OAuth token request failed (400)')
  })
})

describe('refreshAccessToken', () => {
  it('refreshes the access token with every stored parameter', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-2', expires_in: 1800 }) })
    const tokens = await refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'browser-client', clientSecret: 'browser-secret' },
      refreshToken: 'refresh-1',
      resource: RESOURCE_URL,
      scope: 'files:read',
      fetch: fetcher,
    })
    expect(tokens).toEqual({ accessToken: 'access-2', expiresIn: 1800 })
    expect(Object.fromEntries(formOf(fetcher.mock.calls[0]![1]))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'browser-client',
      client_secret: 'browser-secret',
      resource: RESOURCE_URL,
      scope: 'files:read',
    })
  })

  it('sends only the required parameters when the grant stores no optional ones', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-2' }) })
    await refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'public-client' },
      refreshToken: 'refresh-1',
      fetch: fetcher,
    })
    expect(Object.fromEntries(formOf(fetcher.mock.calls[0]![1]))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'public-client',
    })
  })

  it('refreshes a confidential client with HTTP Basic authentication', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-basic' }) })
    await refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'basic-client', clientSecret: 'basic-secret', tokenEndpointAuthMethod: 'client_secret_basic' },
      refreshToken: 'refresh-1',
      fetch: fetcher,
    })
    const request = fetcher.mock.calls[0]![1]
    expect(headersOf(request).get('authorization')).toBe(`Basic ${Buffer.from('basic-client:basic-secret').toString('base64')}`)
    expect(formOf(request).has('client_id')).toBe(false)
    expect(formOf(request).has('client_secret')).toBe(false)
  })

  it('keeps legacy confidential clients on post authentication', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ access_token: 'access-legacy' }) })
    await refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'legacy-client', clientSecret: 'legacy-secret' },
      refreshToken: 'refresh-1',
      fetch: fetcher,
    })
    expect(Object.fromEntries(formOf(fetcher.mock.calls[0]![1]))).toEqual({
      grant_type: 'refresh_token', refresh_token: 'refresh-1', client_id: 'legacy-client', client_secret: 'legacy-secret',
    })
  })

  it('propagates caller cancellation during refresh', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'browser-client' },
      refreshToken: 'refresh-1',
      fetch: fetcher,
      signal: controller.signal,
    })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('surfaces an invalid_grant refusal so the caller can drop the grant', async () => {
    const fetcher = routedFetch({ [`${AS_ORIGIN}/token`]: () => json({ error: 'invalid_grant' }, 400) })
    const failure: unknown = await refreshAccessToken({
      tokenEndpoint: `${AS_ORIGIN}/token`,
      client: { clientId: 'public-client' },
      refreshToken: 'refresh-1',
      fetch: fetcher,
    }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ message: 'invalid_grant' })
    expect(isInvalidGrant(failure)).toBe(true)
  })
})

describe('isInvalidGrant', () => {
  it('recognizes the code in the error text, its code, and its message', () => {
    expect(isInvalidGrant('invalid_grant')).toBe(true)
    expect(isInvalidGrant({ code: 'invalid_grant' })).toBe(true)
    expect(isInvalidGrant(new Error('refresh failed: invalid_grant'))).toBe(true)
  })

  it('treats unrelated failures as something else', () => {
    expect(isInvalidGrant('offline')).toBe(false)
    expect(isInvalidGrant({ code: 'server_error' })).toBe(false)
    expect(isInvalidGrant(new Error('offline'))).toBe(false)
    expect(isInvalidGrant(undefined)).toBe(false)
  })
})

describe('beginDevice', () => {
  it('propagates caller cancellation while requesting a device code', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = beginDevice({ clientId: 'gh-client', fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('begins the device flow against the configured endpoints', async () => {
    const fetcher = routedFetch({
      [GITHUB_CODE_URL]: () => json({
        device_code: 'device-1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        interval: 10,
        expires_in: 600,
      }),
    })
    const started = await beginDevice({ clientId: 'gh-client', scope: 'repo', fetch: fetcher })
    expect(started).toMatchObject({
      deviceCode: 'device-1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      interval: 10,
    })
    const remaining = started.expiresAt - Date.now()
    expect(remaining).toBeGreaterThan(590_000)
    expect(remaining).toBeLessThanOrEqual(600_000)
    const request = fetcher.mock.calls[0]![1]
    expect(headersOf(request).get('accept')).toBe('application/json')
    expect(Object.fromEntries(formOf(request))).toEqual({ client_id: 'gh-client', scope: 'repo' })
  })

  it('falls back to the default prompt, interval, and lifetime', async () => {
    const fetcher = routedFetch({
      [GITHUB_CODE_URL]: () => json({ device_code: 'device-1', user_code: 'ABCD-1234' }),
    })
    const started = await beginDevice({ clientId: 'gh-client', fetch: fetcher })
    expect(started.verificationUri).toBe('https://github.com/login/device')
    expect(started.interval).toBe(5)
    const remaining = started.expiresAt - Date.now()
    expect(remaining).toBeGreaterThan(890_000)
    expect(remaining).toBeLessThanOrEqual(900_000)
    expect(formOf(fetcher.mock.calls[0]![1]).has('scope')).toBe(false)
  })

  it('treats a non-positive interval and lifetime as absent', async () => {
    const fetcher = routedFetch({
      [GITHUB_CODE_URL]: () => json({ device_code: 'device-1', user_code: 'ABCD-1234', interval: 0, expires_in: 0 }),
    })
    const started = await beginDevice({ clientId: 'gh-client', fetch: fetcher })
    expect(started.interval).toBe(5)
    expect(started.expiresAt - Date.now()).toBeGreaterThan(890_000)
  })

  it('reports the refusal description the server answered', async () => {
    const fetcher = routedFetch({
      [GITHUB_CODE_URL]: () => json({ device_code: 'device-1', error_description: 'The client id is not registered' }),
    })
    await expect(beginDevice({ clientId: 'gh-client', fetch: fetcher })).rejects.toThrow('The client id is not registered')
  })

  it('reports a refusal with no JSON answer by its status', async () => {
    const fetcher = routedFetch({ [GITHUB_CODE_URL]: () => new Response('refused', { status: 400 }) })
    await expect(beginDevice({ clientId: 'gh-client', fetch: fetcher })).rejects.toThrow('Device sign-in was refused (400)')
  })
})

describe('pollDevice', () => {
  it('propagates caller cancellation while polling', async () => {
    const controller = new AbortController()
    const fetcher = abortableFetch()
    const pending = pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher, signal: controller.signal })
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports a pending authorization and posts the RFC 8628 grant', async () => {
    const fetcher = routedFetch({ [GITHUB_TOKEN_URL]: () => json({ error: 'authorization_pending' }) })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher })
    expect(result).toEqual({ state: 'pending' })
    expect(Object.fromEntries(formOf(fetcher.mock.calls[0]![1]))).toEqual({
      client_id: 'gh-client',
      device_code: 'device-1',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    })
  })

  it('reports the slow-down request of an explicit token endpoint', async () => {
    const tokenUrl = 'https://github.example.com/login/oauth/access_token'
    const fetcher = routedFetch({ [tokenUrl]: () => json({ error: 'slow_down' }, 400) })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', tokenUrl, fetch: fetcher })
    expect(result).toEqual({ state: 'slow_down' })
    expect(urlOf(fetcher.mock.calls[0]![0])).toBe(tokenUrl)
  })

  it('returns the tokens once the reader authorized the device', async () => {
    const fetcher = routedFetch({ [GITHUB_TOKEN_URL]: () => json({ access_token: 'gh-token', token_type: 'bearer' }) })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher })
    expect(result).toEqual({ state: 'done', tokens: { accessToken: 'gh-token' } })
  })

  it('reports the error description of a refused device code', async () => {
    const fetcher = routedFetch({
      [GITHUB_TOKEN_URL]: () => json({ error: 'expired_token', error_description: 'The device code expired' }),
    })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher })
    expect(result).toEqual({ state: 'error', message: 'The device code expired' })
  })

  it('reports the bare error code of a refusal that has no description', async () => {
    const fetcher = routedFetch({ [GITHUB_TOKEN_URL]: () => json({ error: 'access_denied' }) })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher })
    expect(result).toEqual({ state: 'error', message: 'access_denied' })
  })

  it('reports a refusal that carries neither an error nor a description by its status', async () => {
    const fetcher = routedFetch({ [GITHUB_TOKEN_URL]: () => new Response('', { status: 400 }) })
    const result = await pollDevice({ clientId: 'gh-client', deviceCode: 'device-1', fetch: fetcher })
    expect(result).toEqual({ state: 'error', message: 'Device sign-in failed (400)' })
  })
})
