/** Discord adapter: credential check, gateway lifecycle, message normalization, and REST sends. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { discordAdapter } from '../src/discord.ts'
import { PermanentSendError } from '../src/retry.ts'
import { FakeSocket } from './discord-socket.ts'

/** Bot token every scripted connection uses. */
const TOKEN = 'bot-token'
/** REST origin the adapter must call. */
const API = 'https://discord.com/api/v10'
/** Gateway URL the scripted `/gateway/bot` answer names. */
const GATEWAY = 'wss://gateway.example/?v=10&encoding=json'
/** Gateway the adapter falls back to when Discord names none. */
const PUBLIC_GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json'
/** Resume URL the scripted READY names. */
const RESUME = 'wss://resume.example/?v=10&encoding=json'
/** Bot account the scripted READY reports. */
const SELF = { id: '42', username: 'botty' }
/** Channel id of the direct chat the reply tests answer. */
const CHAT = 'dm1'

/** One recorded REST call. */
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
  readonly hooks: { failMessages: boolean; failWithError: boolean }
}

/** Transports created by the specs, stopped after each test. */
const transports: ImTransport[] = []

/**
 * Build one JSON HTTP answer.
 * @param value - JSON body.
 * @param status - HTTP status.
 * @returns the response.
 */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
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
  const hooks: Harness['hooks'] = { failMessages: false, failWithError: false }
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
      if (hooks.failWithError) throw new Error('bridge failed the message')
    },
    onStatus(state, error) {
      if (error === undefined) statuses.push({ state })
      else statuses.push({ state, error })
    },
  }
  return { env, handlers, calls, messages, statuses, warnings, hooks }
}

/**
 * Route the gateway lookup to the scripted URL and everything else to a queue.
 * @param answers - REST answers in call order.
 * @returns the route.
 */
function restRoute(answers: readonly Scripted[]): Route {
  const queue = [...answers]
  return (call) => {
    if (call.url.includes('/gateway/bot')) return json({ url: GATEWAY })
    return queue.shift()
  }
}

/**
 * Start the adapter and remember its transport for teardown.
 * @param h - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport.
 */
async function connect(h: Harness, fields: Readonly<Record<string, string>> = { token: TOKEN }): Promise<ImTransport> {
  const transport = await discordAdapter.connect(fields, h.env, h.handlers)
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
 * Connect one transport that already received a direct message, so sending has a chat.
 * @param route - REST answer for everything after the gateway lookup.
 * @returns the harness and its live transport.
 */
async function connectedWithChat(route: Route): Promise<{ readonly h: Harness; readonly transport: ImTransport }> {
  const h = createHarness(call => (call.url.includes('/gateway/bot') ? json({ url: GATEWAY }) : route(call)))
  const transport = await connect(h)
  await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
  const socket = lastSocket()
  socket.emitPacket({ op: 10, d: {} })
  socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { user: SELF } })
  socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm1', channel_id: CHAT, content: 'hi', author: { id: 'u1', username: 'ada' } } })
  expect(h.messages).toHaveLength(1)
  return { h, transport }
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
  it('reports the account the token belongs to', async () => {
    const h = createHarness(() => json({ id: '42', username: 'botty', bot: true }))
    await expect(discordAdapter.check({ token: ` ${TOKEN} ` }, h.env)).resolves.toEqual({ account: '@botty' })
    expect(h.calls[0]?.url).toBe(`${API}/users/@me`)
    expect(h.calls[0]?.headers.authorization).toBe(`Bot ${TOKEN}`)
  })

  it('falls back to the user id when Discord reports no username', async () => {
    const h = createHarness(() => json({ id: '42', bot: true }))
    await expect(discordAdapter.check({ token: TOKEN }, h.env)).resolves.toEqual({ account: '42' })
  })

  it('asks for a token first', async () => {
    const h = createHarness(() => undefined)
    await expect(discordAdapter.check({}, h.env)).rejects.toThrow('Paste the bot token first')
    await expect(discordAdapter.check({ token: '   ' }, h.env)).rejects.toThrow('Paste the bot token first')
    expect(h.calls).toEqual([])
  })

  it('refuses a token that is not a bot token', async () => {
    const h = createHarness(() => json({ id: '42', username: 'ada', bot: false }))
    await expect(discordAdapter.check({ token: TOKEN }, h.env))
      .rejects.toThrow('This token does not belong to a Discord bot')
  })

  it('refuses a token Discord does not attribute', async () => {
    const h = createHarness(() => json({ username: 'botty', bot: true }))
    await expect(discordAdapter.check({ token: TOKEN }, h.env))
      .rejects.toThrow('Discord did not say who this token belongs to')
  })

  it('surfaces a refusal message as a permanent error', async () => {
    const h = createHarness(() => json({ message: '401: Unauthorized' }, 401))
    const refused = discordAdapter.check({ token: TOKEN }, h.env)
    await expect(refused).rejects.toBeInstanceOf(PermanentSendError)
    await expect(refused).rejects.toThrow('401: Unauthorized')
  })

  it('falls back to the status text for a bodyless refusal', async () => {
    const h = createHarness(() => empty(500))
    await expect(discordAdapter.check({ token: TOKEN }, h.env)).rejects.toThrow('Discord answered 500')
  })
})

