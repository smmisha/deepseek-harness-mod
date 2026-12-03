/**
 * OAuth sign-in for MCP connectors: RFC 9728 protected-resource discovery, the
 * RFC 8414 authorization-server metadata, RFC 7591 dynamic client
 * registration, the browser PKCE redirect, the token exchange and refresh, and
 * a GitHub-compatible device flow. Every outbound request goes through one
 * injected {@link OAuthFetch} bound to caller cancellation and a per-request
 * abort deadline.
 * @module @deepseek-ai/dsh-mcp-oauth/oauth
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams,
  IssuerMismatchError,
  registerClient,
} from '@modelcontextprotocol/client'
import type {
  AuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/client'
import type { McpOAuthTokenEndpointAuthMethod } from './types.ts'

/** Fetch-compatible function the module posts through; tests inject a fake. */
export type OAuthFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Cancellation and per-request network options shared by the OAuth calls. */
export interface OAuthRequestOptions {
  /** Fetch implementation; omitted calls use the ambient fetch. */
  readonly fetch?: OAuthFetch
  /** Deadline for each outbound request, including requests inside SDK discovery. */
  readonly timeoutMs?: number
  /** Caller cancellation combined with each request deadline. */
  readonly signal?: AbortSignal
}

/** One discovery result. */
export interface OAuthDiscovery {
  /** Authorization server the resource server named; its origin when none was named. */
  readonly authorizationServerUrl: string
  /** Authorization-server metadata, undefined when the server publishes none. */
  readonly metadata: AuthorizationServerMetadata | undefined
  /** RFC 8707 resource indicator the token requests carry. */
  readonly resource: string
  /** Space-delimited scope the resource server asked for, when it named one. */
  readonly scope: string | undefined
}

/** One OAuth client identity. */
export interface OAuthClient {
  /** Client id the authorization server issued or the reader supplied. */
  readonly clientId: string
  /** Client secret of a confidential client, sent with its token requests. */
  readonly clientSecret?: string
  /** How token requests authenticate; omitted legacy clients use post authentication. */
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod
}

/** Tokens returned by a code exchange or refresh. */
export interface OAuthTokens {
  /** Bearer token the resource server accepts. */
  readonly accessToken: string
  /** Refresh token, when the server issued one. */
  readonly refreshToken?: string
  /** Access-token lifetime in seconds, when the server named one. */
  readonly expiresIn?: number
  /** Scopes the server granted, space-delimited, when it echoed them. */
  readonly scope?: string
}

/** Device-flow start result. */
export interface OAuthDeviceStart {
  /** Opaque code the poll posts back. */
  readonly deviceCode: string
  /** Code the reader types into the verification page. */
  readonly userCode: string
  /** Page the reader types the code into. */
  readonly verificationUri: string
  /** Seconds to wait between polls. */
  readonly interval: number
  /** Epoch milliseconds after which the device code stops being accepted. */
  readonly expiresAt: number
}

/** Device-flow poll result. */
export type OAuthDevicePoll =
  | { readonly state: 'pending' }
  | { readonly state: 'slow_down' }
  | { readonly state: 'done'; readonly tokens: OAuthTokens }
  | { readonly state: 'error'; readonly message: string }

/** Budget for one outbound request when the caller names none. */
const DEFAULT_TIMEOUT_MS = 20_000

/** GitHub's device-code endpoint, which answers a `POST` with one prompt. */
const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'

/** GitHub's token endpoint, which answers the device poll and nothing else. */
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'

/** Page GitHub shows the user code on when its answer names none. */
const GITHUB_VERIFICATION_URI = 'https://github.com/login/device'

/** RFC 8628 device-code grant type the poll posts. */
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

/** Poll interval in seconds a device answer falls back to when it names none. */
const DEFAULT_DEVICE_INTERVAL_SECONDS = 5

/** Device-code lifetime in seconds a device answer falls back to when it names none. */
const DEFAULT_DEVICE_EXPIRY_SECONDS = 900

