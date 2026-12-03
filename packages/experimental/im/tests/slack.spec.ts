import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { PermanentSendError, RETRY_DELAYS_MS } from '../src/retry.ts'
import { slackAdapter } from '../src/slack.ts'
import { FakeSocket } from './slack-socket.ts'

/** Bot token every spec submits. */
const BOT_TOKEN = 'xoxb-test'
/** App-level token every spec submits. */
const APP_TOKEN = 'xapp-test'
/** Web API origin the adapter must call. */
const API = 'https://slack.com/api'
/** First retry-policy wait, in milliseconds. */
const FIRST_DELAY = RETRY_DELAYS_MS[0] ?? 250
/** Connection fields every spec submits. */
const FIELDS: Readonly<Record<string, string>> = { appToken: APP_TOKEN, botToken: BOT_TOKEN }

/** One scripted fetch answer: an immediate response, a rejection, or a response settled elsewhere. */
type ScriptEntry = Response | Error | Promise<Response>

/** Web API methods the script keys. */
type ScriptMethod = 'auth.test' | 'apps.connections.open' | 'chat.postMessage'

/** One recorded outbound request. */
interface RecordedRequest {
  readonly url: string
  readonly method: string
  readonly authorization: string
  readonly body: Record<string, unknown>
}

/** One status the adapter reported. */
interface RecordedStatus {
  readonly state: 'ready' | 'reconnecting'
  readonly error?: string
}

/** One test adapter environment plus the observations the specs assert on. */
interface Harness {
  readonly env: ImAdapterEnv
  readonly handlers: ImAdapterHandlers
  readonly requests: RecordedRequest[]
  readonly messages: ImInboundMessage[]
  readonly statuses: RecordedStatus[]
  readonly warnings: string[]
  readonly sockets: readonly FakeSocket[]
  /** Let every pending promise chain settle without advancing the clock. */
  settle(): Promise<void>
}

/** One response whose settlement the spec controls. */
interface Deferred {
  readonly promise: Promise<Response>
  resolve(response: Response): void
  reject(error: Error): void
}

/**
 * Build one JSON HTTP response.
 * @param payload - JSON body.
 * @param status - HTTP status.
 * @param headers - extra response headers.
 * @returns the response.
 */
function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/**
 * Build one Slack `ok: false` answer.
 * @param error - Slack's refusal code.
 * @returns the response.
 */
function refused(error: string): Response {
  return jsonResponse({ ok: false, error })
}

/**
 * Build one rate-limit answer.
 * @param retryAfter - `retry-after` header value, when Slack sends one.
 * @returns the response.
 */
function rateLimited(retryAfter?: string): Response {
  const headers = retryAfter === undefined ? {} : { 'retry-after': retryAfter }
  return jsonResponse({ ok: false, error: 'ratelimited' }, 429, headers)
}

/**
 * Build one deferred response.
 * @returns the promise and its settlement functions.
 */
function deferred(): Deferred {
  let settle: (response: Response) => void = () => undefined
  let fail: (error: Error) => void = () => undefined
  const promise = new Promise<Response>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  return { promise, resolve: (response) => { settle(response) }, reject: (error) => { fail(error) } }
}

/**
 * Build one adapter environment whose fetch answers from scripted method queues.
 * @param options - scripted answers and environment overrides.
 * @returns the environment, handlers, and observations.
 */
function createHarness(options: {
  readonly auth?: readonly ScriptEntry[]
  readonly open?: readonly ScriptEntry[]
  readonly postMessage?: readonly ScriptEntry[]
  readonly signal?: AbortSignal
  readonly throwOnDelivery?: unknown
} = {}): Harness {
  const queues = new Map<ScriptMethod, ScriptEntry[]>([
    ['auth.test', [...(options.auth ?? [])]],
    ['apps.connections.open', [...(options.open ?? [])]],
    ['chat.postMessage', [...(options.postMessage ?? [])]],
  ])
  const requests: RecordedRequest[] = []
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    const method = url.slice(url.lastIndexOf('/') + 1)
    const raw = init?.body
    requests.push({
      url,
      method,
      authorization: new Headers(init?.headers).get('authorization') ?? '',
      body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {},
    })
    const next = queues.get(method as ScriptMethod)?.shift()
    if (next === undefined) return Promise.reject(new Error(`unexpected ${method} call`))
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
  })
  const env: ImAdapterEnv = {
    fetch: fetchImpl,
    logger: { warn: (message) => { warnings.push(message) } },
    state: {
      get: () => undefined,
      set: () => Promise.resolve(),
    },
    signal: options.signal ?? new AbortController().signal,
  }
  const handlers: ImAdapterHandlers = {
    async onMessage(message) {
      messages.push(message)
      if (options.throwOnDelivery !== undefined) throw options.throwOnDelivery
    },
    onStatus(state, error) {
      if (error === undefined) statuses.push({ state })
      else statuses.push({ state, error })
    },
  }
  return {
    env,
    handlers,
    requests,
    messages,
    statuses,
    warnings,
    sockets: FakeSocket.instances,
    async settle() { await vi.advanceTimersByTimeAsync(0) },
  }
}