describe('connect', () => {
  it('refuses an empty token', async () => {
    const h = createHarness(() => undefined)
    await expect(discordAdapter.connect({}, h.env, h.handlers)).rejects.toThrow('Paste the bot token first')
  })

  it('starts the gateway and normalizes direct and group messages', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    const transport = await connect(h)
    expect(typeof transport.send).toBe('function')
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    expect(socket.url).toBe(GATEWAY)
    socket.emitPacket({ op: 10, d: { heartbeat_interval: 50 } })
    expect(socket.frames[0]).toMatchObject({
      op: 2,
      d: { token: TOKEN, intents: 37377, properties: { browser: 'unknown', device: 'unknown' } },
    })
    socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1', user: SELF } })
    expect(h.statuses).toEqual([{ state: 'ready' }])
    socket.emitPacket({
      op: 0, t: 'MESSAGE_CREATE', s: 2, d: {
        id: 'm1', channel_id: 'c1', guild_id: 'g1', channel: { name: 'general' },
        content: ' <@42> hi <@!42> ', author: { id: 'u1', username: 'ada' }, mentions: [{ id: '42' }],
      },
    })
    socket.emitPacket({
      op: 0, t: 'MESSAGE_CREATE', s: 3, d: {
        id: 'm2', channel_id: 'dm2', content: 'hello', author: { id: 'u2', username: 'bob' },
      },
    })
    socket.emitPacket({
      op: 0, t: 'MESSAGE_CREATE', s: 4, d: {
        id: 'm3', channel_id: 'c3', guild_id: 'g1', content: 'hey <@42>',
        author: { id: 'u3', username: 'eve' }, mentions: [{ id: '9' }],
      },
    })
    socket.emitPacket({
      op: 0, t: 'MESSAGE_CREATE', s: 5, d: {
        id: 'm4', channel_id: 'c4', guild_id: 'g1', content: 'plain', author: { id: 'u4', username: 'zoe' },
      },
    })
    expect(h.messages).toEqual([
      { chatId: 'c1', chatKind: 'group', chatTitle: 'general', senderId: 'u1', senderName: 'ada', messageId: 'm1', text: 'hi', mentioned: true },
      { chatId: 'dm2', chatKind: 'direct', senderId: 'u2', senderName: 'bob', messageId: 'm2', text: 'hello', mentioned: false },
      { chatId: 'c3', chatKind: 'group', senderId: 'u3', senderName: 'eve', messageId: 'm3', text: 'hey <@42>', mentioned: false },
      { chatId: 'c4', chatKind: 'group', senderId: 'u4', senderName: 'zoe', messageId: 'm4', text: 'plain', mentioned: false },
    ])
  })

  it('reports ready for a READY without a user', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    lastSocket().emitPacket({ op: 0, t: 'READY', d: { session_id: 'sess-1' } })
    expect(h.statuses).toEqual([{ state: 'ready' }])
  })

  it('ignores packets it cannot read and events it does not handle', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    socket.emitRaw('not JSON')
    socket.emit('error')
    socket.emitPacket({ op: 5 })
    socket.emitPacket({ op: 10 })
    socket.emitPacket({ op: 0, t: 'TYPING_START', d: { channel_id: CHAT } })
    expect(h.statuses).toEqual([])
    expect(h.messages).toEqual([])
  })

  it('ignores messages it cannot attribute', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { user: SELF } })
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', author: { id: 'b1', bot: true } } })
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm2', channel_id: 'c2' } })
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm3', author: { id: 'u1' } } })
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: 'c4', author: { id: 'u1' } } })
    expect(h.messages).toEqual([])
  })

  it('delivers a message without a sender identity or text', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    const socket = lastSocket()
    socket.emitPacket({ op: 0, t: 'READY', d: { user: SELF } })
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', author: {} } })
    expect(h.messages).toEqual([
      { chatId: 'c1', chatKind: 'direct', senderId: '', senderName: '', messageId: 'm1', text: '', mentioned: false },
    ])
  })

  it('logs a message the bridge refused with an Error rejection', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    h.hooks.failWithError = true
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    lastSocket().emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', author: { id: 'u1' } } })
    await vi.waitFor(() => { expect(h.warnings).toHaveLength(1) })
    expect(h.warnings[0]).toContain('bridge failed the message')
  })

  it('logs a message the bridge refused', async () => {
    const h = createHarness(() => json({ url: GATEWAY }))
    h.hooks.failMessages = true
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    lastSocket().emitPacket({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', author: { id: 'u1' } } })
    await vi.waitFor(() => { expect(h.warnings).toHaveLength(1) })
    expect(h.warnings[0]).toContain('was not delivered')
  })

  it('falls back to the public gateway when the lookup is refused', async () => {
    const h = createHarness(() => new Error('offline'))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    expect(lastSocket().url).toBe(PUBLIC_GATEWAY)
  })

  it('adds the protocol version and encoding to the address Discord names', async () => {
    const h = createHarness(() => json({ url: 'wss://gateway.example' }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    expect(lastSocket().url).toBe(GATEWAY)
  })

  it('falls back when Discord names an unusable gateway', async () => {
    const h = createHarness(() => json({ url: 'not a url' }))
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    expect(lastSocket().url).toBe(PUBLIC_GATEWAY)
  })

  it('falls back to the public gateway when the lookup names no url', async () => {
    const missing = createHarness(() => json({}))
    await connect(missing)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    expect(lastSocket().url).toBe(PUBLIC_GATEWAY)
    const blank = createHarness(() => json({ url: '' }))
    await connect(blank)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(2) })
    expect(lastSocket().url).toBe(PUBLIC_GATEWAY)
  })

  it('retries a socket that cannot open', async () => {
    vi.useFakeTimers()
    FakeSocket.failures = 1
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error?.includes('could not open'))).toBe(true)
    expect(FakeSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(250)
    expect(FakeSocket.opened).toHaveLength(1)
    expect(lastSocket().url).toBe(GATEWAY)
  })

  it('reconnects and resumes after the gateway asks for it', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: { heartbeat_interval: 100 } })
    first.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1', resume_gateway_url: RESUME, user: SELF } })
    first.emitPacket({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'm1', channel_id: CHAT, content: 'hi', author: { id: 'u1' } } })
    first.emitPacket({ op: 7 })
    expect(first.closes).toEqual([{ code: 4000, reason: 'Reconnect requested' }])
    expect(h.statuses.some(status => status.state === 'reconnecting' && status.error === 'Discord gateway closed')).toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    expect(second.url).toBe(RESUME)
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 6, d: { token: TOKEN, session_id: 'sess-1', seq: 2 } })
    second.emitPacket({ op: 0, t: 'RESUMED' })
    expect(h.statuses.filter(status => status.state === 'ready')).toHaveLength(2)
  })

  it('identifies again after an invalid session', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: {} })
    first.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess-1', user: SELF } })
    first.emitPacket({ op: 9, d: false })
    expect(first.closes).toEqual([{ code: 4000, reason: 'Invalid session' }])
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 2, d: { token: TOKEN } })
  })

  it('keeps the session for a resumable invalid session', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const first = lastSocket()
    first.emitPacket({ op: 10, d: {} })
    first.emitPacket({ op: 0, t: 'READY', d: { session_id: 'sess-1', user: SELF } })
    first.emitPacket({ op: 9, d: true })
    await vi.advanceTimersByTimeAsync(2000)
    const second = lastSocket()
    second.emitPacket({ op: 10, d: {} })
    expect(second.frames[0]).toMatchObject({ op: 6, d: { session_id: 'sess-1', seq: null } })
  })

  it('answers server heartbeats and closes when one is not acknowledged', async () => {
    vi.useFakeTimers()
    const h = createHarness(() => json({ url: GATEWAY }))
    await connect(h)
    await vi.advanceTimersByTimeAsync(0)
    const socket = lastSocket()
    socket.emitPacket({ op: 10, d: { heartbeat_interval: 100 } })
    socket.emitPacket({ op: 1 })
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: null })
    await vi.advanceTimersByTimeAsync(100)
    expect(socket.frames.at(-1)).toMatchObject({ op: 1, d: null })
    socket.emitPacket({ op: 11 })
    socket.emitPacket({ op: 0, t: 'READY', s: 7, d: { user: SELF } })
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

  it('stops before the gateway opens a socket', async () => {
    const lookup = Promise.withResolvers<Response>()
    const h = createHarness(call => (call.url.includes('/gateway/bot') ? lookup.promise : undefined))
    const transport = await connect(h)
    await transport.stop()
    lookup.resolve(json({ url: GATEWAY }))
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(FakeSocket.opened).toEqual([])
  })

  it('stops the socket and stops delivering', async () => {
    const { h, transport } = await connectedWithChat(() => json({ id: 'x' }))
    const socket = lastSocket()
    await transport.stop()
    expect(socket.closes).toEqual([{ code: 1000, reason: 'stop' }])
    socket.emitPacket({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { id: 'm2', channel_id: CHAT, content: 'late', author: { id: 'u1' } } })
    expect(h.messages).toHaveLength(1)
    await expect(transport.send('hi')).rejects.toThrow('discord transport stopped')
    await expect(transport.stop()).resolves.toBeUndefined()
  })

  it('stops when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness(() => json({ url: GATEWAY }), { signal: controller.signal })
    await connect(h)
    await vi.waitFor(() => { expect(FakeSocket.opened).toHaveLength(1) })
    controller.abort(new Error('owner left'))
    expect(lastSocket().closes).toEqual([{ code: 1000, reason: 'stop' }])
    expect(h.messages).toEqual([])
  })

  it('does not fetch when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness(() => json({ url: GATEWAY }), { signal: controller.signal })
    const transport = await connect(h)
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(h.calls).toEqual([])
    expect(FakeSocket.opened).toEqual([])
    await expect(transport.send('hi')).rejects.toThrow('discord transport stopped')
  })
})

