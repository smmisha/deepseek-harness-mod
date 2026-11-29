/**
 * Client-safe request, progress, and stored-grant types for MCP OAuth sign-in.
 * @module @deepseek-ai/dsh-mcp-oauth/types
 */

/** One sign-in request from the connectors card. */
export interface McpOAuthSignInRequest {
  /** Connector id; also the manager server name and credential record id. */
  readonly id: string
  /** Display name used in the stored grant and diagnostics. */
  readonly name: string
  /** MCP endpoint the authorization protects. */
  readonly url: string
  /** Scopes the client asks the authorization server for. */
  readonly scopes?: readonly string[]
  /** Client id the reader supplied for a server that refuses dynamic registration. */
  readonly clientId?: string
  /** Secret for a confidential reader-supplied client; unused by the device flow. */
  readonly clientSecret?: string
  /** Whether the server uses the device flow instead of a browser redirect. */
  readonly device?: boolean
}

/** Token endpoint authentication methods this package can send. */
export type McpOAuthTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic'

/** How one sign-in attempt proceeds. */
export type McpOAuthStart =
  | { readonly kind: 'connected' }
  | { readonly kind: 'browser'; readonly url: string }
  | {
    readonly kind: 'device'
    readonly userCode: string
    readonly verificationUri: string
    /** Seconds between device-flow polls. */
    readonly interval: number
    /** Epoch milliseconds after which the device code stops being accepted. */
    readonly expiresAt: number
  }
  | {
    readonly kind: 'needs-client'
    /** Loopback callback URI to register, when the browser flow needs one. */
    readonly redirectUri?: string
    /** Authentication the provider requires at its token endpoint, when known. */
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod
  }
  | { readonly kind: 'unsupported'; readonly message: string }
  | { readonly kind: 'rejected'; readonly message: string }

/** Progress of the attempt that last started for one connector. */
export type McpOAuthStatus =
  | { readonly state: 'idle' }
  | { readonly state: 'starting' }
  | { readonly state: 'pending' }
  | { readonly state: 'connected' }
  | { readonly state: 'error'; readonly message: string }

/** Durable authorization grant: tokens plus everything a later refresh needs. */
export interface McpOAuthGrant {
  /** MCP endpoint the grant authorizes. */
  readonly serverUrl: string
  /** Authorization server issuer, when one was discovered. */
  readonly authorizationServerUrl: string
  /** Token endpoint a refresh posts to. */
  readonly tokenEndpoint: string
  /** RFC 8707 resource value sent with authorization and refresh. */
  readonly resource: string
  /** Space-delimited granted scopes, when the server named any. */
  readonly scope?: string | undefined
  /** Client id this grant authenticated with. */
  readonly clientId: string
  /** Client secret of a confidential dynamic or reader-supplied client. */
  readonly clientSecret?: string | undefined
  /** Token endpoint authentication; absent grants retain legacy post authentication. */
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod | undefined
  /** Redirect URI the authorization code was issued to. */
  readonly redirectUri: string
  /** Current access token. */
  readonly accessToken: string
  /** Refresh token, when the server issued one. */
  readonly refreshToken?: string | undefined
  /** Access-token expiry in epoch milliseconds, when the server named one. */
  readonly expiresAt?: number | undefined
  /** Display name stored with the grant. */
  readonly name: string
  /** When the grant was stored, in epoch milliseconds. */
  readonly connectedAt: number
}
