/** Local token gateway: nonce routing, token substitution, refresh retry, and streaming relay. */
import { createServer, type IncomingMessage, Server, type ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { OAuthGateway, type OAuthGatewayOptions } from '../src/gateway.ts'

/** One local upstream server and its base URL. */
interface Upstream {
  readonly server: Server
  readonly url: string
  readonly requests: IncomingMessage[]
}

/** Start one upstream MCP stub on a loopback port. */
async function upstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Upstream> {
  const requests: IncomingMessage[] = []
  const server = createServer((req, res) => { requests.push(req); handler(req, res) })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return { server, url: `http://127.0.0.1:${port}`, requests }
}

/** Stop one upstream. */
async function stop(upstreamServer: Upstream): Promise<void> {
  await new Promise<void>((resolve) => { upstreamServer.server.close(() => { resolve() }) })
}

/** Boot one gateway over scripted token, refresh, and target callbacks. */
async function gateway(overrides: Partial<OAuthGatewayOptions> = {}) {
  const token = vi.fn(async (_id: string): Promise<string | undefined> => 'access-1')
  const refresh = vi.fn(async (_id: string): Promise<string | undefined> => 'access-2')
  const target = vi.fn((_id: string): string | undefined => undefined)
  const log = vi.fn()
  const gw = new OAuthGateway({ port: 0, token, refresh, target, log, ...overrides })
  return { gw, token, refresh, target, log }
}

/** Call one route through the gateway with its nonce. */
function call(gw: OAuthGateway, id: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${gw.nonce}`)
  return fetch(gw.urlFor(id), { ...init, headers })
}

it('reports its own route, headers, and lifecycle', async () => {
  const { gw } = await gateway()
  try {
    expect(gw.port).toBe(0)
    await gw.close()
    gw.forget('github')
    const binding = gw.listen()
    expect(gw.listen()).toBe(binding)
    await binding
    expect(gw.port).toBeGreaterThan(0)
    expect(gw.urlFor('github')).toBe(`http://127.0.0.1:${gw.port}/c/github`)
    expect(gw.headers()).toEqual({ Authorization: `Bearer ${gw.nonce}` })
    await gw.listen()
    expect(gw.port).toBeGreaterThan(0)
  } finally { await gw.close() }
  await gw.close()
})

it('rejects unknown routes, a wrong nonce, and unknown connectors', async () => {
  const { gw, target } = await gateway()
  try {
    await gw.listen()
    expect((await fetch(`http://127.0.0.1:${gw.port}/other/github`)).status).toBe(404)
    expect((await fetch(gw.urlFor('github'))).status).toBe(404)
    expect((await fetch(gw.urlFor('github'), { headers: { authorization: `Bearer ${'x'.repeat(gw.nonce.length)}` } })).status).toBe(404)
    expect((await fetch(gw.urlFor('github'), { headers: { authorization: 'Basic abc' } })).status).toBe(404)
    expect((await fetch(gw.urlFor('github'), { headers: { authorization: 'Bearer wrong' } })).status).toBe(404)
    expect((await call(gw, 'github')).status).toBe(404)
    target.mockReturnValue('https://mcp.example.test/mcp')
    const noToken = await gateway({ target, token: async () => undefined })
    try {
      await noToken.gw.listen()
      expect((await call(noToken.gw, 'github')).status).toBe(404)
    } finally { await noToken.gw.close() }
  } finally { await gw.close() }
})