/** Challenge parameters one `401` or `403` probe answered with. */
type Challenge = ReturnType<typeof extractWWWAuthenticateParams>

/** One JSON-object response body and the status that carried it. */
interface PostedResponse {
  /** Whether the server answered with a 2xx status. */
  readonly ok: boolean
  /** Raw HTTP status, used in the fallback diagnostics. */
  readonly status: number
  /** Parsed JSON body; an empty object when the body was not a JSON object. */
  readonly body: Record<string, unknown>
}

/**
 * `value` when it is a string, else undefined.
 * @param value - one untyped JSON member.
 * @returns the string, or undefined for any other type.
 */
function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * `value` when it is a positive number, else `fallback`.
 * @param value - one untyped JSON member.
 * @param fallback - value used for an absent, non-numeric, or non-positive member.
 * @returns the number to keep.
 */
function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && value > 0 ? value : fallback
}

/**
 * Read one response body as a JSON object.
 * @param response - the response to read.
 * @returns the body object, or an empty object when the body is not JSON.
 */
async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json().catch(() => undefined)
  return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
}

/**
 * Post one form body and read the JSON-object answer.
 * @param send - request function the call goes through.
 * @param url - form endpoint to post to.
 * @param fields - form fields of the request body.
 * @param headers - additional request headers, such as HTTP Basic authentication.
 * @returns the status and the parsed body.
 */
async function postForm(
  send: OAuthFetch,
  url: string,
  fields: Readonly<Record<string, string>>,
  headers?: HeadersInit,
): Promise<PostedResponse> {
  const requestHeaders = new Headers(headers)
  requestHeaders.set('Content-Type', 'application/x-www-form-urlencoded')
  requestHeaders.set('Accept', 'application/json')
  const response = await send(url, {
    method: 'POST',
    headers: requestHeaders,
    body: new URLSearchParams(fields).toString(),
  })
  return { ok: response.ok, status: response.status, body: await readJsonObject(response) }
}

/**
 * Map one RFC 6749 token response onto {@link OAuthTokens}.
 * @param accessToken - the access token the caller already validated.
 * @param body - the parsed token response.
 * @returns the tokens, with every absent optional field omitted.
 */
function tokensOf(accessToken: string, body: Record<string, unknown>): OAuthTokens {
  const refreshToken = text(body.refresh_token)
  const scope = text(body.scope)
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : undefined
  return {
    accessToken,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresIn === undefined ? {} : { expiresIn }),
    ...(scope === undefined ? {} : { scope }),
  }
}

/**
 * Resolve the request function one exported call posts through.
 * @param options - injected fetch, caller cancellation, and per-request budget.
 * @returns the fetch every outbound request of that call goes through; its signal
 *   aborts when either the caller or that request's deadline aborts.
 */
function outbound(options: OAuthRequestOptions): OAuthFetch {
  const request = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  return (input, init) => {
    options.signal?.throwIfAborted()
    const signals = [options.signal, AbortSignal.timeout(timeoutMs), init?.signal]
      .filter((signal): signal is AbortSignal => signal != null)
    return request(input, { ...init, signal: AbortSignal.any(signals) })
  }
}

/**
 * Refuse an address that is not https before any request carries it.
 * @param url - address the caller supplied.
 * @param what - the address kind the diagnostic names.
 */