/** Transports the specs created, stopped after each test. */
const transports: ImTransport[] = []

/**
 * Start the adapter and remember its transport for teardown.
 * @param h - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport.
 */
async function connect(h: Harness, fields: Readonly<Record<string, string>> = FIELDS): Promise<ImTransport> {
  const transport = await slackAdapter.connect(fields, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/**
 * Start one connection that already received a direct message, so sending has a chat.
 * @param options - scripted `chat.postMessage` answers.
 * @returns the environment, the live transport, and its socket.
 */
async function connectedWithChat(
  options: { readonly postMessage?: readonly ScriptEntry[] } = {},
): Promise<{ readonly h: Harness; readonly transport: ImTransport; readonly socket: FakeSocket }> {
  const h = createHarness({
    auth: [jsonResponse({ ok: true, user_id: 'U9' })],
    open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    ...(options.postMessage === undefined ? {} : { postMessage: options.postMessage }),
  })
  const transport = await connect(h)
  await h.settle()
  const socket = FakeSocket.instances[0]
  if (socket === undefined) throw new Error('the adapter never opened a socket')
  socket.open()
  socket.receive({
    type: 'events_api',
    payload: {
      type: 'event_callback',
      event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hello', ts: '1.1' },
    },
  })
  await h.settle()
  return { h, transport, socket }
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.reset()
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('check', () => {
  it('reports the account the bot token belongs to', async () => {
    const h = createHarness({ auth: [jsonResponse({ ok: true, user_id: 'U1', user: 'mybot' })] })
    await expect(slackAdapter.check(FIELDS, h.env)).resolves.toEqual({ account: '@mybot' })
    expect(h.requests).toEqual([{ url: `${API}/auth.test`, method: 'auth.test', authorization: `Bearer ${BOT_TOKEN}`, body: {} }])
  })

  it('falls back to the bot user id when Slack names no user', async () => {
    const h = createHarness({ auth: [jsonResponse({ ok: true, user_id: 'U1' })] })
    await expect(slackAdapter.check(FIELDS, h.env)).resolves.toEqual({ account: 'U1' })
  })

  it('asks for both tokens first', async () => {
    const h = createHarness()
    await expect(slackAdapter.check({}, h.env)).rejects.toThrow('Paste the app token first')
    await expect(slackAdapter.check({ appToken: APP_TOKEN }, h.env)).rejects.toThrow('Paste the bot token first')
    expect(h.requests).toEqual([])
  })

  it('surfaces a refused token', async () => {
    const h = createHarness({ auth: [refused('invalid_auth')] })
    await expect(slackAdapter.check(FIELDS, h.env)).rejects.toThrow('Slack answered invalid auth')
  })

  it('rejects an auth.test answer without a user id', async () => {
    const h = createHarness({ auth: [jsonResponse({ ok: true })] })
    await expect(slackAdapter.check(FIELDS, h.env))
      .rejects.toThrow('Slack did not say which bot these credentials belong to')
  })

  it('surfaces a failure answer that carries no JSON body', async () => {
    const h = createHarness({ auth: [new Response('gateway down', { status: 502 })] })
    await expect(slackAdapter.check(FIELDS, h.env)).rejects.toThrow('Slack answered HTTP 502')
  })
})

describe('connect', () => {
  it('opens the connection URL Slack returns and reports readiness', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    const transport = await connect(h)
    await h.settle()
    expect(h.requests.map(request => request.method)).toEqual(['auth.test', 'apps.connections.open'])
    expect(h.requests[1]).toMatchObject({ url: `${API}/apps.connections.open`, authorization: `Bearer ${APP_TOKEN}` })
    const socket = FakeSocket.instances[0]
    expect(socket?.url).toBe('wss://slack.test/link')
    socket?.open()
    socket?.receive({ type: 'hello' })
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'ready' }])
    expect(Object.keys(transport)).toEqual(['send', 'stop'])
  })

  it('reconnects when Slack refuses the connection URL', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true })],
      open: [refused('internal_error'), jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'Slack answered internal error' }])
    expect(FakeSocket.instances).toEqual([])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'Slack answered internal error' }])
  })

  it('stops retrying when Slack permanently refuses the connection URL', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [refused('invalid_auth')],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'Slack answered invalid auth' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.method === 'apps.connections.open')).toHaveLength(1)
    expect(FakeSocket.instances).toEqual([])
  })

  it('stops when Slack names no connection URL', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true })],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'Slack did not say where to connect' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.method === 'apps.connections.open')).toHaveLength(1)
    expect(FakeSocket.instances).toEqual([])
  })

  it('sends an empty bearer token when a field is missing', async () => {
    const h = createHarness({ auth: [refused('invalid_auth')], open: [refused('invalid_auth')] })
    await connect(h, {})
    await h.settle()
    expect(h.requests.map(request => request.authorization)).toEqual(['Bearer', 'Bearer'])
    expect(h.warnings[0]).toContain('slack could not read the bot identity')
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'Slack answered invalid auth' }])
  })

  it('reports a socket that cannot be created and retries', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [
        jsonResponse({ ok: true, url: 'wss://slack.test/one' }),
        jsonResponse({ ok: true, url: 'wss://slack.test/two' }),
      ],
    })
    FakeSocket.failNext = true
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'fake socket refused the URL' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(FakeSocket.instances[0]?.url).toBe('wss://slack.test/two')
  })

  it('keeps the socket open when Slack will not name the bot', async () => {
    const h = createHarness({
      auth: [refused('internal_error')],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    expect(h.warnings[0]).toContain('slack could not read the bot identity')
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('rejects when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness({ signal: controller.signal })
    await expect(slackAdapter.connect(FIELDS, h.env, h.handlers)).rejects.toThrow('slack transport stopped')
    expect(h.requests).toEqual([])
  })

  it('opens no socket when the connection ends while Slack answers', async () => {
    const pending = deferred()
    const h = createHarness({ auth: [jsonResponse({ ok: true, user_id: 'U9' })], open: [pending.promise] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.resolve(jsonResponse({ ok: true, url: 'wss://slack.test/link' }))
    await h.settle()
    expect(FakeSocket.instances).toEqual([])
    expect(h.statuses).toEqual([])
  })

  it('retries nothing when the connection ends while the call fails', async () => {
    const pending = deferred()
    const h = createHarness({ auth: [jsonResponse({ ok: true, user_id: 'U9' })], open: [pending.promise] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.reject(new Error('the call was cancelled'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.statuses).toEqual([])
    expect(FakeSocket.instances).toEqual([])
  })

  it('stops quietly when the connection ends during the identity call', async () => {
    const pending = deferred()
    const h = createHarness({ auth: [pending.promise] })
    const transport = await connect(h)
    await transport.stop()
    pending.reject(new Error('the call was cancelled'))
    await h.settle()
    expect(h.warnings).toEqual([])
    expect(h.requests.filter(request => request.method === 'apps.connections.open')).toEqual([])
  })
})

describe('inbound messages', () => {
  it('normalizes direct messages and group mentions', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive({ type: 'hello' })
    socket?.receive({
      type: 'events_api',
      envelope_id: 'e1',
      payload: {
        type: 'event_callback',
        event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hello', ts: '1.1' },
      },
    })
    socket?.receive({
      type: 'events_api',
      envelope_id: 'e2',
      payload: {
        type: 'event_callback',
        event: { type: 'app_mention', channel_type: 'channel', channel: 'C1', user: 'U2', text: '<@U9> ping\nplease', ts: '1.2' },
      },
    })
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'ready' }])
    expect(socket?.sent.map(frame => JSON.parse(frame) as { envelope_id: string }))
      .toEqual([{ envelope_id: 'e1' }, { envelope_id: 'e2' }])
    expect(h.messages).toEqual([
      { chatId: 'D1', chatKind: 'direct', senderId: 'U1', senderName: 'U1', messageId: '1.1', text: 'hello', mentioned: false },
      { chatId: 'C1', chatKind: 'group', senderId: 'U2', senderName: 'U2', messageId: '1.2', text: 'ping please', mentioned: true },
    ])
  })

  it('ignores bot messages, message subtypes, and frames that are not user messages', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    const event = (payload: Record<string, unknown>): Record<string, unknown> =>
      ({ type: 'events_api', payload: { type: 'event_callback', event: payload } })
    socket.receive(event({ type: 'message', bot_id: 'B1', channel_type: 'im', channel: 'D1', user: 'U1', text: 'bot', ts: '1' }))
    socket.receive(event({ type: 'message', subtype: 'message_changed', channel_type: 'im', channel: 'D1', user: 'U1', text: 'edit', ts: '2' }))
    socket.receive(event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'U1', text: 'chatter', ts: '3' }))
    socket.receive(event({ type: 'reaction_added', channel: 'C1', ts: '4' }))
    socket.receive(event({ type: 'message', subtype: 'file_share', channel_type: 'im', channel: 'D1', user: 'U1', text: 'file', ts: '5' }))
    socket.receive({ type: 'events_api', payload: { type: 'interactive' } })
    socket.receive({ type: 'events_api' })
    socket.receive({ type: 'events_api', payload: { type: 'event_callback' } })
    socket.receive({ type: 'unknown_frame' })
    socket.emit('message', 'not JSON at all')
    await h.settle()
    expect(h.messages.map(message => message.text)).toEqual(['file'])
  })

  it('normalizes an event that names nothing but its type', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive({
      type: 'events_api',
      envelope_id: 'e1',
      payload: { type: 'event_callback', event: { type: 'app_mention' } },
    })
    await h.settle()
    expect(h.messages).toEqual([{
      chatId: '', chatKind: 'group', senderId: '', senderName: '', messageId: '', text: '', mentioned: true,
    }])
  })

  it('acknowledges an envelope only while the socket is open', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    const frame = {
      type: 'events_api',
      envelope_id: 'e1',
      payload: {
        type: 'event_callback',
        event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'early', ts: '1' },
      },
    }
    socket.receive(frame)
    await h.settle()
    expect(socket.sent).toEqual([])
    expect(h.messages).toHaveLength(1)
    socket.open()
    socket.receive(frame)
    await h.settle()
    expect(socket.sent.map(value => JSON.parse(value) as { envelope_id: string })).toEqual([{ envelope_id: 'e1' }])
  })

  it('keeps handling frames when delivery fails', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
      throwOnDelivery: 'the bridge refused the message',
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    const event = (ts: string): Record<string, unknown> => ({
      type: 'events_api',
      payload: {
        type: 'event_callback',
        event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: ts, ts },
      },
    })
    socket?.receive(event('1.1'))
    socket?.receive(event('1.2'))
    await h.settle()
    expect(h.messages.map(message => message.text)).toEqual(['1.1', '1.2'])
    expect(h.warnings).toHaveLength(2)
    expect(h.warnings[0]).toContain('slack message 1.1 was not delivered')
  })
})

