/**
 * Local token gateway: the MCP manager reaches each signed-in connector at
 * `http://127.0.0.1:<port>/c/<id>` with a per-process nonce, and the gateway
 * substitutes the real access token, refreshes it once after an upstream 401,
 * and streams the answer back.
 * @module @deepseek-ai/dsh-mcp-oauth/gateway
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

/** Request headers forwarded upstream when the manager sent them. */
const FORWARD_HEADERS = ['mcp-session-id', 'mcp-protocol-version', 'last-event-id', 'accept', 'content-type']

/** Response headers passed back from the upstream. */
const RETURN_HEADERS = ['content-type', 'mcp-session-id', 'mcp-protocol-version']

/** Methods the gateway accepts. */
const ACCEPTED_METHODS = new Set(['GET', 'POST', 'DELETE', 'HEAD'])

/** Path of one connector's gateway route. */
const ROUTE_PATTERN = /^\/c\/([A-Za-z0-9_-]{1,32})(\/.*)?$/u

/** Options for the local OAuth token gateway. */
export interface OAuthGatewayOptions {
  /** Configured port; 0 asks the OS for a free one. */
  readonly port: number
  /** Current access token for a connector id. */
  readonly token: (id: string) => Promise<string | undefined>
  /** Force a token refresh after an upstream 401; returns the new token when one was stored. */
  readonly refresh: (id: string) => Promise<string | undefined>
  /** Upstream MCP endpoint for a connector id. */
  readonly target: (id: string) => string | undefined
  /** Optional diagnostic sink for upstream and listener failures. */
  readonly log?: (message: string) => void
}

/** Whether a target may be reached over plain HTTP: loopback only. */
function loopbackOrHttps(url: string): boolean {
  if (/^https:\/\//iu.test(url)) return true
  return /^http:\/\/(?:127\.|localhost|\[::1\])/iu.test(url)
}

/** Read one whole request body. */
async function readBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
  const bytes = Buffer.concat(chunks)
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

/** Answer one JSON error without leaking upstream details. */
function fail(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error }))
}

/** One local gateway serving every signed-in OAuth connector. */
export class OAuthGateway {
  /** Per-process Bearer value each manager entry sends to the gateway. */
  readonly nonce = randomBytes(24).toString('base64url')

  private server: Server | undefined
  private boundPort = 0

  /**
   * @param options - token, refresh, and target callbacks plus the configured port.
   */
  constructor(private readonly options: OAuthGatewayOptions) {}

  /** Bound port; 0 before `listen()` settles. */
  get port(): number {
    return this.boundPort
  }

  /**
   * Local URL one connector's manager entry points at.
   * @param id - connector id.
   * @returns the loopback route of that connector.
   */
  urlFor(id: string): string {
    return `http://127.0.0.1:${this.boundPort}/c/${id}`
  }

  /**
   * Headers the manager entry sends with every request.
   * @returns the Bearer nonce header for this gateway.
   */
  headers(): Readonly<Record<string, string>> {
    return { Authorization: `Bearer ${this.nonce}` }
  }

  /**
   * Forget one connector's cached state. The gateway keeps no per-connector
   * cache, so this only documents the sign-out path's intent.
   * @param _id - connector id.
   */
  forget(_id: string): void {}

  /** Start listening on 127.0.0.1; idempotent. */
  async listen(): Promise<void> {
    if (this.server !== undefined) return
    const server = createServer((req, res) => { void this.handle(req, res) })
    server.on('error', (error) => { this.options.log?.(`mcp-oauth gateway listener failed: ${error.name}`) })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.off('listening', onListening); reject(error) }
      const onListening = (): void => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.options.port, '127.0.0.1')
    })
    const address = server.address()
    /* v8 ignore next -- a TCP listen settles with an AddressInfo object. */
    this.boundPort = typeof address === 'object' && address !== null ? address.port : this.options.port
  }

  /** Stop the server and wait for open connections to close; idempotent. */
  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.boundPort = 0
    if (server === undefined) return
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }

  /** Authenticate one request and dispatch it to its connector. */
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(String(req.url), 'http://gateway.invalid')
    const found = ROUTE_PATTERN.exec(url.pathname)
    if (found === null || !this.nonceMatches(req.headers.authorization)) {
      res.writeHead(404)
      res.end()
      return
    }
    const id = String(found[1])
    const suffix = `${found[2] ?? '/'}${url.search}`
    const target = this.options.target(id)
    if (target === undefined) {
      fail(res, 404, 'connector not connected')
      return
    }
    if (!loopbackOrHttps(target)) {
      fail(res, 502, 'connector address must be https')
      return
    }
    const method = String(req.method)
    if (!ACCEPTED_METHODS.has(method)) {
      fail(res, 405, 'method not allowed')
      return
    }
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableFinished) abort.abort() })
    let upstream: Response
    try {
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req)
      const first = await this.options.token(id)
      if (first === undefined) {
        fail(res, 404, 'connector not signed in')
        return
      }
      upstream = await this.forward(target, suffix, req, method, body, first, abort.signal)
      if (upstream.status === 401) {
        const refreshed = await this.options.refresh(id)
        if (refreshed !== undefined) {
          if (upstream.body !== null) void upstream.body.cancel()
          upstream = await this.forward(target, suffix, req, method, body, refreshed, abort.signal)
        }
      }
    } catch (error) {
      /* v8 ignore next -- fetch rejects with Error subclasses. */
      if (!abort.signal.aborted) this.options.log?.(`mcp-oauth gateway upstream failed: ${error instanceof Error ? error.name : 'error'}`)
      fail(res, 502, 'connector upstream failed')
      return
    }
    this.relay(upstream, res, abort)
  }

  /** Whether one Authorization header carries this gateway's nonce. */
  private nonceMatches(header: string | undefined): boolean {
    const given = /^Bearer\s+(.+)$/iu.exec(header ?? '')?.[1] ?? ''
    const left = Buffer.from(given)
    const right = Buffer.from(this.nonce)
    return left.length === right.length && timingSafeEqual(left, right)
  }

  /** Send one request to the connector's upstream and return its response. */
  private async forward(
    target: string,
    suffix: string,
    req: IncomingMessage,
    method: string,
    body: Uint8Array<ArrayBuffer> | undefined,
    token: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const base = new URL(target)
    const route = new URL(suffix, 'http://gateway.invalid')
    base.pathname = `${base.pathname.replace(/\/$/u, '')}/${route.pathname.replace(/^\//u, '')}`
    for (const [key, value] of route.searchParams) base.searchParams.append(key, value)
    const headers = new Headers()
    for (const name of FORWARD_HEADERS) {
      const value = req.headers[name]
      if (typeof value === 'string') headers.set(name, value)
    }
    headers.set('authorization', `Bearer ${token}`)
    return await fetch(base, {
      method,
      headers,
      signal,
      redirect: 'manual',
      ...body === undefined ? {} : { body },
    })
  }

  /** Stream one upstream answer back to the manager. */
  private relay(upstream: Response, res: ServerResponse, abort: AbortController): void {
    const headers: Record<string, string> = {}
    for (const name of RETURN_HEADERS) {
      const value = upstream.headers.get(name)
      if (value !== null) headers[name] = value
    }
    res.writeHead(upstream.status, headers)
    if (upstream.body === null) {
      res.end()
      return
    }
    const body = Readable.fromWeb(upstream.body as never)
    const close = (): void => { body.destroy(); abort.abort() }
    res.on('close', close)
    body.on('error', () => { abort.abort(); res.destroy() })
    body.pipe(res)
  }
}