function requireHttps(url: string, what: string): void {
  if (!/^https:\/\//i.test(url)) throw new Error(`${what} addresses must start with https://`)
}

/**
 * Whether one authorization server advertises the PKCE method this package sends.
 * @param metadata - authorization-server metadata.
 * @returns true only when S256 is explicitly advertised.
 */
function supportsS256(metadata: AuthorizationServerMetadata): boolean {
  return metadata.code_challenge_methods_supported?.includes('S256') === true
}

/**
 * Name missing metadata that prevents an interactive OAuth flow.
 * @param discovery - protected-resource and authorization-server discovery result.
 * @returns a diagnostic, or undefined when authorization, token, and S256 PKCE support exist.
 */
export function oauthMetadataProblem(discovery: OAuthDiscovery): string | undefined {
  const metadata = discovery.metadata
  if (metadata === undefined) return 'The authorization server does not publish OAuth metadata.'
  if (text(metadata.authorization_endpoint) === undefined) return 'The authorization server does not publish an authorization endpoint.'
  if (text(metadata.token_endpoint) === undefined) return 'The authorization server does not publish a token endpoint.'
  if (!supportsS256(metadata)) return 'The authorization server does not support S256 PKCE.'
  return undefined
}

/**
 * Narrow one advertised or registered authentication value to a supported method.
 * @param value - metadata value to inspect.
 * @returns the supported method, or undefined for an absent or unsupported value.
 */
function knownTokenEndpointAuthMethod(value: unknown): McpOAuthTokenEndpointAuthMethod | undefined {
  return value === 'none' || value === 'client_secret_post' || value === 'client_secret_basic' ? value : undefined
}

/**
 * Select a supported token authentication method in this package's priority order.
 * @param metadata - authorization-server metadata.
 * @returns the first advertised supported method, the RFC 8414 default when the
 *   list is omitted, or undefined when an explicit list advertises none this package sends.
 */
function tokenEndpointAuthMethodOf(metadata: AuthorizationServerMetadata): McpOAuthTokenEndpointAuthMethod | undefined {
  const supported = metadata.token_endpoint_auth_methods_supported
  if (supported === undefined) return 'client_secret_basic'
  if (supported.includes('none')) return 'none'
  if (supported.includes('client_secret_post')) return 'client_secret_post'
  if (supported.includes('client_secret_basic')) return 'client_secret_basic'
  return undefined
}

/**
 * Read the challenge a `401` or `403` probe answered with.
 * @param probe - the probe response, undefined when the probe could not complete.
 * @returns the challenge parameters, empty when the probe carried no challenge.
 */
function challengeOf(probe: Response | undefined): Challenge {
  if (probe === undefined) return {}
  if (probe.status !== 401 && probe.status !== 403) return {}
  return extractWWWAuthenticateParams(probe)
}

/**
 * Discover RFC 9728 protected-resource metadata.
 * @param serverUrl - the MCP endpoint the metadata describes.
 * @param resourceMetadataUrl - `resource_metadata` the challenge named, when it named one.
 * @param send - request function the discovery goes through.
 * @param signal - caller cancellation for the discovery sequence.
 * @returns the metadata, undefined when the server publishes none.
 */
async function protectedResourceMetadata(
  serverUrl: string,
  resourceMetadataUrl: URL | undefined,
  send: OAuthFetch,
  signal: AbortSignal | undefined,
): Promise<OAuthProtectedResourceMetadata | undefined> {
  const options = resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }
  try {
    const metadata = await discoverOAuthProtectedResourceMetadata(serverUrl, options, send)
    signal?.throwIfAborted()
    return metadata
  } catch (error) {
    if (signal?.aborted === true) throw error
    return undefined
  }
}

/**
 * Discover RFC 8414 authorization-server metadata, retrying once past an issuer mismatch.
 * @param authorizationServerUrl - the authorization server the resource server named.
 * @param send - request function the discovery goes through.
 * @param signal - caller cancellation for both discovery attempts.
 * @returns the metadata, undefined when the server publishes none.
 */
async function authorizationServerMetadata(
  authorizationServerUrl: string,
  send: OAuthFetch,
  signal: AbortSignal | undefined,
): Promise<AuthorizationServerMetadata | undefined> {
  try {
    const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send })
    signal?.throwIfAborted()
    return metadata
  } catch (error) {
    if (signal?.aborted) throw error
    if (error instanceof Error && error.name === 'ZodError') return undefined
    if (!(error instanceof IssuerMismatchError)) throw error
    try {
      const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send, skipIssuerValidation: true })
      signal?.throwIfAborted()
      return metadata
    } catch (retryError) {
      if (signal?.aborted) throw retryError
      return undefined
    }
  }
}

