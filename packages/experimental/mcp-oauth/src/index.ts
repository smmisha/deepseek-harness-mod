/**
 * OAuth sign-in for MCP connectors: discovery, PKCE browser and GitHub device
 * flows, durable grants, and a local gateway that keeps real tokens out of the
 * manager's server entries.
 * @module @deepseek-ai/dsh-mcp-oauth
 */

import { randomBytes } from 'node:crypto'
import { base64url } from './base64url.ts'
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
  beginBrowser, beginDevice, discoverOAuth, exchangeCode, isInvalidGrant, oauthMetadataProblem,
  pollDevice, refreshAccessToken, resolveOAuthClient,
  type OAuthClient, type OAuthDiscovery, type OAuthFetch, type OAuthTokens,
} from './oauth.ts'
import type {
  McpOAuthGrant, McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus,
} from './types.ts'

export type {
  McpOAuthGrant, McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus,
  McpOAuthTokenEndpointAuthMethod,
} from './types.ts'

/** Connector ids double as credential record ids, so they stay in that grammar. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Page a browser flow lands on when the callback arrives. */
const CALLBACK_HTML = '<!doctype html><title>Signed in</title>'
  + '<p style="font-family:sans-serif;margin:3em;text-align:center">'
  + 'Signed in — you can close this tab and return to DeepSeek Harness.</p>'

/** Result returned when cancellation or replacement invalidates an in-flight start. */
const CANCELLED_MESSAGE = 'Sign-in was cancelled.'

/** Reconnect and timeout defaults one contributed entry needs beside transport and headers. */
const REGISTRATION_DEFAULTS = {
  startupTimeoutMs: 30_000,
  reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 },
} as const

/** Maximum time listener teardown waits before abandoning its close callback. */
const LISTENER_CLOSE_TIMEOUT_MS = 1_000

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

/** Identity and cancellation shared by every phase of one connector attempt. */
interface AttemptBase {
  readonly id: string
  readonly generation: number
  readonly controller: AbortController
  /** Start operation retained so cancellation and replacement can await settlement. */
  task?: Promise<McpOAuthStart> | undefined
  /** Callback or poll operation retained so cancellation can await settlement. */
  work?: Promise<void> | undefined
}

/** Discovery and callback listener retained while the reader supplies a client id. */
interface BrowserSetup {
  readonly id: string
  readonly url: string
  readonly discovery: OAuthDiscovery
  readonly redirectUri: string
  readonly listener: Server
  phase: 'starting' | 'needs-client'
  controller: AbortController
  generation: number
}

/** Discovery, registration, or callback setup that has not published a pending attempt. */
interface StartingAttempt extends AttemptBase {
  readonly kind: 'starting'
  readonly request: McpOAuthSignInRequest
  setup?: BrowserSetup | undefined
}

/** One browser attempt waiting for the reader to finish in the authorization page. */
interface BrowserPending extends AttemptBase {
  readonly kind: 'browser'
  readonly request: McpOAuthSignInRequest
  readonly discovery: OAuthDiscovery
  readonly client: OAuthClient
  readonly redirectUri: string
  readonly codeVerifier: string
  readonly expectedState: string
  readonly listener: Server
  timer?: NodeJS.Timeout | undefined
}

/** One device-flow attempt waiting for the reader to finish in the browser. */
interface DevicePending extends AttemptBase {
  readonly kind: 'device'
  readonly request: McpOAuthSignInRequest
  readonly clientId: string
  readonly deviceCode: string
  interval: number
  readonly expiresAt: number
  timer?: NodeJS.Timeout | undefined
}

/** Either published pending attempt. */
type Pending = BrowserPending | DevicePending

/** One connector's shared token refresh and the signal that cancels it. */
interface RefreshTask {
  readonly controller: AbortController
  readonly task: Promise<string | undefined>
}

/** One interval during which new refreshes for a connector are refused. */
interface RefreshStop {
  readonly task: Promise<void>
}

/** One Host-owned attempt, from setup through completion or cancellation. */
type Attempt = StartingAttempt | Pending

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

/** Read cancellation after an await without assuming the signal stayed unchanged. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

/** A non-publishing result for a start that cancellation or replacement invalidated. */
function cancelledStart(): McpOAuthStart {
  return { kind: 'rejected', message: CANCELLED_MESSAGE }
}

