/** QQ adapter: credential check, gateway lifecycle, message normalization, and passive replies. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { qqAdapter } from '../src/qq.ts'
import { PermanentSendError } from '../src/retry.ts'
import { FakeSocket } from './discord-socket.ts'

/** App id every scripted connection uses. */
const APP_ID = 'app-id'
/** Client secret every scripted connection uses. */
const APP_SECRET = 'app-secret'
/** App access token the scripted token answer names. */
const TOKEN = 'access-token'
/** QQ OpenAPI origin the adapter must call. */
const API = 'https://api.sgroup.qq.com'
/** QQ token origin the adapter must call. */
const TOKEN_API = 'https://bots.qq.com'
/** Gateway URL the scripted `/gateway` answer names. */
const GATEWAY = 'wss://qq.example'
/** Gateway URL the scripted token answer is requested from. */
const TOKEN_URL = `${TOKEN_API}/app/getAppAccessToken`
/** Inbound C2C message dispatch used by the direct-chat specs. */
const C2C_MESSAGE = {
  op: 0, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'm1', content: ' hi ', author: { user_openid: 'user-1' } },
}
/** Inbound group `@` message dispatch used by the group specs. */
const GROUP_MESSAGE = {
  op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 2, d: {
    id: 'm2', content: ' ping ', group_openid: 'group-1', author: { member_openid: 'member-1' },
  },
}

/** One recorded HTTP call. */
interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: Record<string, unknown>
  readonly headers: Record<string, string>
}

/** One status the adapter reported. */
interface RecordedStatus {
  readonly state: 'ready' | 'reconnecting'
  readonly error?: string
}

/** One scripted fetch answer: a response, a rejection, or a promise the spec settles. */
type Scripted = Response | Error | Promise<Response>

/** Maps one recorded call to its answer; undefined leaves the call pending. */
type Route = (call: RecordedCall) => Scripted | undefined

/** Adapter environment plus the observations the specs assert on. */
interface Harness {
  readonly env: ImAdapterEnv
  readonly handlers: ImAdapterHandlers
  readonly calls: RecordedCall[]
  readonly messages: ImInboundMessage[]
  readonly statuses: RecordedStatus[]
  readonly warnings: string[]
  readonly hooks: { failMessages: boolean }
}

/** Transports created by the specs, stopped after each test. */
const transports: ImTransport[] = []

/**
 * Build one JSON HTTP answer.
 * @param value - JSON body.
 * @param status - HTTP status.
 * @param headers - extra response headers.
 * @returns the response.
 */
function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/**
 * Build one HTTP answer without a body.
 * @param status - HTTP status.
 * @returns the response.
 */
function empty(status = 200): Response {
  return new Response('', { status })
}

/**
 * Build one adapter environment whose fetch answers from a route.
 * @param route - answer for one recorded call.
 * @param options - environment overrides.
 * @returns the environment, handlers, and observations.
 */
function createHarness(route: Route, options: { readonly signal?: AbortSignal } = {}): Harness {
  const calls: RecordedCall[] = []
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const hooks: Harness['hooks'] = { failMessages: false }
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    const raw = init?.body
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {},
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    }
    calls.push(call)
    const answer = route(call)
    if (answer === undefined) return new Promise<Response>(() => {})
    if (answer instanceof Error) return Promise.reject(answer)
    return Promise.resolve(answer)
  })
  const env: ImAdapterEnv = {
    fetch: fetchImpl,
    logger: {
      warn: (message) => { warnings.push(message) },
    },
    state: {
      get: () => undefined,
      set: () => Promise.resolve(),
    },
    signal: options.signal ?? new AbortController().signal,
  }
  const handlers: ImAdapterHandlers = {
    async onMessage(message) {
      messages.push(message)
      // A non-Error refusal proves the adapter still logs diagnostic text.
      if (hooks.failMessages) throw 'bridge refused the message'
    },
    onStatus(state, error) {
      if (error === undefined) statuses.push({ state })
      else statuses.push({ state, error })
    },
  }
  return { env, handlers, calls, messages, statuses, warnings, hooks }
}