/**
 * Discover the authorization server that protects one MCP endpoint: probe the
 * endpoint unauthenticated, read its `WWW-Authenticate` challenge, resolve the
 * protected resource and the authorization server metadata, and derive the
 * scope and the RFC 8707 resource indicator.
 * @param serverUrl - the MCP endpoint to sign in to; must start with https://.
 * @param options - injected fetch, caller cancellation, and per-request budget.
 * @returns the authorization server, its metadata when published, the resource
 *   indicator, and the scope. A server that publishes no metadata leaves
 *   `metadata` undefined; an authorization-server request that fails for any
 *   other reason rejects instead.
 * @throws {Error} when `serverUrl` is not an https address, when the caller
 *   aborts, or when authorization-server discovery fails after the issuer-mismatch retry.
 */
export async function discoverOAuth(
  serverUrl: string,
  options?: OAuthRequestOptions,
): Promise<OAuthDiscovery> {
  requireHttps(serverUrl, 'Connector')
  const settings = options ?? {}
  settings.signal?.throwIfAborted()
  const send = outbound(settings)
  let probe: Response | undefined
  try {
    probe = await send(serverUrl, {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: '{}',
    })
  } catch (error) {
    // The probe is best effort: both well-known discovery steps below still run.
    if (settings.signal?.aborted === true) throw error
  }
  settings.signal?.throwIfAborted()
  const challenge = challengeOf(probe)
  const resourceMetadata = await protectedResourceMetadata(serverUrl, challenge.resourceMetadataUrl, send, settings.signal)
  const authorizationServerUrl = resourceMetadata?.authorization_servers?.[0] ?? new URL(serverUrl).origin
  const metadata = await authorizationServerMetadata(authorizationServerUrl, send, settings.signal)
  return {
    authorizationServerUrl,
    metadata,
    resource: resourceMetadata?.resource ?? serverUrl,
    scope: challenge.scope ?? resourceMetadata?.scopes_supported?.join(' '),
  }
}

/**
 * Read one rejected request's HTTP status when it carries one.
 * @param error - the value a request threw.
 * @returns the numeric status, or undefined for network and non-HTTP failures.
 */
function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

/** Outcome of selecting or dynamically registering one OAuth client. */
export type OAuthClientResolution =
  | { readonly kind: 'client'; readonly client: OAuthClient }
  | {
    readonly kind: 'needs-client'
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod
  }
  | { readonly kind: 'unsupported'; readonly message: string }

/**
 * Decide how one sign-in attempt identifies itself to the authorization
 * server: a client the reader supplied, or one registered dynamically through
 * RFC 7591. Client ID metadata documents are deliberately not used.
 * @param options - discovery result, redirect URI, display name, an optional
 *   reader-supplied client id and secret, and request cancellation settings.
 * @returns the client to sign in with, `needs-client` when registration is
 *   definitively refused, or `unsupported` when required metadata is missing or
 *   the server explicitly advertises no token authentication method this package sends.
 * @throws when cancellation aborts or registration fails for a retryable reason.
 */