describe('reconnection', () => {
  /** Start one connection whose socket is open, and return it. */
  async function connected(): Promise<{ readonly h: Harness; readonly socket: FakeSocket }> {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [
        jsonResponse({ ok: true, url: 'wss://slack.test/one' }),
        jsonResponse({ ok: true, url: 'wss://slack.test/two' }),
      ],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive({ type: 'hello' })
    return { h, socket }
  }

  it('reconnects after Slack disconnects the socket', async () => {
    const { h, socket } = await connected()
    socket.receive({ type: 'disconnect', envelope_id: 'd1' })
    await h.settle()
    expect(socket.closed).toEqual([4000])
    expect(h.statuses).toEqual([{ state: 'ready' }, { state: 'reconnecting', error: 'Slack closed the socket' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(FakeSocket.instances[1]?.url).toBe('wss://slack.test/two')
  })

  it('reconnects after the socket closes on its own', async () => {
    const { h, socket } = await connected()
    socket.close(1006)
    await h.settle()
    expect(h.statuses.at(-1)?.state).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('ignores frames and closes from a replaced socket', async () => {
    const { h, socket } = await connected()
    socket.receive({ type: 'disconnect', envelope_id: 'd1' })
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    const statuses = h.statuses.length
    socket.receive({
      type: 'events_api',
      payload: {
        type: 'event_callback',
        event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'late', ts: '9' },
      },
    })
    socket.emit('close')
    await h.settle()
    expect(h.messages).toEqual([])
    expect(h.statuses).toHaveLength(statuses)
  })

  it('stops when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
      signal: controller.signal,
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive({ type: 'hello' })
    controller.abort(new Error('owner left'))
    expect(socket?.closed).toEqual([1000])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeSocket.instances).toHaveLength(1)
  })
})

describe('sending', () => {
  it('sends Markdown as Slack mrkdwn', async () => {
    const { h, transport } = await connectedWithChat({ postMessage: [jsonResponse({ ok: true, ts: '9.1' })] })
    const text = '[docs](https://example.com) *note* **bold**\n```ts\nconst a = **x**\n```'
    await expect(transport.send(text)).resolves.toEqual({ messageId: '9.1' })
    const sent = h.requests.filter(request => request.method === 'chat.postMessage')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.body).toEqual({
      channel: 'D1',
      text: '<https://example.com|docs> _note_ *bold*\n```ts\nconst a = **x**\n```',
    })
  })

  it('sends a long answer as several parts', async () => {
    const { h, transport } = await connectedWithChat({
      postMessage: [jsonResponse({ ok: true, ts: '9.1' }), jsonResponse({ ok: true, ts: '9.2' })],
    })
    await expect(transport.send('**bold** item\n'.repeat(300))).resolves.toEqual({ messageId: '9.2' })
    const sent = h.requests.filter(request => request.method === 'chat.postMessage')
    expect(sent).toHaveLength(2)
    expect(sent[0]?.body.channel).toBe('D1')
    expect(sent[0]?.body.text).toContain('*bold* item')
  })

  it('sends nothing for empty text', async () => {
    const { h, transport } = await connectedWithChat()
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(h.requests.some(request => request.method === 'chat.postMessage')).toBe(false)
  })

  it('refuses to send before a chat wrote', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    const transport = await connect(h)
    await h.settle()
    await expect(transport.send('hello')).rejects.toThrow('Slack has no chat to answer yet')
  })

  it('answers without a message identity when Slack sends none', async () => {
    const { transport } = await connectedWithChat({ postMessage: [jsonResponse({ ok: true })] })
    await expect(transport.send('hello')).resolves.toEqual({})
  })

  it('waits out a rate limit and retries', async () => {
    const { h, transport } = await connectedWithChat({
      postMessage: [rateLimited(), rateLimited('2'), jsonResponse({ ok: true, ts: '9.9' })],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(sending).resolves.toEqual({ messageId: '9.9' })
    expect(h.requests.filter(request => request.method === 'chat.postMessage')).toHaveLength(3)
  })

  it('retries a transient refusal', async () => {
    const { h, transport } = await connectedWithChat({
      postMessage: [refused('internal_error'), jsonResponse({ ok: true, ts: '9.2' })],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: '9.2' })
    expect(h.requests.filter(request => request.method === 'chat.postMessage')).toHaveLength(2)
  })

  it('does not retry a permanent refusal', async () => {
    const { h, transport } = await connectedWithChat({ postMessage: [refused('channel_not_found')] })
    await expect(transport.send('hello')).rejects.toBeInstanceOf(PermanentSendError)
    expect(h.requests.filter(request => request.method === 'chat.postMessage')).toHaveLength(1)
  })

  it('stops idempotently and refuses later sends', async () => {
    const { transport, socket } = await connectedWithChat()
    await transport.stop()
    await transport.stop()
    expect(socket.closed).toEqual([1000])
    await expect(transport.send('hello')).rejects.toThrow('slack transport stopped')
  })

  it('clears a scheduled reconnect on stop', async () => {
    const h = createHarness({
      auth: [jsonResponse({ ok: true, user_id: 'U9' })],
      open: [refused('internal_error'), jsonResponse({ ok: true, url: 'wss://slack.test/link' })],
    })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.method === 'apps.connections.open')).toHaveLength(1)
    expect(FakeSocket.instances).toEqual([])
  })
})