/**
 * Route the token and gateway lookups, then a queue of OpenAPI answers.
 * @param answers - OpenAPI answers in call order.
 * @returns the route.
 */
function apiRoute(answers: readonly Scripted[]): Route {
  const queue = [...answers]
  return (call) => {
    if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
    if (call.url === `${API}/gateway`) return json({ url: GATEWAY })
    if (call.url === `${API}/users/@me`) return json({ username: 'qqbot' })
    return queue.shift()
  }
}

/**
 * Start the adapter and remember its transport for teardown.
 * @param h - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport.
 */
async function connect(
  h: Harness,
  fields: Readonly<Record<string, string>> = { appId: APP_ID, appSecret: APP_SECRET },
): Promise<ImTransport> {
  const transport = await qqAdapter.connect(fields, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/** The socket the adapter opened last. */
function lastSocket(): FakeSocket {
  const socket = FakeSocket.opened.at(-1)
  if (socket === undefined) throw new Error('the adapter opened no socket')
  return socket
}

/**
 * Connect one transport that already received the given inbound message, so replying has a chat.
 * @param route - OpenAPI answer for everything after the token and gateway lookups.
 * @param message - dispatch packet of the inbound message.
 * @returns the harness and its live transport.
 */
async function connectedWithMessage(
  route: Route,
  message: Record<string, unknown>,
): Promise<{ readonly h: Harness; readonly transport: ImTransport }> {
  const h = createHarness((call) => {
    if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
    if (call.url === `${API}/gateway`) return json({ url: GATEWAY })
    return route(call)
  })
  const transport = await connect(h)
  await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
  const socket = lastSocket()
  socket.emitPacket({ op: 10, d: {} })
  socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1' } })
  socket.emitPacket(message)
  expect(h.messages).toHaveLength(1)
  return { h, transport }
}

/**
 * Connect one transport that already received a direct message.
 * @param route - OpenAPI answer for everything after the token and gateway lookups.
 * @returns the harness and its live transport.
 */
async function connectedWithChat(route: Route): Promise<{ readonly h: Harness; readonly transport: ImTransport }> {
  return await connectedWithMessage(route, C2C_MESSAGE)
}

beforeEach(() => {
  FakeSocket.reset()
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('check', () => {
  it('reports the bot account the credentials belong to', async () => {
    const h = createHarness(apiRoute([]))
    await expect(qqAdapter.check({ appId: ` ${APP_ID} `, appSecret: ` ${APP_SECRET} ` }, h.env))
      .resolves.toEqual({ account: '@qqbot' })
    expect(h.calls[0]).toMatchObject({ url: TOKEN_URL, method: 'POST', body: { appId: APP_ID, clientSecret: APP_SECRET } })
    expect(h.calls[1]).toMatchObject({
      url: `${API}/users/@me`,
      method: 'GET',
      headers: { authorization: `QQBot ${TOKEN}` },
    })
  })

  it('reports the app id when the profile is unavailable', async () => {
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
      return new Error('profile offline')
    })
    await expect(qqAdapter.check({ appId: APP_ID, appSecret: APP_SECRET }, h.env)).resolves.toEqual({ account: APP_ID })
  })

  it('reports the app id when the profile names no username', async () => {
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
      return json({})
    })
    await expect(qqAdapter.check({ appId: APP_ID, appSecret: APP_SECRET }, h.env)).resolves.toEqual({ account: APP_ID })
  })

  it('asks for both credentials first', async () => {
    const h = createHarness(apiRoute([]))
    await expect(qqAdapter.check({}, h.env)).rejects.toThrow('Paste the app id and client secret first')
    await expect(qqAdapter.check({ appId: APP_ID }, h.env)).rejects.toThrow('Paste the app id and client secret first')
    await expect(qqAdapter.check({ appSecret: APP_SECRET }, h.env))
      .rejects.toThrow('Paste the app id and client secret first')
    expect(h.calls).toEqual([])
  })

  it('surfaces a token refusal as a permanent error', async () => {
    const h = createHarness(() => json({ error_reason: 'invalid app id' }, 401))
    const refused = qqAdapter.check({ appId: APP_ID, appSecret: APP_SECRET }, h.env)
    await expect(refused).rejects.toBeInstanceOf(PermanentSendError)
    await expect(refused).rejects.toThrow('invalid app id')
  })

  it('falls back to the alternate refusal text', async () => {
    const h = createHarness(() => json({ error: 'boom' }, 500))
    await expect(qqAdapter.check({ appId: APP_ID, appSecret: APP_SECRET }, h.env)).rejects.toThrow('boom')
  })

  it('falls back to the status text for a bodyless refusal', async () => {
    const h = createHarness(() => empty(200))
    await expect(qqAdapter.check({ appId: APP_ID, appSecret: APP_SECRET }, h.env)).rejects.toThrow('QQ answered 200')
  })
})