export async function resolveOAuthClient(options: OAuthRequestOptions & {
  readonly discovery: OAuthDiscovery
  readonly redirectUri: string
  readonly clientName: string
  readonly clientId?: string
  readonly clientSecret?: string
}): Promise<OAuthClientResolution> {
  options.signal?.throwIfAborted()
  const metadata = options.discovery.metadata
  const problem = oauthMetadataProblem(options.discovery)
  if (problem !== undefined) return { kind: 'unsupported', message: problem }
  /* v8 ignore next -- oauthMetadataProblem already reported the absent metadata. */
  if (metadata === undefined) return { kind: 'unsupported', message: 'The authorization server does not publish OAuth metadata.' }
  const authMethod = tokenEndpointAuthMethodOf(metadata)
  if (authMethod === undefined) {
    return { kind: 'unsupported', message: 'The authorization server does not support a token endpoint authentication method used by DeepSeek Harness.' }
  }
  const suppliedId = options.clientId
  const suppliedSecret = options.clientSecret
  if (suppliedId !== undefined) {
    return {
      kind: 'client',
      client: {
        clientId: suppliedId,
        ...suppliedSecret === undefined ? {} : { clientSecret: suppliedSecret },
        tokenEndpointAuthMethod: authMethod,
      },
    }
  }
  if (metadata.registration_endpoint === undefined) {
    return {
      kind: 'needs-client',
      tokenEndpointAuthMethod: authMethod,
    }
  }
  const registrationAuthMethod = authMethod
  const clientMetadata = {
    client_name: options.clientName,
    redirect_uris: [options.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: registrationAuthMethod,
  }
  const scope = options.discovery.scope
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- DCR only: CIMD is out of scope and the SDK keeps DCR until 2027-07-28.
    const registered = await registerClient(options.discovery.authorizationServerUrl, {
      metadata,
      clientMetadata,
      ...(scope === undefined ? {} : { scope }),
      fetchFn: outbound(options),
    })
    options.signal?.throwIfAborted()
    const registeredMethod = knownTokenEndpointAuthMethod(registered.token_endpoint_auth_method) ?? registrationAuthMethod
    return {
      kind: 'client',
      client: {
        clientId: registered.client_id,
        ...registered.client_secret === undefined ? {} : { clientSecret: registered.client_secret },
        tokenEndpointAuthMethod: registeredMethod,
      },
    }
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    // Definitive refusals leave the reader to register an app; rate limits,
    // server failures, and network failures remain retryable errors.
    const status = httpStatusOf(error)
    if (status !== undefined && [400, 401, 403, 404, 405, 422].includes(status)) {
      return {
        kind: 'needs-client',
        tokenEndpointAuthMethod: authMethod,
      }
    }
    throw error
  }
}

/**
 * Build the PKCE authorization URL of the browser flow.
 * @param options - discovery result, client, redirect URI, state the callback
 *   must echo, and request cancellation settings.
 * @returns the authorization URL to open and the code verifier to exchange with.
 * @throws {Error} when cancellation aborts or the authorization endpoint is missing.
 */
// oxlint-disable-next-line typescript/require-await -- the public contract returns a promise; this step performs no asynchronous work
export async function beginBrowser(options: OAuthRequestOptions & {
  readonly discovery: OAuthDiscovery
  readonly client: OAuthClient
  readonly redirectUri: string
  readonly state: string
}): Promise<{ readonly url: string; readonly codeVerifier: string }> {
  options.signal?.throwIfAborted()
  const metadata = options.discovery.metadata
  if (metadata?.authorization_endpoint === undefined) throw new Error('The authorization server does not publish an authorization endpoint')
  if (!supportsS256(metadata)) throw new Error('The authorization server does not support S256 PKCE')
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const authorizationUrl = new URL(metadata.authorization_endpoint)
  authorizationUrl.searchParams.set('response_type', 'code')
  authorizationUrl.searchParams.set('client_id', options.client.clientId)
  authorizationUrl.searchParams.set('redirect_uri', options.redirectUri)
  if (options.discovery.scope) authorizationUrl.searchParams.set('scope', options.discovery.scope)
  authorizationUrl.searchParams.set('state', options.state)
  authorizationUrl.searchParams.set('code_challenge', codeChallenge)
  authorizationUrl.searchParams.set('code_challenge_method', 'S256')
  authorizationUrl.searchParams.set('resource', options.discovery.resource)
  return { url: authorizationUrl.toString(), codeVerifier }
}

/**
 * Encode one Basic credential component as an OAuth form value.
 * @param value - client id or secret to encode.
 * @returns its application/x-www-form-urlencoded representation.
 */
function basicCredentialPart(value: string): string {
  return new URLSearchParams({ value }).toString().slice('value='.length)
}

