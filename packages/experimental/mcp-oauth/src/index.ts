/**
 * OAuth sign-in for MCP connectors: discovery, PKCE browser and GitHub device
 * flows, durable grants, and a local gateway that keeps real tokens out of the
 * manager's server entries.
 * @module @deepseek-ai/dsh-mcp-oauth
 */

import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type { McpServerRegistration } from '@deepseek-ai/dsh-mcp-manager'
import { OAuthGateway } from './gateway.ts'
import { OAuthGrantStore } from './grants.ts'
import {
  beginBrowser, beginDevice, discoverOAuth, exchangeCode, isInvalidGrant, pollDevice,
  refreshAccessToken, resolveOAuthClient,
  type OAuthClient, type OAuthDiscovery, type OAuthFetch, type OAuthTokens,
} from './oauth.ts'
import type { McpOAuthGrant, McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus } from './types.ts'

export type {
  McpOAuthGrant, McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus,
} from './types.ts'

/** Connector ids double as credential record ids, so they stay in that grammar. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Page a browser flow lands on when the callback arrives. */
const CALLBACK_HTML = '<!doctype html><title>Signed in</title>'
  + '<p style="font-family:sans-serif;margin:3em;text-align:center">'
  + 'Signed in — you can close this tab and return to DeepSeek Harness.</p>'

/** Reconnect and timeout defaults one contributed entry needs beside transport and headers. */
const REGISTRATION_DEFAULTS = {
  startupTimeoutMs: 30_000,
  reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 },
} as const

/** GitHub device flow endpoints, the one device flow the catalog offers. */
const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'

/** Live plugin configuration. */
export interface Config {
  /** Loopback callback port; 0 asks the OS for a free one. */
  callbackPort: number
  /** Gateway port; 0 asks the OS for a free one. */
  gatewayPort: number
  /** How long one browser or device attempt may stay pending without a token. */
  signInTimeoutMs: number
  /** Per-request timeout for discovery and token calls. */
  requestTimeoutMs: number
}

/** One in-flight sign-in attempt. */
interface BrowserPending {
  readonly kind: 'browser'
  readonly request: McpOAuthSignInRequest
  readonly discovery: OAuthDiscovery
  readonly client: OAuthClient
  readonly redirectUri: string
  readonly codeVerifier: string
  readonly expectedState: string
  readonly listener: Server
  readonly timer: NodeJS.Timeout
}

/** One device-flow attempt waiting for the reader to finish in the browser. */
interface DevicePending {
  readonly kind: 'device'
  readonly request: McpOAuthSignInRequest
  readonly clientId: string
  readonly deviceCode: string
  readonly interval: number
  readonly expiresAt: number
  readonly timer: NodeJS.Timeout
}

/** Either pending attempt. */
type Pending = BrowserPending | DevicePending

/** Callback query fields the loopback listener received. */
interface CallbackResult {
  readonly code: string | null
  readonly state: string | null
  readonly error: string | null
  readonly errorDescription: string | null
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** OAuth sign-in owner for MCP connectors. */
    mcpOAuth: McpOAuthService
  }
}

/** Diagnostic text of an arbitrary thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * OAuth sign-in for MCP connectors. One instance owns the loopback callback
 * listener of the running attempt, the local token gateway, the manager
 * registrations of signed-in servers, and their durable grants.
 */
export default class McpOAuthService extends TypertRemoteService {
  static inject = ['mcpManager', 'credentials']
  static Config = z.object({
    callbackPort: z.number().min(0).max(65_535).step(1).default(0),
    gatewayPort: z.number().min(0).max(65_535).step(1).default(0),
    signInTimeoutMs: z.number().min(1).max(86_400_000).step(1).default(300_000),
    requestTimeoutMs: z.number().min(1).max(120_000).step(1).default(20_000),
  })

  private readonly grants: OAuthGrantStore
  private readonly gateway: OAuthGateway
  private readonly pending = new Map<string, Pending>()
  private readonly registrations = new Map<string, () => void>()
  private readonly targets = new Map<string, string>()
  private readonly discoveries = new Map<string, { readonly url: string; readonly discovery: OAuthDiscovery }>()
  private readonly errors = new Map<string, string>()