describe('connect', () => {
  it('refuses empty credentials', async () => {
    const h = createHarness(apiRoute([]))
    await expect(qqAdapter.connect({}, h.env, h.handlers))
      .rejects.toThrow('Paste the app id and client secret first')
  })

  it('starts the gateway, identifies, and normalizes direct and group messages', async () => {
    const h = createHarness(apiRoute([]))
    const transport = await connect(h)
    expect(typeof transport.send).toBe('function')
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    expect(socket.url).toBe(GATEWAY)
    socket.emitPacket({ op: 10, d: { heartbeat_interval: 50 } })
    expect(socket.frames[0]).toMatchObject({
      op: 2,
      d: {
        token: `QQBot ${TOKEN}`, intents: 33554432, shard: [0, 1],
        properties: { browser: 'unknown', device: 'unknown' },
      },
    })
    socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1' } })
    expect(h.statuses).toEqual([{ state: 'ready' }])
    socket.emitPacket(C2C_MESSAGE)
    socket.emitPacket(GROUP_MESSAGE)
    socket.emitPacket({ op: 0, t: 'C2C_MESSAGE_CREATE', s: 3, d: { id: 'm3', author: { user_openid: 'user-2' } } })
    socket.emitPacket({ op: 0, t: 'AT_MESSAGE_CREATE', s: 4, d: { id: 'm4' } })
    expect(h.messages).toEqual([
      { chatId: 'user-1', chatKind: 'direct', senderId: 'user-1', senderName: 'user-1', messageId: 'm1', text: 'hi', mentioned: false },
      { chatId: 'group-1', chatKind: 'group', senderId: 'member-1', senderName: 'member-1', messageId: 'm2', text: 'ping', mentioned: true },
      { chatId: 'user-2', chatKind: 'direct', senderId: 'user-2', senderName: 'user-2', messageId: 'm3', text: '', mentioned: false },
    ])
  })

  it('ignores messages it cannot attribute', async () => {
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    socket.emitPacket({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: 'm1' } })
    socket.emitPacket({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: 'm2', author: {} } })
    socket.emitPacket({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'm3', group_openid: 'group-1', author: {} } })
    socket.emitPacket({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { author: { user_openid: 'user-1' } } })
    expect(h.messages).toEqual([])
  })

  it('reports ready for a READY without a payload', async () => {
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    lastSocket().emitPacket({ op: 0, t: 'READY' })
    expect(h.statuses).toEqual([{ state: 'ready' }])
  })

  it('ignores packets it cannot read and events it does not handle', async () => {
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    socket.emitRaw('not JSON')
    socket.emit('error')
    socket.emitPacket({ op: 5 })
    socket.emitPacket({ op: 10 })
    socket.emitPacket({ op: 0, t: 'GROUP_ADD_ROBOT' })
    expect(h.statuses).toEqual([])
    expect(h.messages).toEqual([])
  })

  it('logs a message the bridge refused', async () => {
    const h = createHarness(apiRoute([]))
    h.hooks.failMessages = true
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    lastSocket().emitPacket(C2C_MESSAGE)
    await vi.waitFor(() => { expect(h.warnings).toHaveLength(1) })
    expect(h.warnings[0]).toContain('was not delivered')
  })

  it('reconnects and resumes after the gateway asks for it', async () => {
    vi.useFakeTimers()
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: { heartbeat_interval: 100 } })
    first.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1' } })
    first.emitPacket(C2C_MESSAGE)
    first.emitPacket({ op: 7 })
    expect(first.closes).toEqual([{ code: 4000, reason: 'Reconnect requested' }])
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'QQ gateway closed')).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 6, d: { token: `QQBot ${TOKEN}`, session_id: 'sess-1', seq: 2 } })
    second.emitPacket({ op: 0, t: 'RESUMED' })
    expect(h.statuses.filter(status => status.state === 'ready')).toHaveLength(2)
  })

  it('identifies again after an invalid session', async () => {
    vi.useFakeTimers()
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: {} })
    first.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1' } })
    first.emitPacket({ op: 9, d: false })
    expect(first.closes).toEqual([{ code: 4000, reason: 'Invalid session' }])
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 2, d: { token: `QQBot ${TOKEN}` } })
  })

  it('keeps the session for a resumable invalid session', async () => {
    vi.useFakeTimers()
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: {} })
    first.emitPacket({ op: 0, t: 'READY', d: { session_id: 'sess-1' } })
    first.emitPacket({ op: 9, d: true })
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 6, d: { session_id: 'sess-1', seq: null } })
  })

  it('answers server heartbeats and closes when one is not acknowledged', async () => {
    vi.useFakeTimers()
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const socket = lastSocket()
    socket.emitPacket({ op: 10, d: { heartbeat_interval: 100 } })
    socket.emitPacket({ op: 1 })
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: null })
    await vi.advanceTimersByTimeAsync(100)
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: null })
    socket.emitPacket({ op: 11 })
    socket.emitPacket({ op: 0, t: 'READY', s: 7, d: { session_id: 'sess-1' } })
    socket.emitPacket({ op: 1 })
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: 7 })
    socket.emitPacket({ op: 11 })
    await vi.advanceTimersByTimeAsync(100)
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: 7 })
    await vi.advanceTimersByTimeAsync(100)
    expect(socket.closes).toEqual([{ code: 4000, reason: 'Heartbeat lost' }])
    const sent = socket.frames.length
    socket.emitPacket({ op: 1 })
    expect(socket.frames).toHaveLength(sent)
  })

  it('retries a transient token failure', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) {
        attempts += 1
        return attempts === 1 ? new Error('offline') : json({ access_token: TOKEN })
      }
      return json({ url: GATEWAY })
    })
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'offline')).toBe(true)
    expect(FakeSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.opened).toHaveLength(1)
  })

  it('stops retrying when the credentials are refused', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => json({ error_reason: 'invalid app id' }, 401))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.warnings[0]).toContain('invalid app id')
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'invalid app id')).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toHaveLength(1)
    expect(FakeSocket.opened).toEqual([])
  })

  it('stops retrying when the gateway API refuses', async () => {
    vi.useFakeTimers()
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
      return json({ message: 'invalid token' }, 401)
    })
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.warnings[0]).toContain('invalid token')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toHaveLength(2)
    expect(FakeSocket.opened).toEqual([])
  })

  it('retries a transient gateway refusal', async () => {
    vi.useFakeTimers()
    let lookups = 0
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
      lookups += 1
      return lookups === 1 ? json({ error: 'server error' }, 500) : json({ url: GATEWAY })
    })
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'server error')).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.opened).toHaveLength(1)
  })

  it('reports a gateway answer without a url as a refusal', async () => {
    vi.useFakeTimers()
    const h = createHarness((call) => {
      if (call.url === TOKEN_URL) return json({ access_token: TOKEN })
      return json({})
    })
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.warnings[0]).toContain('QQ refused the gateway')
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'QQ refused the gateway'))
      .toBe(true)
    expect(FakeSocket.opened).toEqual([])
  })

  it('retries a socket that cannot open', async () => {
    vi.useFakeTimers()
    FakeSocket.failures = 1
    const h = createHarness(apiRoute([]))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error?.includes('could not open'))).toBe(true)
    expect(FakeSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.opened).toHaveLength(1)
    expect(lastSocket().url).toBe(GATEWAY)
  })

  it('stops during a retry wait before a socket opens', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => new Error('offline'))
    const transport = await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(true)
    await transport.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeSocket.opened).toEqual([])
    expect(h.calls).toHaveLength(1)
  })

  it('stops before the token arrives', async () => {
    const lookup = Promise.withResolvers<Response>()
    const h = createHarness(() => lookup.promise)
    const transport = await connect(h)
    await transport.stop()
    lookup.resolve(json({ access_token: TOKEN }))
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(FakeSocket.opened).toEqual([])
  })

  it('stops the socket and stops delivering', async () => {
    const { h, transport } = await connectedWithChat(() => json({ id: 'm3' }))
    const socket = lastSocket()
    await transport.stop()
    expect(socket.closes).toEqual([{ code: 1000, reason: 'stop' }])
    socket.emitPacket(C2C_MESSAGE)
    expect(h.messages).toHaveLength(1)
    await expect(transport.send('hi')).rejects.toThrow('qq transport stopped')
    await expect(transport.stop()).resolves.toBeUndefined()
  })

  it('stops when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness(apiRoute([]), { signal: controller.signal })
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    controller.abort(new Error('owner left'))
    expect(lastSocket().closes).toEqual([{ code: 1000, reason: 'stop' }])
    expect(h.messages).toEqual([])
  })

  it('does not fetch when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness(apiRoute([]), { signal: controller.signal })
    const transport = await connect(h)
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(h.calls).toEqual([])
    expect(FakeSocket.opened).toEqual([])
    await expect(transport.send('hi')).rejects.toThrow('qq transport stopped')
  })
})