/**
 * Post one authenticated token request and map its answer.
 * @param send - request function the call goes through.
 * @param tokenEndpoint - the authorization server's token endpoint.
 * @param client - client identity and token endpoint authentication method.
 * @param fields - form fields of the grant being redeemed.
 * @returns the tokens the server issued.
 * @throws {Error} when authentication is incomplete, the request fails, or the
 *   answer carries no access token.
 */
async function requestTokens(
  send: OAuthFetch,
  tokenEndpoint: string,
  client: OAuthClient,
  fields: Readonly<Record<string, string>>,
): Promise<OAuthTokens> {
  const method = client.tokenEndpointAuthMethod ?? (client.clientSecret === undefined ? 'none' : 'client_secret_post')
  let headers: HeadersInit | undefined
  let credentials: Readonly<Record<string, string>>
  switch (method) {
    case 'none':
      credentials = { ...fields, client_id: client.clientId }
      break
    case 'client_secret_post':
      if (client.clientSecret === undefined) throw new Error('client_secret_post authentication requires a client secret')
      credentials = { ...fields, client_id: client.clientId, client_secret: client.clientSecret }
      break
    case 'client_secret_basic':
      if (client.clientSecret === undefined) throw new Error('client_secret_basic authentication requires a client secret')
      headers = {
        Authorization: `Basic ${Buffer.from(
          `${basicCredentialPart(client.clientId)}:${basicCredentialPart(client.clientSecret)}`,
        ).toString('base64')}`,
      }
      credentials = fields
      break
    /* v8 ignore start -- the method union is exhaustive; this arm only satisfies the compiler. */
    default: {
      const exhaustive: never = method
      throw new Error(`Unsupported token endpoint authentication method: ${String(exhaustive)}`)
    }
    /* v8 ignore stop */
  }
  const { ok, status, body } = await postForm(send, tokenEndpoint, credentials, headers)
  const accessToken = text(body.access_token)
  if (!ok || accessToken === undefined) {
    throw new Error(text(body.error_description) ?? text(body.error) ?? `OAuth token request failed (${status})`)
  }
  return tokensOf(accessToken, body)
}

/**
 * Redeem one authorization code for tokens.
 * @param options - discovery result, client, code, PKCE verifier, redirect URI,
 *   and request cancellation settings.
 * @returns the tokens the server issued.
 * @throws {Error} when cancellation aborts, the authorization server publishes
 *   no token endpoint, or the request fails; the message carries the server's
 *   own error text when it sent any.
 */
export async function exchangeCode(options: OAuthRequestOptions & {
  readonly discovery: OAuthDiscovery
  readonly client: OAuthClient
  readonly code: string
  readonly codeVerifier: string
  readonly redirectUri: string
}): Promise<OAuthTokens> {
  options.signal?.throwIfAborted()
  const metadata = options.discovery.metadata
  if (metadata?.token_endpoint === undefined) throw new Error('The authorization server does not publish a token endpoint')
  return await requestTokens(outbound(options), metadata.token_endpoint, options.client, {
    grant_type: 'authorization_code',
    code: options.code,
    redirect_uri: options.redirectUri,
    code_verifier: options.codeVerifier,
    resource: options.discovery.resource,
  })
}

/**
 * Exchange a refresh token for a fresh access token.
 * @param options - token endpoint, client, refresh token, the optional RFC 8707
 *   resource and scope the grant was issued for, and request cancellation settings.
 * @returns the tokens the server issued.
 * @throws {Error} when cancellation aborts or the request fails; an
 *   `invalid_grant` refusal is detectable through {@link isInvalidGrant}.
 */
export async function refreshAccessToken(options: OAuthRequestOptions & {
  readonly tokenEndpoint: string
  readonly client: OAuthClient
  readonly refreshToken: string
  readonly resource?: string
  readonly scope?: string
}): Promise<OAuthTokens> {
  options.signal?.throwIfAborted()
  const resource = options.resource
  const scope = options.scope
  return await requestTokens(outbound(options), options.tokenEndpoint, options.client, {
    grant_type: 'refresh_token',
    refresh_token: options.refreshToken,
    ...(resource === undefined ? {} : { resource }),
    ...(scope === undefined ? {} : { scope }),
  })
}