describe('sending', () => {
  it('sends long Markdown as chunks and returns the last id', async () => {
    let sent = 0
    const { h, transport } = await connectedWithChat(() => {
      sent += 1
      return json({ id: `m${sent}` })
    })
    await expect(transport.send('word '.repeat(900))).resolves.toEqual({ messageId: 'm3' })
    const posts = h.calls.filter(call => call.url.endsWith('/messages'))
    expect(posts).toHaveLength(3)
    expect(posts.map(call => call.url)).toEqual([
      `${API}/channels/${CHAT}/messages`,
      `${API}/channels/${CHAT}/messages`,
      `${API}/channels/${CHAT}/messages`,
    ])
    for (const call of posts) {
      expect(call.method).toBe('POST')
      expect(call.headers.authorization).toBe(`Bot ${TOKEN}`)
      expect(typeof call.body.content).toBe('string')
    }
  })

  it('returns no id when Discord reports none', async () => {
    const { h, transport } = await connectedWithChat(() => json({}))
    await expect(transport.send('hello')).resolves.toEqual({})
    expect(h.calls.filter(call => call.url.endsWith('/messages'))).toHaveLength(1)
  })

  it('refuses a permanent send refusal', async () => {
    const { h, transport } = await connectedWithChat(() => json({ message: 'Missing Access' }, 403))
    await expect(transport.send('hello')).rejects.toBeInstanceOf(PermanentSendError)
    expect(h.calls.filter(call => call.url.endsWith('/messages'))).toHaveLength(1)
  })

  it('retries a chunk on a transient refusal', async () => {
    const answers: Scripted[] = [json({ message: 'boom' }, 500), json({ id: 'm9' })]
    const { h, transport } = await connectedWithChat(() => answers.shift())
    vi.useFakeTimers()
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(250)
    await expect(sending).resolves.toEqual({ messageId: 'm9' })
    expect(h.calls.filter(call => call.url.endsWith('/messages'))).toHaveLength(2)
  })

  it('refuses to send before any chat wrote', async () => {
    const h = createHarness(restRoute([]))
    const transport = await connect(h)
    await expect(transport.send('hello')).rejects.toThrow('Discord has no chat to answer yet')
  })
})

describe('typing', () => {
  it('reports a typing indicator to the last chat', async () => {
    const { h, transport } = await connectedWithChat(() => empty(200))
    await expect(transport.typing!()).resolves.toBeUndefined()
    expect(h.calls.at(-1)).toMatchObject({ url: `${API}/channels/${CHAT}/typing`, method: 'POST', body: {} })
  })

  it('ignores a refused typing indicator', async () => {
    const { transport } = await connectedWithChat(() => json({ message: 'Missing Access' }, 403))
    await expect(transport.typing!()).resolves.toBeUndefined()
  })

  it('ignores typing before any chat wrote', async () => {
    const h = createHarness(restRoute([]))
    const transport = await connect(h)
    await expect(transport.typing!()).resolves.toBeUndefined()
  })
})