/**
 * OAuth sign-in for MCP connectors. One instance owns loopback callback
 * listeners, starting and pending attempts, the local token gateway, manager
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
  private readonly attempts = new Map<string, Attempt>()
  private readonly setups = new Map<string, BrowserSetup>()
  private readonly registrations = new Map<string, () => void>()
  private readonly targets = new Map<string, string>()
  private readonly errors = new Map<string, string>()
  private readonly refreshes = new Map<string, RefreshTask>()
  private readonly refreshStops = new Map<string, RefreshStop>()
  private readonly revoked = new Set<string>()
  private generation = 0
  private disposed = false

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
   * attempt returns an authorization URL, one device-flow prompt, a request for
   * client credentials, an unsupported-OAuth diagnostic, or a rejection reason.
   * A newer attempt for the same connector cancels the older one; a cancelled
   * caller receives a rejection and cannot publish pending state or a grant.
   * @param request - connector identity, optional client credentials, and selected flow.
   * @returns how this attempt proceeds.
   */
  @Remote
  async signIn(request: McpOAuthSignInRequest): Promise<McpOAuthStart> {
    if (!ID_PATTERN.test(request.id)) return { kind: 'rejected', message: 'The connector id is not valid.' }
    if (!/^https:\/\//i.test(request.url)) return { kind: 'rejected', message: 'The connector address must start with https://.' }
    const attempt = await this.beginAttempt(request)
    if (attempt === undefined) return cancelledStart()
    this.errors.delete(request.id)
    const operation = this.runSignIn(attempt)
    attempt.task = operation
    try {
      return await operation
    } catch (error) {
      return this.isCurrent(attempt) ? { kind: 'rejected', message: messageOf(error) } : cancelledStart()
    } finally {
      if (this.isCurrent(attempt)) {
        this.attempts.delete(attempt.id)
        attempt.controller.abort()
        const setup = attempt.setup
        if (setup !== undefined && this.setups.get(attempt.id) === setup) {
          this.setups.delete(attempt.id)
          await this.closeListener(setup.listener)
        }
      }
    }
  }

  /**
   * Report the attempt that last ran for one connector.
   * @param id - connector id.
   * @returns starting while setup runs, pending during reader approval,
   *   connected after publication, the last failure, or idle.
   */
  @Remote
  status(id: string): McpOAuthStatus {
    const attempt = this.attempts.get(id)
    if (attempt?.kind === 'starting') return { state: 'starting' }
    if (attempt !== undefined) return { state: 'pending' }
    const error = this.errors.get(id)
    if (error !== undefined) return { state: 'error', message: error }
    if (this.registrations.has(id)) return { state: 'connected' }
    return { state: 'idle' }
  }

  /**
   * Cancel starting setup or a pending attempt, abort in-flight token refreshes,
   * close retained callback listeners, and clear the last failure without deleting a grant.
   * @param id - connector id.
   */
  @Remote
  async cancel(id: string): Promise<void> {
    await this.retire(id)
    if (!this.attempts.has(id)) this.errors.delete(id)
  }

  /**
   * Cancel setup or a pending attempt, abort in-flight token refreshes, and
   * withdraw one signed-in connector: remove its manager entry and delete its
   * stored grant after all refresh work settles.
   * @param id - connector id.
   */
  @Remote
  async signOut(id: string): Promise<void> {
    this.revoked.add(id)
    await this.retire(id)
    this.errors.delete(id)
    this.targets.delete(id)
    this.gateway.forget(id)
    this.dropRegistration(id)
    await this.grants.delete(id)
    this.revoked.delete(id)
  }

  /** Whether an attempt still owns this connector and has not been disposed. */
  private isCurrent(attempt: Attempt): boolean {
    return !this.disposed && this.attempts.get(attempt.id) === attempt && !attempt.controller.signal.aborted
  }

  /** Stop a stale start before it can publish more state. */
  private requireCurrent(attempt: Attempt): void {
    if (!this.isCurrent(attempt)) throw new Error(CANCELLED_MESSAGE)
  }

  /** Clear whichever timer an attempt owns. */
  private clearTimer(attempt: Attempt): void {
    if (attempt.kind !== 'starting' && attempt.timer !== undefined) clearTimeout(attempt.timer)
  }

  /** The listener a published or still-starting browser attempt owns. */
  private listenerOf(attempt: Attempt): Server | undefined {
    if (attempt.kind === 'browser') return attempt.listener
    if (attempt.kind === 'starting') return attempt.setup?.listener
    return undefined
  }

  /**
   * Replace one connector's attempt, retaining a matching needs-client setup.
   * The new identity is installed before asynchronous cleanup so an older
   * completion cannot become current again.
   * @param request - request that owns the new attempt.
   * @returns the installed starting attempt, or undefined when a newer attempt replaced it.
   */
  private async beginAttempt(request: McpOAuthSignInRequest): Promise<StartingAttempt | undefined> {
    const previous = this.attempts.get(request.id)
    const previousSetup = this.setups.get(request.id)
    const reusable = request.device === true
      ? undefined
      : previousSetup?.url === request.url && previousSetup.phase === 'needs-client'
        ? previousSetup
        : undefined
    const attempt: StartingAttempt = {
      kind: 'starting',
      id: request.id,
      generation: ++this.generation,
      request,
      controller: new AbortController(),
      ...reusable === undefined ? {} : { setup: reusable },
    }
    this.attempts.set(request.id, attempt)
    this.revoked.delete(request.id)
    const stoppingRefresh = this.stopRefreshes(request.id)
    try {
      if (reusable !== undefined) {
        reusable.controller = attempt.controller
        reusable.generation = attempt.generation
      }
      const listeners = new Set<Server>()
      if (previous !== undefined) {
        previous.controller.abort()
        this.clearTimer(previous)
        const listener = this.listenerOf(previous)
        if (listener !== undefined && listener !== reusable?.listener) listeners.add(listener)
        if (previous.kind === 'starting' && previous.setup !== undefined && previous.setup !== reusable) {
          listeners.add(previous.setup.listener)
        }
      }
      if (previousSetup !== undefined && previousSetup !== reusable) {
        listeners.add(previousSetup.listener)
        /* v8 ignore else -- nothing between reading the retained setup and this check yields, so it is still mapped. */
        if (this.setups.get(request.id) === previousSetup) this.setups.delete(request.id)
      }
      await this.closeListeners(listeners)
      await stoppingRefresh.task
      await previous?.task?.catch(() => undefined)
      /* v8 ignore next -- attempt work settles its own failures, so this catch never runs. */
      await previous?.work?.catch(() => undefined)
      return this.isCurrent(attempt) ? attempt : undefined
    } finally {
      this.resumeRefreshes(request.id, stoppingRefresh)
    }
  }

  /** Run setup and publish at most one start result for the current attempt. */
  private async runSignIn(attempt: StartingAttempt): Promise<McpOAuthStart> {
    const request = attempt.request
    if (this.registrations.has(request.id)) return { kind: 'connected' }
    const stored = await this.grants.read(request.id)
    this.requireCurrent(attempt)
    if (stored !== undefined) {
      const token = await this.tokenFor(request.id, attempt.controller.signal)
      this.requireCurrent(attempt)
      if (token !== undefined) {
        await this.finish(request.id, { ...stored, accessToken: token }, attempt)
        this.requireCurrent(attempt)
        return { kind: 'connected' }
      }
    }
    if (request.device === true) return await this.startDevice(attempt, request.clientId ?? stored?.clientId)
    const clientId = request.clientId ?? stored?.clientId
    const clientSecret = request.clientId === undefined || request.clientId === stored?.clientId
      ? request.clientSecret ?? stored?.clientSecret
      : request.clientSecret
    return await this.startBrowser(attempt, clientId, clientSecret)
  }

  /**
   * Open or reuse callback setup and begin one browser attempt.
   * @param attempt - current starting attempt.
   * @param clientId - stored or reader-supplied client id.
   * @param clientSecret - secret belonging to that client, when known.
   * @returns the authorization URL, a client-credentials request, an
   *   unsupported diagnostic, or a rejection.
   */
  private async startBrowser(
    attempt: StartingAttempt,
    clientId: string | undefined,
    clientSecret: string | undefined,
  ): Promise<McpOAuthStart> {
    let setup = attempt.setup
    if (setup === undefined) {
      const discovery = await discoverOAuth(attempt.request.url, {
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
        signal: attempt.controller.signal,
      })
      this.requireCurrent(attempt)
      const problem = oauthMetadataProblem(discovery)
      if (problem !== undefined) return { kind: 'unsupported', message: problem }
      const bound = await this.openCallback(attempt, discovery)
      this.requireCurrent(attempt)
      setup = bound
      this.setups.set(attempt.id, setup)
      attempt.setup = setup
    }
    const resolution = await resolveOAuthClient({
      discovery: setup.discovery,
      redirectUri: setup.redirectUri,
      clientName: 'DeepSeek Harness',
      ...clientId === undefined ? {} : { clientId },
      ...clientSecret === undefined ? {} : { clientSecret },
      fetch: this.fetch,
      timeoutMs: this.config.requestTimeoutMs,
      signal: attempt.controller.signal,
    })
    this.requireCurrent(attempt)
    if (resolution.kind === 'unsupported') return resolution
    if (resolution.kind === 'needs-client') {
      setup.phase = 'needs-client'
      this.attempts.delete(attempt.id)
      return {
        kind: 'needs-client',
        redirectUri: setup.redirectUri,
        /* v8 ignore next 3 -- a needs-client resolution always names the token authentication method. */
        ...resolution.tokenEndpointAuthMethod === undefined
          ? {}
          : { tokenEndpointAuthMethod: resolution.tokenEndpointAuthMethod },
      }
    }
    const state = base64url(randomBytes(16))
    const { url, codeVerifier } = await beginBrowser({
      discovery: setup.discovery,
      client: resolution.client,
      redirectUri: setup.redirectUri,
      state,
      fetch: this.fetch,
      timeoutMs: this.config.requestTimeoutMs,
      signal: attempt.controller.signal,
    })
    this.requireCurrent(attempt)
    const pending: BrowserPending = {
      kind: 'browser',
      id: attempt.id,
      generation: attempt.generation,
      controller: attempt.controller,
      request: attempt.request,
      discovery: setup.discovery,
      client: resolution.client,
      redirectUri: setup.redirectUri,
      codeVerifier,
      expectedState: state,
      listener: setup.listener,
      task: attempt.task,
    }
    this.attempts.set(attempt.id, pending)
    /* v8 ignore else -- only retire or a newer attempt unmaps this setup, and both make requireCurrent throw first. */
    if (this.setups.get(attempt.id) === setup) this.setups.delete(attempt.id)
    pending.timer = setTimeout(() => { void this.expire(pending) }, this.config.signInTimeoutMs)
    return { kind: 'browser', url }
  }

  /**
   * Begin one GitHub-compatible device flow.
   * @param attempt - current starting attempt.
   * @param clientId - reader-supplied or stored GitHub OAuth app client id.
   * @returns the device prompt or a client-id request.
   */
  private async startDevice(attempt: StartingAttempt, clientId: string | undefined): Promise<McpOAuthStart> {
    if (clientId === undefined) return { kind: 'needs-client' }
    const scope = attempt.request.scopes === undefined || attempt.request.scopes.length === 0
      ? undefined
      : attempt.request.scopes.join(' ')
    const device = await beginDevice({
      clientId,
      ...scope === undefined ? {} : { scope },
      fetch: this.fetch,
      timeoutMs: this.config.requestTimeoutMs,
      signal: attempt.controller.signal,
      deviceCodeUrl: GITHUB_DEVICE_CODE_URL,
      tokenUrl: GITHUB_TOKEN_URL,
    })
    this.requireCurrent(attempt)
    const pending: DevicePending = {
      kind: 'device',
      id: attempt.id,
      generation: attempt.generation,
      controller: attempt.controller,
      request: attempt.request,
      clientId,
      deviceCode: device.deviceCode,
      interval: device.interval,
      expiresAt: device.expiresAt,
      task: attempt.task,
    }
    this.attempts.set(attempt.id, pending)
    this.armDeviceTimer(pending)
    return {
      kind: 'device',
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      interval: device.interval,
      expiresAt: device.expiresAt,
    }
  }

  /** Arm the next poll without allowing two polls for one attempt to overlap. */
  private armDeviceTimer(pending: DevicePending): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.timer = setTimeout(() => { void this.pollDeviceFlow(pending) }, Math.max(10, pending.interval * 1000))
  }

  /**
   * Poll one device-flow attempt once and reschedule while it stays pending.
   * @param pending - exact attempt the timer belongs to.
   */
  private async pollDeviceFlow(pending: DevicePending): Promise<void> {
    if (!this.isCurrent(pending) || pending.work !== undefined) return
    /* v8 ignore else -- only the armed timer calls this, so a timer is always set. */
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    const work = this.runDevicePoll(pending)
    pending.work = work
    try {
      await work
    } finally {
      /* v8 ignore else -- the guard above admits one poll at a time, so no newer poll can replace this work. */
      if (pending.work === work) pending.work = undefined
    }
  }

  /** Execute one device poll and publish only while its attempt remains current. */
  private async runDevicePoll(pending: DevicePending): Promise<void> {
    /* v8 ignore next -- pollDeviceFlow checked the attempt synchronously just before this call. */
    if (!this.isCurrent(pending)) return
    if (Date.now() >= pending.expiresAt) {
      await this.fail(pending, 'The device code expired. Start the sign-in again.')
      return
    }
    try {
      const result = await pollDevice({
        clientId: pending.clientId,
        deviceCode: pending.deviceCode,
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
        signal: pending.controller.signal,
        tokenUrl: GITHUB_TOKEN_URL,
      })
      if (!this.isCurrent(pending)) return
      if (result.state === 'pending') {
        this.armDeviceTimer(pending)
        return
      }
      if (result.state === 'slow_down') {
        pending.interval += 5
        this.armDeviceTimer(pending)
        return
      }
      if (result.state === 'error') {
        await this.fail(pending, result.message)
        return
      }
      await this.settle(pending, this.deviceGrant(pending.request, pending.clientId, result.tokens))
    } catch (error) {
      if (this.isCurrent(pending)) await this.fail(pending, messageOf(error))
    }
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
      tokenEndpointAuthMethod: 'none',
      redirectUri: '',
      accessToken: tokens.accessToken,
      ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
      ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      name: request.name,
      connectedAt: Date.now(),
    }
  }

  /**
   * Handle one loopback callback query, ignoring duplicate or stale callbacks.
   * @param id - connector id.
   * @param generation - callback listener's exact attempt generation.
   * @param result - query fields the callback received.
   */
  private async completeBrowser(id: string, generation: number, result: CallbackResult): Promise<void> {
    const pending = this.attempts.get(id)
    if (pending?.kind !== 'browser' || pending.generation !== generation || pending.work !== undefined) return
    /* v8 ignore else -- a published browser attempt always arms its expiry timer. */
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    const work = this.runBrowserCallback(pending, result)
    pending.work = work
    try {
      await work
    } finally {
      /* v8 ignore else -- the guard above admits one callback at a time, so no newer callback can replace this work. */
      if (pending.work === work) pending.work = undefined
    }
  }

  /** Validate and redeem one callback for its exact pending attempt. */
  private async runBrowserCallback(pending: BrowserPending, result: CallbackResult): Promise<void> {
    if (!this.isCurrent(pending)) return
    if (result.error !== null && result.error !== '') {
      await this.fail(pending, result.errorDescription ?? result.error)
      return
    }
    if (result.code === null || result.state !== pending.expectedState) {
      await this.fail(pending, 'The sign-in answer did not match this attempt (state mismatch). Try again.')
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
        signal: pending.controller.signal,
      })
      this.requireCurrent(pending)
      await this.settle(pending, this.browserGrant(pending, tokens))
    } catch (error) {
      if (this.isCurrent(pending)) await this.fail(pending, messageOf(error))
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
      /* v8 ignore next 2 -- resolveOAuthClient always names the token authentication method of the client it returns. */
      tokenEndpointAuthMethod: pending.client.tokenEndpointAuthMethod
        ?? (pending.client.clientSecret === undefined ? 'none' : 'client_secret_post'),
      redirectUri: pending.redirectUri,
      accessToken: tokens.accessToken,
      ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
      ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      name: pending.request.name,
      connectedAt: Date.now(),
    }
  }

  /** Publish one completed attempt, rolling back if cancellation wins during persistence. */
  private async settle(pending: Pending, grant: McpOAuthGrant): Promise<void> {
    /* v8 ignore next -- both callers checked the attempt synchronously just before settling. */
    if (!this.isCurrent(pending)) return
    this.clearTimer(pending)
    try {
      await this.finish(pending.id, grant, pending)
      /* v8 ignore next -- finish ends with requireCurrent, and nothing else runs before this check. */
      if (!this.isCurrent(pending)) return
      this.attempts.delete(pending.id)
      this.errors.delete(pending.id)
      pending.controller.abort()
      if (pending.kind === 'browser') await this.closeListener(pending.listener)
    } catch (error) {
      if (this.isCurrent(pending)) {
        this.errors.set(pending.id, messageOf(error))
        await this.release(pending)
      }
    }
  }

  /**
   * Store the grant, start the gateway, and contribute the manager entry.
   * Cancellation or failure after persistence starts restores the grant and
   * target that existed before this attempt.
   */
  private async finish(id: string, grant: McpOAuthGrant, attempt: Attempt): Promise<void> {
    this.requireCurrent(attempt)
    await this.gateway.listen()
    this.requireCurrent(attempt)
    const previousGrant = await this.grants.read(id)
    this.requireCurrent(attempt)
    const previousTarget = this.targets.get(id)
    let registered = false
    let writeAttempted = false
    this.targets.set(id, grant.serverUrl)
    const rollbackPublication = (): void => {
      if (registered) this.dropRegistration(id)
      /* v8 ignore else -- a target is published only with its registration, and signIn returns early for a published connector. */
      if (previousTarget === undefined) this.targets.delete(id)
      else this.targets.set(id, previousTarget)
    }
    try {
      /* v8 ignore else -- signIn returns early for a published connector, and only the current attempt can publish one. */
      if (!this.registrations.has(id)) {
        const dispose = this.ctx.mcpManager.register(id, this.registration(id))
        this.registrations.set(id, dispose)
        registered = true
      }
      writeAttempted = true
      await this.grants.write(id, grant)
      this.requireCurrent(attempt)
    } catch (error) {
      rollbackPublication()
      if (writeAttempted) await this.restoreGrant(id, previousGrant)
      throw error
    }
  }

  /** Restore the grant that preceded one unfinished publication. */
  private async restoreGrant(id: string, previous: McpOAuthGrant | undefined): Promise<void> {
    if (previous === undefined) await this.grants.delete(id)
    else await this.grants.write(id, previous)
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

  /** Mark one current attempt failed and release its resources. */
  private async fail(attempt: Pending, message: string): Promise<void> {
    if (!this.isCurrent(attempt)) return
    this.errors.set(attempt.id, message)
    await this.release(attempt)
  }

  /** End one timed-out attempt. */
  private async expire(attempt: Pending): Promise<void> {
    await this.fail(attempt, 'Sign-in timed out. Start it again from the connectors card.')
  }

  /**
   * Cancel and await every observable operation for one connector.
   * @param id - connector id.
   */
  private async retire(id: string): Promise<void> {
    const stoppingRefresh = this.stopRefreshes(id)
    try {
      const attempt = this.attempts.get(id)
      const setup = this.setups.get(id)
      if (attempt === undefined && setup === undefined) {
        await stoppingRefresh.task
        return
      }
      this.attempts.delete(id)
      if (setup !== undefined && this.setups.get(id) === setup) this.setups.delete(id)
      const listeners = new Set<Server>()
      if (attempt !== undefined) {
        attempt.controller.abort()
        this.clearTimer(attempt)
        const listener = this.listenerOf(attempt)
        if (listener !== undefined) listeners.add(listener)
      }
      if (setup !== undefined) {
        setup.controller.abort()
        listeners.add(setup.listener)
      }
      await this.closeListeners(listeners)
      await attempt?.task?.catch(() => undefined)
      /* v8 ignore next -- attempt work settles its own failures, so this catch never runs. */
      await attempt?.work?.catch(() => undefined)
      await stoppingRefresh.task
    } finally {
      this.resumeRefreshes(id, stoppingRefresh)
    }
  }

  /** Release one attempt's state without awaiting work that may be releasing itself. */
  private async release(attempt: Attempt): Promise<void> {
    /* v8 ignore else -- fail and settle release only an attempt they just confirmed is current. */
    if (this.attempts.get(attempt.id) === attempt) this.attempts.delete(attempt.id)
    attempt.controller.abort()
    this.clearTimer(attempt)
    /* v8 ignore next -- only published browser and device attempts are released, and they own no starting setup. */
    const setup = attempt.kind === 'starting' ? attempt.setup : undefined
    /* v8 ignore next -- see above: setup is always undefined here. */
    if (setup !== undefined && this.setups.get(attempt.id) === setup) this.setups.delete(attempt.id)
    const listener = this.listenerOf(attempt)
    if (listener !== undefined) await this.closeListener(listener)
  }

  /** Close a set of listeners once each and wait for all of them. */
  private async closeListeners(listeners: ReadonlySet<Server>): Promise<void> {
    await Promise.all([...listeners].map(listener => this.closeListener(listener)))
  }

  /** Open the loopback listener on the configured port, falling back to a free one when it is busy. */
  private async openCallback(attempt: StartingAttempt, discovery: OAuthDiscovery): Promise<BrowserSetup> {
    const binding: { setup: BrowserSetup | undefined } = { setup: undefined }
    const listener = createServer((req, res) => {
      const url = new URL(String(req.url), 'http://127.0.0.1')
      const current = this.attempts.get(attempt.id)
      const setup = binding.setup
      if (url.pathname !== '/callback' || setup === undefined || current?.generation !== setup.generation || current.kind !== 'browser') {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(CALLBACK_HTML)
      void this.completeBrowser(attempt.id, setup.generation, {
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
    const signal = attempt.controller.signal
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        listener.close()
        /* v8 ignore next -- the service aborts with the default AbortError, which is an Error. */
        reject(signal.reason instanceof Error ? signal.reason : new Error(CANCELLED_MESSAGE))
      }
      /* v8 ignore if -- startBrowser confirmed the attempt synchronously before opening the callback. */
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      try {
        await Promise.race([listen(this.config.callbackPort), aborted])
      } catch (error) {
        signal.throwIfAborted()
        const portBusy = typeof error === 'object' && error !== null && 'code' in error && error.code === 'EADDRINUSE'
        if (this.config.callbackPort === 0 || !portBusy) throw error
        this.ctx.logger.warn('mcp-oauth: callback port %d is busy, using a free one: %s', this.config.callbackPort, messageOf(error))
        await Promise.race([listen(0), aborted])
      }
      signal.throwIfAborted()
    } catch (error) {
      await this.closeListener(listener)
      throw error
    } finally {
      /* v8 ignore else -- the Promise executor above assigns onAbort synchronously. */
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
    const address = listener.address()
    /* v8 ignore next -- a TCP listen settles with an AddressInfo object. */
    const port = typeof address === 'object' && address !== null ? address.port : this.config.callbackPort
    binding.setup = {
      id: attempt.id,
      url: attempt.request.url,
      discovery,
      redirectUri: `http://127.0.0.1:${port}/callback`,
      listener,
      phase: 'starting',
      controller: attempt.controller,
      generation: attempt.generation,
    }
    return binding.setup
  }

  /** Close one loopback listener, its active connections, and wait within a fixed budget. */
  private async closeListener(listener: Server): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        listener.closeAllConnections()
        resolve()
      }, LISTENER_CLOSE_TIMEOUT_MS)
      timer.unref()
      listener.close(() => {
        clearTimeout(timer)
        resolve()
      })
      listener.closeAllConnections()
    })
  }

  /** Read the current token, refreshing an expired one first. */
  private async tokenFor(id: string, signal?: AbortSignal): Promise<string | undefined> {
    const grant = await this.grants.read(id)
    /* v8 ignore next -- callers reach this path only for a connector that still has a grant. */
    if (grant === undefined) return undefined
    signal?.throwIfAborted()
    if (grant.expiresAt === undefined || grant.expiresAt > Date.now() + 30_000) return grant.accessToken
    return await this.refreshFor(id, signal)
  }

  /**
   * Join or start one refresh for a connector. The shared task is cancellable
   * through either its caller or Host lifecycle teardown.
   */
  private async refreshFor(id: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted()
    if (this.disposed || this.revoked.has(id) || this.refreshStops.has(id)) return undefined
    const existing = this.refreshes.get(id)
    if (existing !== undefined) {
      /* v8 ignore else -- see the block below: no signalled caller can join an in-flight refresh. */
      if (signal === undefined) return await existing.task
      /* v8 ignore start -- only a grant-restoring sign-in passes a signal, and it never meets a gateway refresh. */
      const abort = (): void => { existing.controller.abort(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
      try {
        return await existing.task
      } finally {
        signal.removeEventListener('abort', abort)
      }
      /* v8 ignore stop */
    }
    const controller = new AbortController()
    const abort = (): void => { controller.abort(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
    const task = this.runRefresh(id, controller.signal)
    const refresh: RefreshTask = { controller, task }
    this.refreshes.set(id, refresh)
    try {
      return await task
    } finally {
      signal?.removeEventListener('abort', abort)
      /* v8 ignore else -- this finally settles before stopRefreshes' chained cleanup, so the entry is still this refresh. */
      if (this.refreshes.get(id) === refresh) this.refreshes.delete(id)
    }
  }

  /** Execute one shared refresh, restoring its input grant if cancellation wins during persistence. */
  private async runRefresh(id: string, signal: AbortSignal): Promise<string | undefined> {
    const current = await this.grants.read(id)
    if (current === undefined || current.refreshToken === undefined) return undefined
    signal.throwIfAborted()
    try {
      const tokens = await refreshAccessToken({
        tokenEndpoint: current.tokenEndpoint,
        client: {
          clientId: current.clientId,
          ...current.clientSecret === undefined ? {} : { clientSecret: current.clientSecret },
          ...current.tokenEndpointAuthMethod === undefined ? {} : { tokenEndpointAuthMethod: current.tokenEndpointAuthMethod },
        },
        refreshToken: current.refreshToken,
        resource: current.resource,
        ...current.scope === undefined ? {} : { scope: current.scope },
        fetch: this.fetch,
        timeoutMs: this.config.requestTimeoutMs,
        signal,
      })
      signal.throwIfAborted()
      const next: McpOAuthGrant = {
        ...current,
        accessToken: tokens.accessToken,
        ...tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken },
        ...tokens.expiresIn === undefined ? {} : { expiresAt: Date.now() + tokens.expiresIn * 1000 },
      }
      await this.grants.write(id, next)
      if (isAborted(signal)) {
        await this.restoreGrant(id, current)
        signal.throwIfAborted()
      }
      return next.accessToken
    } catch (error) {
      if (signal.aborted) throw error
      this.ctx.logger.warn('mcp-oauth: refreshing connector %s failed: %s', id, messageOf(error))
      if (isInvalidGrant(error)) {
        await this.grants.delete(id)
        if (isAborted(signal)) {
          await this.restoreGrant(id, current)
          signal.throwIfAborted()
        }
        this.dropRegistration(id)
        this.targets.delete(id)
        this.gateway.forget(id)
      }
      return undefined
    }
  }

  /** Abort and await one connector's refresh while refusing starts until the owner resumes them. */
  private stopRefreshes(id: string): RefreshStop {
    const existing = this.refreshStops.get(id)
    if (existing !== undefined) return existing
    const refresh = this.refreshes.get(id)
    refresh?.controller.abort()
    const waiting = refresh?.task.catch(() => undefined) ?? Promise.resolve()
    const stopping: RefreshStop = {
      task: waiting.then(() => {
        /* v8 ignore if -- refreshFor's own finally removes the entry before this chained cleanup runs. */
        if (refresh !== undefined && this.refreshes.get(id) === refresh) this.refreshes.delete(id)
      }),
    }
    this.refreshStops.set(id, stopping)
    return stopping
  }

  /** End the exact refresh-stop interval that one lifecycle operation owns. */
  private resumeRefreshes(id: string, stopping: RefreshStop): void {
    if (this.refreshStops.get(id) === stopping) this.refreshStops.delete(id)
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
    this.disposed = true
    const ids = new Set([
      ...this.attempts.keys(), ...this.setups.keys(), ...this.registrations.keys(),
      ...this.targets.keys(), ...this.refreshes.keys(), ...this.revoked,
    ])
    for (const id of ids) await this.retire(id)
    for (const id of [...this.registrations.keys()]) this.dropRegistration(id)
    this.targets.clear()
    this.refreshStops.clear()
    this.revoked.clear()
    await this.gateway.close()
  }

  /** Fetch indirection so tests can replace the global implementation. */
  private readonly fetch: OAuthFetch = (input, init) => fetch(input, init)
}