describe('sending', () => {
  it('sends a passive reply to a direct chat', async () => {
    const { h, transport } = await connectedWithChat(() => json({ id: 'm3' }))
    await expect(transport.send('hello')).resolves.toEqual({ messageId: 'm3' })
    expect(h.calls.at(-1)).toMatchObject({
      url: `${API}/v2/users/user-1/messages`,
      method: 'POST',
      headers: { authorization: `QQBot ${TOKEN}` },
      body: { markdown: { content: 'hello' }, msg_type: 2, msg_id: 'm1', msg_seq: 1 },
    })
  })

  it('sends a passive reply to a group', async () => {
    const { h, transport } = await connectedWithMessage(() => json({ id: 'm4' }), GROUP_MESSAGE)
    await expect(transport.send('hello')).resolves.toEqual({ messageId: 'm4' })
    expect(h.calls.at(-1)).toMatchObject({
      url: `${API}/v2/groups/group-1/messages`,
      body: { msg_id: 'm2', msg_seq: 1 },
    })
  })

  it('converts the reply to the Markdown subset QQ renders', async () => {
    const { h, transport } = await connectedWithChat(() => json({ id: 'm3' }))
    await transport.send('| name | role |\n| --- | --- |\n| Ada | pilot |')
    expect(h.calls.at(-1)?.body).toEqual({
      markdown: { content: '- name：Ada；role：pilot' },
      msg_type: 2,
      msg_id: 'm1',
      msg_seq: 1,
    })
  })

  it('increments msg_seq for every chunk', async () => {
    let sent = 0
    const { h, transport } = await connectedWithChat(() => {
      sent += 1
      return json({ id: `m${sent}` })
    })
    await expect(transport.send('word '.repeat(900))).resolves.toEqual({ messageId: 'm3' })
    const posts = h.calls.filter(call => call.url.endsWith('/messages'))
    expect(posts).toHaveLength(3)
    expect(posts.map(call => call.body.msg_seq)).toEqual([1, 2, 3])
    expect(posts.map(call => call.body.msg_id)).toEqual(['m1', 'm1', 'm1'])
  })

  it('resends a refused markdown body as plain text', async () => {
    const answers: Scripted[] = [json({ code: 40034090, message: 'markdown refused' }), json({ id: 'm3' })]
    const { h, transport } = await connectedWithChat(() => answers.shift())
    await expect(transport.send('**hello**')).resolves.toEqual({ messageId: 'm3' })
    const posts = h.calls.filter(call => call.url.endsWith('/messages'))
    expect(posts[0]?.body).toMatchObject({ markdown: { content: '**hello**' }, msg_type: 2, msg_seq: 1 })
    expect(posts[1]?.body).toEqual({ content: 'hello', msg_type: 0, msg_id: 'm1', msg_seq: 1 })
  })

  it('rejects when the plain resend also fails', async () => {
    const answers: Scripted[] = [json({ code: 40034090, message: 'markdown refused' }), json({ message: 'server error' }, 500)]
    const { transport } = await connectedWithChat(() => answers.shift())
    await expect(transport.send('hello')).rejects.toThrow('server error')
  })

  it('maps a reply-window refusal to a permanent error', async () => {
    const { transport } = await connectedWithChat(() => json({ code: 11223, message: 'reply window expired' }))
    await expect(transport.send('hello')).rejects.toBeInstanceOf(PermanentSendError)
  })

  it('keeps a transient refusal transient', async () => {
    const { transport } = await connectedWithChat(() => empty(500))
    const refused = transport.send('hello')
    await expect(refused).rejects.toThrow('QQ answered 500')
    await expect(refused).rejects.not.toBeInstanceOf(PermanentSendError)
  })

  it('waits out a rate limit and retries the same part', async () => {
    const answers: Scripted[] = [
      json({ err_code: 12345, message: 'rate limited' }, 429, { 'retry-after': '2' }),
      json({ id: 'm5' }),
    ]
    const { h, transport } = await connectedWithChat(() => answers.shift())
    vi.useFakeTimers()
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(h.calls.filter(call => call.url.endsWith('/messages'))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(sending).resolves.toEqual({ messageId: 'm5' })
    const posts = h.calls.filter(call => call.url.endsWith('/messages'))
    expect(posts).toHaveLength(2)
    expect(posts.map(call => call.body.msg_seq)).toEqual([1, 1])
  })

  it('treats a rate limit without a wait as transient', async () => {
    const { transport } = await connectedWithChat(() => json({ message: 'rate limited' }, 429))
    await expect(transport.send('hello')).rejects.toThrow('rate limited')
  })

  it('returns no id when the answer names none', async () => {
    const { transport } = await connectedWithChat(() => json({}))
    await expect(transport.send('hello')).resolves.toEqual({})
  })

  it('turns a non-Error rejection into an error', async () => {
    const { transport } = await connectedWithChat(() => { throw 'offline' })
    await expect(transport.send('hello')).rejects.toThrow('offline')
  })

  it('keeps a network failure as its error', async () => {
    const { transport } = await connectedWithChat(() => new Error('offline'))
    await expect(transport.send('hello')).rejects.toThrow('offline')
  })

  it('refuses to send before any chat wrote', async () => {
    const h = createHarness(apiRoute([]))
    const transport = await connect(h)
    await expect(transport.send('hello')).rejects.toThrow('QQ has no chat to answer yet')
  })
})