  /**
   * @param ctx - owning Host context.
   * @param config - resolved plugin configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'mcpOAuth', { namespace: 'mcpOAuth' })
    this.grants = new OAuthGrantStore(ctx.credentials)
    this.gateway = new OAuthGateway({
      port: config.gatewayPort,
      token: id => this.tokenFor(id),
      refresh: id => this.refreshFor(id),
      target: id => this.targets.get(id),
      log: (message) => { ctx.logger.warn(message) },
    })
    ctx.effect(() => async () => { await this.dispose() }, 'mcp-oauth: gateway and sign-in attempts')
  }

  /**
   * Start or resume sign-in for one connector. A stored grant whose token is
   * still usable restores the manager entry without a browser; otherwise the
   * attempt either returns the authorization URL, one device-flow prompt, a
   * request for a client id, or a rejection reason.
   * @param request - connector identity and the flow the card selected.
   * @returns how this attempt proceeds.
   */
  @Remote
  async signIn(request: McpOAuthSignInRequest): Promise<McpOAuthStart> {
    if (!ID_PATTERN.test(request.id)) return { kind: 'rejected', message: 'The connector id is not valid.' }
    if (!/^https:\/\//i.test(request.url)) return { kind: 'rejected', message: 'The connector address must start with https://.' }
    this.errors.delete(request.id)
    if (this.registrations.has(request.id)) return { kind: 'connected' }
    const stored = await this.grants.read(request.id)
    if (stored !== undefined) {
      const token = await this.tokenFor(request.id)
      if (token !== undefined) {
        try {
          await this.finish(request.id, { ...stored, accessToken: token })
          return { kind: 'connected' }
        } catch (error) {
          return { kind: 'rejected', message: messageOf(error) }
        }
      }
    }
    await this.cancelPending(request.id)
    try {
      if (request.device === true) return await this.startDevice(request, request.clientId ?? stored?.clientId)
      const clientId = request.clientId ?? stored?.clientId
      const clientSecret = request.clientId === undefined || request.clientId === stored?.clientId
        ? stored?.clientSecret
        : undefined
      return await this.startBrowser(request, clientId, clientSecret)
    } catch (error) {
      return { kind: 'rejected', message: messageOf(error) }
    }
  }

  /**
   * Report the attempt that last ran for one connector.
   * @param id - connector id.
   * @returns idle, pending, connected, or the last failure.
   */
  @Remote
  status(id: string): McpOAuthStatus {
    if (this.pending.has(id)) return { state: 'pending' }
    const error = this.errors.get(id)
    if (error !== undefined) return { state: 'error', message: error }
    if (this.registrations.has(id)) return { state: 'connected' }
    return { state: 'idle' }
  }

  /**
   * Stop a pending attempt and withdraw one signed-in connector: remove its
   * manager entry and delete its stored grant.
   * @param id - connector id.
   */
  @Remote
  async signOut(id: string): Promise<void> {
    await this.cancelPending(id)
    this.errors.delete(id)
    this.discoveries.delete(id)
    this.targets.delete(id)
    this.gateway.forget(id)
    this.dropRegistration(id)
    await this.grants.delete(id)
  }

  /**
   * Open the loopback listener and begin one browser attempt.
   * @param request - sign-in request.
   * @param clientId - stored or reader-supplied client id.
   * @param clientSecret - stored secret of the same client, when one is known.
   * @returns the authorization URL, a client-id request, or a rejection.
   */
  private async startBrowser(
    request: McpOAuthSignInRequest,
    clientId: string | undefined,
    clientSecret: string | undefined,
  ): Promise<McpOAuthStart> {
    const cached = this.discoveries.get(request.id)
    const discovery = cached !== undefined && cached.url === request.url
      ? cached.discovery
      : await discoverOAuth(request.url, { fetch: this.fetch, timeoutMs: this.config.requestTimeoutMs })
    const bound = await this.openCallback(request.id)
    let client: OAuthClient
    try {
      const resolution = await resolveOAuthClient({
        discovery,
        redirectUri: bound.redirectUri,
        clientName: 'DeepSeek Harness',
        ...clientId === undefined ? {} : { clientId },
        ...clientSecret === undefined ? {} : { clientSecret },
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
      })
      if (resolution.kind === 'needs-client') {
        await this.closeListener(bound.listener)
        this.discoveries.set(request.id, { url: request.url, discovery })
        return { kind: 'needs-client' }
      }
      client = resolution.client
    } catch (error) {
      await this.closeListener(bound.listener)
      throw error
    }
    const state = randomBytes(16).toString('base64url')
    const { url, codeVerifier } = await beginBrowser({
      discovery,
      client,
      redirectUri: bound.redirectUri,
      state,
      fetch: this.fetch,
      timeoutMs: this.config.requestTimeoutMs,
    })
    const timer = setTimeout(() => { void this.expire(request.id) }, this.config.signInTimeoutMs)
    this.pending.set(request.id, {
      kind: 'browser',
      request,
      discovery,
      client,
      redirectUri: bound.redirectUri,
      codeVerifier,
      expectedState: state,
      listener: bound.listener,
      timer,
    })
    return { kind: 'browser', url }
  }

  /**
   * Begin one GitHub-compatible device flow.
   * @param request - sign-in request.
   * @param clientId - reader-supplied or stored GitHub OAuth app client id.
   * @returns the device prompt, a client-id request, or a rejection.
   */
  private async startDevice(request: McpOAuthSignInRequest, clientId: string | undefined): Promise<McpOAuthStart> {
    if (clientId === undefined) return { kind: 'needs-client' }
    const scope = request.scopes === undefined || request.scopes.length === 0 ? undefined : request.scopes.join(' ')
    const device = await beginDevice({
      clientId,
      ...scope === undefined ? {} : { scope },
      fetch: this.fetch,
      timeoutMs: this.config.requestTimeoutMs,
      deviceCodeUrl: GITHUB_DEVICE_CODE_URL,
      tokenUrl: GITHUB_TOKEN_URL,
    })
    const timer = setTimeout(() => { void this.pollDeviceFlow(request.id) }, Math.max(10, device.interval * 1000))
    this.pending.set(request.id, {
      kind: 'device',
      request,
      clientId,
      deviceCode: device.deviceCode,
      interval: device.interval,
      expiresAt: device.expiresAt,
      timer,
    })
    return {
      kind: 'device',
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      interval: device.interval,
      expiresAt: device.expiresAt,
    }
  }

  /**
   * Poll one device-flow attempt once and reschedule while it stays pending.
   * @param id - connector id.
   */
  private async pollDeviceFlow(id: string): Promise<void> {
    const pending = this.pending.get(id)
    /* v8 ignore next -- a stale timer cannot observe a missing or replaced attempt here. */
    if (pending === undefined || pending.kind !== 'device') return
    if (Date.now() >= pending.expiresAt) {
      await this.fail(id, 'The device code expired. Start the sign-in again.')
      return
    }
    try {
      const result = await pollDevice({
        clientId: pending.clientId,
        deviceCode: pending.deviceCode,
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
        tokenUrl: GITHUB_TOKEN_URL,
      })
      if (result.state === 'pending') {
        this.rescheduleDevice(id, pending.interval)
        return
      }
      if (result.state === 'slow_down') {
        this.rescheduleDevice(id, pending.interval + 5)
        return
      }
      if (result.state === 'error') {
        await this.fail(id, result.message)
        return
      }
      await this.settle(id, this.deviceGrant(pending.request, pending.clientId, result.tokens))
    } catch (error) {
      await this.fail(id, messageOf(error))
    }
  }

  /** Poll again after one device-flow interval. */
  private rescheduleDevice(id: string, interval: number): void {
    const pending = this.pending.get(id)
    /* v8 ignore next -- a stale timer cannot observe a missing or replaced attempt here. */
    if (pending === undefined || pending.kind !== 'device') return
    clearTimeout(pending.timer)
    const timer = setTimeout(() => { void this.pollDeviceFlow(id) }, Math.max(10, interval * 1000))
    this.pending.set(id, { ...pending, timer })
  }

  /** Grant a finished GitHub device flow produces. */
  private deviceGrant(request: McpOAuthSignInRequest, clientId: string, tokens: OAuthTokens): McpOAuthGrant {
    const scope = request.scopes === undefined || request.scopes.length === 0 ? undefined : request.scopes.join(' ')
    return {
      serverUrl: request.url,
      authorizationServerUrl: 'https://github.com/login/oauth',
      tokenEndpoint: GITHUB_TOKEN_URL,
      resource: request.url,
      ...scope === undefined ? {} : { scope },
      clientId,
      redirectUri: '',
      accessToken: tokens.accessToken,
      ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
      ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      name: request.name,
      connectedAt: Date.now(),
    }
  }

  /**
   * Handle one loopback callback query.
   * @param id - connector id.
   * @param result - query fields the callback received.
   */
  private async completeBrowser(id: string, result: CallbackResult): Promise<void> {
    const pending = this.pending.get(id)
    /* v8 ignore next -- a late callback after completion finds no attempt. */
    if (pending === undefined || pending.kind !== 'browser') return
    if (result.error !== null && result.error !== '') {
      await this.fail(id, result.errorDescription ?? result.error)
      /* v8 ignore next -- the handler returns after recording the failure. */
      return
    }
    if (result.code === null || result.state !== pending.expectedState) {
      await this.fail(id, 'The sign-in answer did not match this attempt (state mismatch). Try again.')
      /* v8 ignore next -- the handler returns after recording the failure. */
      return
    }
    try {
      const tokens = await exchangeCode({
        discovery: pending.discovery,
        client: pending.client,
        code: result.code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
      })
      await this.settle(id, this.browserGrant(pending, tokens))
    } catch (error) {
      await this.fail(id, messageOf(error))
    }
  }

  /** Grant a finished browser flow produces. */
  private browserGrant(pending: BrowserPending, tokens: OAuthTokens): McpOAuthGrant {
    return {
      serverUrl: pending.request.url,
      authorizationServerUrl: pending.discovery.authorizationServerUrl,
      /* v8 ignore next -- a successful exchange requires discovered token metadata. */
      tokenEndpoint: pending.discovery.metadata?.token_endpoint ?? pending.discovery.authorizationServerUrl,
      resource: pending.discovery.resource,
      ...pending.discovery.scope === undefined ? {} : { scope: pending.discovery.scope },
      clientId: pending.client.clientId,
      ...pending.client.clientSecret === undefined ? {} : { clientSecret: pending.client.clientSecret },
      redirectUri: pending.redirectUri,
      accessToken: tokens.accessToken,
      ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
      ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      name: pending.request.name,
      connectedAt: Date.now(),
    }
  }

  /** Close a finished attempt, then publish and register its grant. */
  private async settle(id: string, grant: McpOAuthGrant): Promise<void> {
    await this.cancelPending(id)
    try {
      await this.finish(id, grant)
      this.errors.delete(id)
    } catch (error) {
      this.errors.set(id, messageOf(error))
    }
  }

  /** Store the grant, start the gateway, and contribute the manager entry. */
  private async finish(id: string, grant: McpOAuthGrant): Promise<void> {
    await this.gateway.listen()
    this.targets.set(id, grant.serverUrl)
    /* v8 ignore next -- the sign-in path returns early while a registration exists. */
    if (!this.registrations.has(id)) {
      let dispose: () => void
      try {
        dispose = this.ctx.mcpManager.register(id, this.registration(id))
      } catch (error) {
        this.targets.delete(id)
        throw error
      }
      this.registrations.set(id, dispose)
    }
    await this.grants.write(id, grant)
  }

  /** The manager entry every signed-in connector contributes. */
  private registration(id: string): McpServerRegistration {
    return {
      transport: 'streamable-http',
      url: this.gateway.urlFor(id),
      headers: this.gateway.headers(),
      ...REGISTRATION_DEFAULTS,
    }
  }

  /** Stop one pending attempt: clear its timer and close its listener. */
  private async cancelPending(id: string): Promise<void> {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (pending.kind === 'browser') await this.closeListener(pending.listener)
  }

  /** Mark one attempt failed and stop it. */
  private async fail(id: string, message: string): Promise<void> {
    this.errors.set(id, message)
    await this.cancelPending(id)
  }

  /** End a timed-out attempt. */
  private async expire(id: string): Promise<void> {
    await this.fail(id, 'Sign-in timed out. Start it again from the connectors card.')
  }

  /** Open the loopback listener on the configured port, falling back to a free one when it is busy. */
  private async openCallback(id: string): Promise<{ listener: Server; redirectUri: string }> {
    const listener = createServer((req, res) => {
      const url = new URL(String(req.url), 'http://127.0.0.1')
      if (url.pathname !== '/callback') {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_HTML)
      void this.completeBrowser(id, {
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        error: url.searchParams.get('error'),
        errorDescription: url.searchParams.get('error_description'),
      })
    })
    const listen = (port: number): Promise<void> => new Promise((resolve, reject) => {
      const onError = (error: Error): void => { listener.off('listening', onListening); reject(error) }
      const onListening = (): void => { listener.off('error', onError); resolve() }
      listener.once('error', onError)
      listener.once('listening', onListening)
      listener.listen(port, '127.0.0.1')
    })
    try {
      await listen(this.config.callbackPort)
    } catch (error) {
      /* v8 ignore next -- port 0 lets the OS choose, so binding it cannot fail. */
      if (this.config.callbackPort === 0) throw error
      this.ctx.logger.warn('mcp-oauth: callback port %d is busy, using a free one: %s', this.config.callbackPort, messageOf(error))
      await listen(0)
    }
    const address = listener.address()
    /* v8 ignore next -- a TCP listen settles with an AddressInfo object. */
    const port = typeof address === 'object' && address !== null ? address.port : this.config.callbackPort
    return { listener, redirectUri: `http://127.0.0.1:${port}/callback` }
  }

  /** Close one loopback listener and wait for its callback connections. */
  private async closeListener(listener: Server): Promise<void> {
    await new Promise<void>((resolve) => {
      listener.close(() => { resolve() })
      listener.closeIdleConnections()
    })
  }

  /** Read the current token, refreshing an expired one first. */
  private async tokenFor(id: string): Promise<string | undefined> {
    const grant = await this.grants.read(id)
    /* v8 ignore next -- callers reach this path only for a connector that still has a grant. */
    if (grant === undefined) return undefined
    if (grant.expiresAt === undefined || grant.expiresAt > Date.now() + 30_000) return grant.accessToken
    return await this.refreshFor(id)
  }

  /** Force one refresh and persist the rotated grant. */
  private async refreshFor(id: string): Promise<string | undefined> {
    const current = await this.grants.read(id)
    if (current === undefined || current.refreshToken === undefined) return undefined
    try {
      const tokens = await refreshAccessToken({
        tokenEndpoint: current.tokenEndpoint,
        client: {
          clientId: current.clientId,
          ...current.clientSecret === undefined ? {} : { clientSecret: current.clientSecret },
        },
        refreshToken: current.refreshToken,
        resource: current.resource,
        ...current.scope === undefined ? {} : { scope: current.scope },
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
      })
      const next: McpOAuthGrant = {
        ...current,
        accessToken: tokens.accessToken,
        ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
        ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      }
      await this.grants.write(id, next)
      return next.accessToken
    } catch (error) {
      this.ctx.logger.warn('mcp-oauth: refreshing connector %s failed: %s', id, messageOf(error))
      if (isInvalidGrant(error)) {
        this.dropRegistration(id)
        this.targets.delete(id)
        this.gateway.forget(id)
        await this.grants.delete(id)
      }
      return undefined
    }
  }

  /** Withdraw one connector's manager entry. */
  private dropRegistration(id: string): void {
    const dispose = this.registrations.get(id)
    if (dispose === undefined) return
    this.registrations.delete(id)
    dispose()
  }

  /** Close attempts, registrations, and the gateway on plugin disposal. */
  private async dispose(): Promise<void> {
    for (const id of [...this.pending.keys()]) await this.cancelPending(id)
    for (const id of [...this.registrations.keys()]) this.dropRegistration(id)
    this.targets.clear()
    await this.gateway.close()
  }

  /** Fetch indirection so tests can replace the global implementation. */
  private readonly fetch: OAuthFetch = (input, init) => fetch(input, init)
}