it('refuses plain-HTTP non-loopback targets and unsupported methods', async () => {
  const { gw, target } = await gateway()
  const server = await upstream((_req, res) => { res.writeHead(200); res.end('ok') })
  try {
    await gw.listen()
    target.mockReturnValue('http://mcp.example.test/mcp')
    expect((await call(gw, 'github')).status).toBe(502)
    target.mockReturnValue(server.url)
    expect((await call(gw, 'github', { method: 'PATCH' })).status).toBe(405)
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('forwards the body, headers, and real token, then streams the answer back', async () => {
  const { gw, target, token } = await gateway()
  const server = await upstream((req, res) => {
    res.writeHead(201, { 'content-type': 'application/json', 'mcp-session-id': 'session-1', 'x-ignored': 'no' })
    res.end(JSON.stringify({ method: req.method, body: '' }))
  })
  try {
    await gw.listen()
    target.mockReturnValue(`${server.url}/mcp`)
    const answer = await call(gw, 'github', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-1', 'last-event-id': '7', accept: 'application/json' },
      body: '{"jsonrpc":"2.0"}',
    })
    expect(answer.status).toBe(201)
    expect(answer.headers.get('mcp-session-id')).toBe('session-1')
    expect(answer.headers.get('x-ignored')).toBeNull()
    await vi.waitFor(() => { expect(server.requests[0]?.method).toBe('POST') })
    expect(server.requests[0]?.headers.authorization).toBe('Bearer access-1')
    expect(server.requests[0]?.headers['mcp-session-id']).toBe('session-1')
    expect(server.requests[0]?.headers['last-event-id']).toBe('7')
    expect(token).toHaveBeenCalledWith('github')
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('sends no body for GET and HEAD and relays an empty body', async () => {
  const { gw, target } = await gateway()
  const server = await upstream((_req, res) => {
    res.writeHead(204, { 'content-type': 'text/plain' })
    res.end()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    expect((await call(gw, 'github', { method: 'GET' })).status).toBe(204)
    expect((await call(gw, 'github', { method: 'HEAD' })).status).toBe(204)
    expect(server.requests[0]?.headers['content-length']).toBeUndefined()
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('refreshes once after an upstream 401 and retries with the new token', async () => {
  const { gw, target, refresh } = await gateway()
  const tokens: Array<string | undefined> = []
  const server = await upstream((req, res) => {
    tokens.push(req.headers.authorization)
    if (req.headers.authorization === 'Bearer access-2') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401)
    res.end()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    const answer = await call(gw, 'github', { method: 'POST', body: '{}' })
    expect(answer.status).toBe(200)
    expect(refresh).toHaveBeenCalledOnce()
    expect(tokens).toEqual(['Bearer access-1', 'Bearer access-2'])
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('passes a surviving 401 through without a third attempt', async () => {
  const { gw, target, refresh } = await gateway()
  const server = await upstream((_req, res) => { res.writeHead(401); res.end('{"error":"unauthorized"}') })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    refresh.mockResolvedValue(undefined)
    expect((await call(gw, 'github', { method: 'POST', body: '{}' })).status).toBe(401)
    expect(server.requests).toHaveLength(1)
    refresh.mockResolvedValue('access-2')
    expect((await call(gw, 'github', { method: 'POST', body: '{}' })).status).toBe(401)
    expect(server.requests).toHaveLength(3)
    expect(refresh).toHaveBeenCalledTimes(2)
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('answers 502 when the upstream cannot be reached', async () => {
  const { gw, target, log } = await gateway()
  const server = await upstream((_req, res) => { res.end() })
  try {
    await gw.listen()
    target.mockReturnValue('http://127.0.0.1:1/mcp')
    expect((await call(gw, 'github')).status).toBe(502)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('upstream failed'))
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('forwards a query string and refreshes a bodyless 401 answer', async () => {
  const { gw, target, refresh } = await gateway()
  const seen: string[] = []
  const server = await upstream((req, res) => {
    seen.push(req.url ?? '')
    if (req.headers.authorization === 'Bearer access-2') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401)
    res.end()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    const answer = await fetch(`${gw.urlFor('github')}?x=1&y=two`, {
      method: 'HEAD', headers: { authorization: `Bearer ${gw.nonce}` },
    })
    expect(answer.status).toBe(200)
    expect(refresh).toHaveBeenCalledOnce()
    expect(seen[0]).toContain('?x=1&y=two')
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('answers 502 when the upstream stream ends before its headers', async () => {  const { gw, target } = await gateway()
  const server = await upstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: partial\n\n')
    req.socket.destroy()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    expect((await call(gw, 'github')).status).toBe(502)
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('destroys the answer when the upstream stream fails after its headers', async () => {
  const { gw, target } = await gateway()
  const server = await upstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    res.write('data: partial\n\n')
    setTimeout(() => { res.destroy() }, 30).unref()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    const answer = await call(gw, 'github')
    expect(answer.status).toBe(200)
    await expect(answer.text()).rejects.toThrow()
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('aborts the upstream request when the client leaves', async () => {
  const { gw, target } = await gateway()
  const closed = Promise.withResolvers<undefined>()
  const server = await upstream((req, res) => {
    req.on('close', () => { closed.resolve(undefined) })
    setTimeout(() => { res.writeHead(200); res.end('late') }, 5_000).unref()
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    const controller = new AbortController()
    const pending = call(gw, 'github', { signal: controller.signal }).catch(() => undefined)
    setTimeout(() => { controller.abort() }, 20)
    await pending
    await closed.promise
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('clears a failed bind so a later listen can retry', async () => {
  const server = await upstream((_req, res) => { res.end() })
  const address = server.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const { gw, log } = await gateway({ port })
  try {
    await expect(gw.listen()).rejects.toThrow()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('listener failed'))
    expect(gw.port).toBe(0)
  } finally { await stop(server) }
  try {
    await gw.listen()
    expect(gw.port).toBeGreaterThan(0)
  } finally { await gw.close() }
})

it('shares an in-flight bind and lets close wait for it before a later rebind', async () => {
  const { gw } = await gateway()
  const binding = gw.listen()
  expect(gw.listen()).toBe(binding)
  const closing = gw.close()
  expect(gw.close()).toBe(closing)
  await binding
  await closing
  expect(gw.port).toBe(0)
  await gw.listen()
  expect(gw.port).toBeGreaterThan(0)
  await gw.close()
})

it('closes active gateway connections within its teardown budget', async () => {
  const { gw, target } = await gateway()
  const server = await upstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    res.write('data: partial\n\n')
  })
  try {
    await gw.listen()
    target.mockReturnValue(server.url)
    const answer = await call(gw, 'github')
    expect(answer.status).toBe(200)
    await gw.close()
    await expect(answer.text()).rejects.toThrow()
  } finally {
    await gw.close()
    await stop(server)
  }
})

it('waits for an ongoing close before a new listen rebinds', async () => {
  const { gw } = await gateway()
  await gw.listen()
  const closing = gw.close()
  const relisten = gw.listen()
  await closing
  await relisten
  expect(gw.port).toBeGreaterThan(0)
  await gw.close()
})

it('lets close finish while a bind fails underneath it', async () => {
  const server = await upstream((_req, res) => { res.end() })
  const address = server.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const { gw } = await gateway({ port })
  try {
    const binding = gw.listen()
    const closing = gw.close()
    await expect(binding).rejects.toThrow()
    await closing
    expect(gw.port).toBe(0)
  } finally { await stop(server) }
})

it('stops waiting for a stuck listener close after its teardown budget', async () => {
  const { gw } = await gateway()
  await gw.listen()
  const close = vi.spyOn(Server.prototype, 'close')
  close.mockImplementationOnce(function (this: Server) { return this.close() })
  const closeAll = vi.spyOn(Server.prototype, 'closeAllConnections')
  try {
    const started = Date.now()
    await gw.close()
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(closeAll).toHaveBeenCalledTimes(2)
  } finally {
    close.mockRestore()
    closeAll.mockRestore()
  }
})