/**
 * Whether one field names the RFC 6749 `invalid_grant` error code.
 * @param value - one untyped failure field.
 * @returns true when the field is a string containing `invalid_grant`.
 */
function carriesInvalidGrant(value: unknown): boolean {
  return typeof value === 'string' && /invalid_grant/i.test(value)
}

/**
 * Whether a token request failure means the stored grant is dead, which is the
 * one failure a caller repairs by dropping the grant and signing in again.
 * @param error - the value a token request threw.
 * @returns true when the error itself, its `code`, or its `message` names `invalid_grant`.
 */
export function isInvalidGrant(error: unknown): boolean {
  if (typeof error === 'string') return carriesInvalidGrant(error)
  if (typeof error !== 'object' || error === null) return false
  const record = error as { readonly code?: unknown; readonly message?: unknown }
  return carriesInvalidGrant(record.code) || carriesInvalidGrant(record.message)
}

/**
 * Begin one RFC 8628 device flow.
 * @param options - client id, optional scope, request cancellation settings,
 *   and the endpoint overrides GitHub-compatible servers need.
 * @returns the user code, verification page, poll interval, and expiry.
 * @throws {Error} when cancellation aborts or the server refuses the device-code request.
 */
export async function beginDevice(options: OAuthRequestOptions & {
  readonly clientId: string
  readonly scope?: string
  readonly deviceCodeUrl?: string
  readonly tokenUrl?: string
}): Promise<OAuthDeviceStart> {
  options.signal?.throwIfAborted()
  const scope = options.scope
  const { status, body } = await postForm(outbound(options), options.deviceCodeUrl ?? GITHUB_DEVICE_CODE_URL, {
    client_id: options.clientId,
    ...(scope === undefined ? {} : { scope }),
  })
  const deviceCode = text(body.device_code)
  const userCode = text(body.user_code)
  if (status !== 200 || deviceCode === undefined || userCode === undefined) {
    throw new Error(text(body.error_description) ?? `Device sign-in was refused (${status})`)
  }
  const interval = positiveNumberOr(body.interval, DEFAULT_DEVICE_INTERVAL_SECONDS)
  const expiresIn = positiveNumberOr(body.expires_in, DEFAULT_DEVICE_EXPIRY_SECONDS)
  return {
    deviceCode,
    userCode,
    verificationUri: text(body.verification_uri) ?? GITHUB_VERIFICATION_URI,
    interval,
    expiresAt: Date.now() + expiresIn * 1000,
  }
}

/**
 * Poll one RFC 8628 device flow once.
 * @param options - client id, device code, request cancellation settings, and
 *   the endpoint overrides GitHub-compatible servers need.
 * @returns one poll outcome: still pending, slow down, the issued tokens, or
 *   the server's failure text.
 * @throws {Error} when cancellation aborts or the poll request fails.
 */
export async function pollDevice(options: OAuthRequestOptions & {
  readonly clientId: string
  readonly deviceCode: string
  readonly deviceCodeUrl?: string
  readonly tokenUrl?: string
}): Promise<OAuthDevicePoll> {
  options.signal?.throwIfAborted()
  const { status, body } = await postForm(outbound(options), options.tokenUrl ?? GITHUB_TOKEN_URL, {
    client_id: options.clientId,
    device_code: options.deviceCode,
    grant_type: DEVICE_GRANT_TYPE,
  })
  const accessToken = text(body.access_token)
  if (status === 200 && accessToken !== undefined) return { state: 'done', tokens: tokensOf(accessToken, body) }
  const error = text(body.error)
  if (error === 'authorization_pending') return { state: 'pending' }
  if (error === 'slow_down') return { state: 'slow_down' }
  return { state: 'error', message: text(body.error_description) ?? error ?? `Device sign-in failed (${status})` }
}
