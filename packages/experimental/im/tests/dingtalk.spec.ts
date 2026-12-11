import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { PermanentSendError, RETRY_DELAYS_MS } from '../src/retry.ts'
import { dingtalkAdapter } from '../src/dingtalk.ts'
import { FakeSocket } from './slack-socket.ts'

/** App key every spec submits. */
const CLIENT_ID = 'ding-client'
/** App secret every spec submits. */
const CLIENT_SECRET = 'ding-secret'
/** Legacy OpenAPI origin. */
const OAPI = 'https://oapi.dingtalk.com'
/** Versioned OpenAPI origin. */
const GATEWAY = 'https://api.dingtalk.com'
/** Passive reply webhook the callbacks carry. */
const WEBHOOK = 'https://hook.test/messages/1'
/** How long the adapter tolerates a silent socket, in milliseconds. */
const IDLE_TIMEOUT_MS = 10 * 60_000
/** First retry-policy wait, in milliseconds. */
const FIRST_DELAY = RETRY_DELAYS_MS[0] ?? 250
/** Connection fields every spec submits. */
const FIELDS: Readonly<Record<string, string>> = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }
/** One direct-chat robot callback. */
const DIRECT_MESSAGE: Record<string, unknown> = {
  conversationType: '1',
  senderStaffId: 'S1',
  senderNick: 'Ada',
  msgId: 'm1',
  text: { content: 'hello' },
}
/** One group robot callback that addressed the bot. */
const GROUP_MESSAGE: Record<string, unknown> = {
  conversationType: '2',
  conversationId: 'C1',
  senderId: 'S2',
  senderNick: 'Bob',
  msgId: 'm2',
  isInAtList: true,
  text: { content: 'hi team' },
}

/** One scripted fetch answer: an immediate response, a rejection, or a response settled elsewhere. */
type ScriptEntry = Response | Error | Promise<Response>

/** Endpoints the script keys. */
type ScriptRoute = 'gettoken' | 'connections.open' | 'webhook' | 'batchSend' | 'groupMessages'

/** One recorded outbound request. */
interface RecordedRequest {
  readonly url: string
  readonly route: ScriptRoute
  readonly accessToken: string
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
 * @returns the response.
 */
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Build one accepted app token answer.
 * @param expiresIn - token lifetime in seconds, when the spec scripts one.
 * @returns the response.
 */
function tokenAnswer(expiresIn?: number): Response {
  return jsonResponse({
    errcode: 0,
    access_token: 'app-token',
    ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
  })
}

/**
 * Build one gateway handshake answer.
 * @param ticket - ticket the endpoint URL carries.
 * @returns the response.
 */
function endpointAnswer(ticket = 'ticket-1'): Response {
  return jsonResponse({ endpoint: 'wss://stream.test/connect', ticket })
}

/**
 * Resolve the script queue one request URL belongs to.
 * @param url - request URL.
 * @returns the route name.
 */
function routeOf(url: string): ScriptRoute {
  if (url.startsWith(`${OAPI}/gettoken`)) return 'gettoken'
  if (url.endsWith('/v1.0/gateway/connections/open')) return 'connections.open'
  if (url.endsWith('/v1.0/robot/oToMessages/batchSend')) return 'batchSend'
  if (url.endsWith('/v1.0/robot/groupMessages/send')) return 'groupMessages'
  return 'webhook'
}

/**
 * Build one CALLBACK frame.
 * @param payload - callback body.
 * @param messageId - frame identity the acknowledgement echoes.
 * @returns the frame.
 */
function callbackFrame(payload: Record<string, unknown>, messageId = 'm-1'): Record<string, unknown> {
  return { type: 'CALLBACK', headers: { messageId, topic: '/v1.0/im/bot/messages/get' }, data: JSON.stringify(payload) }
}

/**
 * Build one SYSTEM frame.
 * @param topic - frame topic.
 * @param messageId - frame identity the acknowledgement echoes.
 * @returns the frame.
 */
function systemFrame(topic: string, messageId = 'p-1'): Record<string, unknown> {
  return { type: 'SYSTEM', headers: { messageId, topic, eventType: topic }, data: '{"op":"ping"}' }
}

/**
 * Read the markdown body one webhook request carried.
 * @param request - recorded request.
 * @returns the markdown title and text.
 */
function markdownOf(request: RecordedRequest): { readonly title: string; readonly text: string } {
  return request.body.markdown as { readonly title: string; readonly text: string }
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
 * Build one adapter environment whose fetch answers from scripted route queues.
 * @param options - scripted answers and environment overrides.
 * @returns the environment, handlers, and observations.
 */
function createHarness(options: {
  readonly gettoken?: readonly ScriptEntry[]
  readonly open?: readonly ScriptEntry[]
  readonly webhook?: readonly ScriptEntry[]
  readonly batchSend?: readonly ScriptEntry[]
  readonly groupMessages?: readonly ScriptEntry[]
  readonly signal?: AbortSignal
  readonly throwOnDelivery?: unknown
} = {}): Harness {
  const queues = new Map<ScriptRoute, ScriptEntry[]>([
    ['gettoken', [...(options.gettoken ?? [])]],
    ['connections.open', [...(options.open ?? [])]],
    ['webhook', [...(options.webhook ?? [])]],
    ['batchSend', [...(options.batchSend ?? [])]],
    ['groupMessages', [...(options.groupMessages ?? [])]],
  ])
  const requests: RecordedRequest[] = []
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    const route = routeOf(url)
    const raw = init?.body
    requests.push({
      url,
      route,
      accessToken: new Headers(init?.headers).get('x-acs-dingtalk-access-token') ?? '',
      body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {},
    })
    const next = queues.get(route)?.shift()
    if (next === undefined) return Promise.reject(new Error(`unexpected ${route} call`))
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
  const transport = await dingtalkAdapter.connect(fields, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/**
 * Start one connection that already received a direct message, so sending has a chat.
 * @param options - scripted answers and the inbound callback.
 * @returns the environment, the live transport, and its socket.
 */
async function connectedWithChat(options: {
  readonly webhook?: readonly ScriptEntry[]
  readonly batchSend?: readonly ScriptEntry[]
  readonly groupMessages?: readonly ScriptEntry[]
  readonly inbound?: Record<string, unknown>
} = {}): Promise<{ readonly h: Harness; readonly transport: ImTransport; readonly socket: FakeSocket }> {
  const h = createHarness({
    gettoken: [tokenAnswer()],
    open: [endpointAnswer()],
    ...(options.webhook === undefined ? {} : { webhook: options.webhook }),
    ...(options.batchSend === undefined ? {} : { batchSend: options.batchSend }),
    ...(options.groupMessages === undefined ? {} : { groupMessages: options.groupMessages }),
  })
  const transport = await connect(h)
  await h.settle()
  const socket = FakeSocket.instances[0]
  if (socket === undefined) throw new Error('the adapter never opened a socket')
  socket.open()
  socket.receive(callbackFrame(options.inbound ?? DIRECT_MESSAGE))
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
  it('reports the app key the credentials belong to', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()] })
    await expect(dingtalkAdapter.check(FIELDS, h.env)).resolves.toEqual({ account: CLIENT_ID })
    expect(h.requests).toEqual([{
      url: `${OAPI}/gettoken?appkey=${CLIENT_ID}&appsecret=${CLIENT_SECRET}`,
      route: 'gettoken',
      accessToken: '',
      body: {},
    }])
  })

  it('asks for both fields first', async () => {
    const h = createHarness()
    await expect(dingtalkAdapter.check({}, h.env)).rejects.toThrow('Paste the client id first')
    await expect(dingtalkAdapter.check({ clientId: CLIENT_ID }, h.env)).rejects.toThrow('Paste the client secret first')
    expect(h.requests).toEqual([])
  })

  it('surfaces refused credentials', async () => {
    const h = createHarness({ gettoken: [jsonResponse({ errcode: 40089, errmsg: 'invalid appkey' })] })
    await expect(dingtalkAdapter.check(FIELDS, h.env)).rejects.toThrow('invalid appkey')
  })

  it('names a refusal that carries no message', async () => {
    const h = createHarness({ gettoken: [jsonResponse({ errcode: 40089 })] })
    await expect(dingtalkAdapter.check(FIELDS, h.env)).rejects.toThrow('DingTalk refused these credentials')
  })

  it('surfaces a token service failure', async () => {
    const h = createHarness({
      gettoken: [
        jsonResponse({ errcode: 1, errmsg: 'busy' }, 503),
        jsonResponse({ errcode: 1, errmsg: 'slow down' }, 429),
        new Response('gateway down', { status: 500 }),
      ],
    })
    await expect(dingtalkAdapter.check(FIELDS, h.env)).rejects.toThrow('busy')
    await expect(dingtalkAdapter.check(FIELDS, h.env)).rejects.toThrow('slow down')
    await expect(dingtalkAdapter.check(FIELDS, h.env)).rejects.toThrow('DingTalk refused these credentials')
  })
})

describe('connect', () => {
  it('opens the ticketed socket the gateway hands out', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    expect(h.requests.map(request => request.route)).toEqual(['gettoken', 'connections.open'])
    expect(h.requests[1]?.body).toEqual({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      ua: 'dsh-im',
      subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
    })
    const socket = FakeSocket.instances[0]
    expect(socket?.url).toBe('wss://stream.test/connect?ticket=ticket-1')
    socket?.open()
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'ready' }])
  })

  it('reconnects when the gateway refuses the handshake', async () => {
    const h = createHarness({
      gettoken: [tokenAnswer()],
      open: [new Response('gateway down', { status: 502 }), endpointAnswer()],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'DingTalk answered 502' }])
    expect(FakeSocket.instances).toEqual([])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('stops retrying when the gateway answers without an endpoint', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [jsonResponse({})] })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'DingTalk did not say where to connect' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.route === 'connections.open')).toHaveLength(1)
    expect(FakeSocket.instances).toEqual([])
  })

  it('stops retrying when the gateway answers without a ticket', async () => {
    const h = createHarness({
      gettoken: [tokenAnswer()],
      open: [jsonResponse({ endpoint: 'wss://stream.test/connect' })],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'DingTalk did not say where to connect' }])
    expect(FakeSocket.instances).toEqual([])
  })

  it('stops retrying when the gateway refuses with a client error', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [jsonResponse({ message: 'bad app' }, 400)] })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'bad app' }])
    expect(FakeSocket.instances).toEqual([])
  })

  it('reports a socket that cannot be created and retries', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    FakeSocket.failNext = true
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'fake socket refused the URL' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('stops when the token credentials are permanently refused', async () => {
    const h = createHarness({ gettoken: [jsonResponse({ errcode: 40089, errmsg: 'invalid appkey' })] })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'invalid appkey' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.route === 'gettoken')).toHaveLength(1)
    expect(h.requests.filter(request => request.route === 'connections.open')).toEqual([])
  })

  it('retries a transient token failure before connecting', async () => {
    const h = createHarness({
      gettoken: [jsonResponse({ errcode: 1, errmsg: 'busy' }, 503), tokenAnswer()],
      open: [endpointAnswer()],
    })
    await connect(h)
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'busy' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('rejects when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness({ signal: controller.signal })
    await expect(dingtalkAdapter.connect(FIELDS, h.env, h.handlers)).rejects.toThrow('dingtalk transport stopped')
    expect(h.requests).toEqual([])
  })

  it('connects with empty credentials when the fields are missing', async () => {
    const h = createHarness({
      gettoken: [jsonResponse({ errcode: 1, errmsg: 'invalid appkey' })],
    })
    await connect(h, {})
    await h.settle()
    expect(h.requests[0]?.url).toBe(`${OAPI}/gettoken?appkey=&appsecret=`)
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'invalid appkey' }])
  })

  it('opens no socket when the connection ends while the token arrives', async () => {
    const pending = deferred()
    const h = createHarness({ gettoken: [pending.promise], open: [endpointAnswer()] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.resolve(tokenAnswer())
    await h.settle()
    expect(h.requests.filter(request => request.route === 'connections.open')).toEqual([])
    expect(FakeSocket.instances).toEqual([])
  })

  it('retries nothing when the connection ends while the token call fails', async () => {
    const pending = deferred()
    const h = createHarness({ gettoken: [pending.promise] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.reject(new Error('the call was cancelled'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.statuses).toEqual([])
    expect(h.requests.filter(request => request.route === 'gettoken')).toHaveLength(1)
  })

  it('opens no socket when the connection ends while the gateway answers', async () => {
    const pending = deferred()
    const h = createHarness({ gettoken: [tokenAnswer()], open: [pending.promise] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.resolve(endpointAnswer())
    await h.settle()
    expect(FakeSocket.instances).toEqual([])
    expect(h.statuses).toEqual([])
  })

  it('retries nothing when the connection ends while the gateway call fails', async () => {
    const pending = deferred()
    const h = createHarness({ gettoken: [tokenAnswer()], open: [pending.promise] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    pending.reject(new Error('the call was cancelled'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.statuses).toEqual([])
    expect(FakeSocket.instances).toEqual([])
  })
})

describe('inbound messages', () => {
  it('normalizes direct and group callbacks and acknowledges them', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive(callbackFrame(DIRECT_MESSAGE, 'm-1'))
    socket.receive(callbackFrame(GROUP_MESSAGE, 'm-2'))
    socket.receive(callbackFrame({ ...GROUP_MESSAGE, isInAtList: false, msgId: 'm3', text: { content: 'fyi' } }, 'm-3'))
    await h.settle()
    expect(h.messages).toEqual([
      { chatId: 'S1', chatKind: 'direct', senderId: 'S1', senderName: 'Ada', messageId: 'm1', text: 'hello', mentioned: false },
      { chatId: 'C1', chatKind: 'group', senderId: 'S2', senderName: 'Bob', messageId: 'm2', text: 'hi team', mentioned: true },
      { chatId: 'C1', chatKind: 'group', senderId: 'S2', senderName: 'Bob', messageId: 'm3', text: 'fyi', mentioned: false },
    ])
    const acks = socket.sent.map(frame => JSON.parse(frame) as {
      readonly code?: number
      readonly headers?: { readonly messageId?: string; readonly clientId?: string }
      readonly data?: string
    })
    expect(acks.map(ack => ack.code)).toEqual([200, 200, 200])
    expect(acks.map(ack => ack.headers?.messageId)).toEqual(['m-1', 'm-2', 'm-3'])
    expect(acks[0]?.headers?.clientId).toBe(CLIENT_ID)
    expect(acks[0]?.data).toBe('{"ok":true}')
  })

  it('ignores callbacks that carry no text', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive(callbackFrame({ conversationType: '1', senderStaffId: 'S1', msgId: 'm1' }))
    socket.receive(callbackFrame({ conversationType: '2', conversationId: 'C1', text: {} }))
    socket.receive({ type: 'EVENT', headers: { messageId: 'e-1' } })
    socket.receive({ type: 'OTHER', headers: { messageId: 'o-1' } })
    await h.settle()
    expect(h.messages).toEqual([])
    expect(socket.sent).toHaveLength(3)
  })

  it('normalizes a callback that names only text', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive(callbackFrame({ text: { content: '  bare  ' } }))
    await h.settle()
    expect(h.messages).toEqual([{
      chatId: '', chatKind: 'group', senderId: '', senderName: '', messageId: '', text: 'bare', mentioned: false,
    }])
  })

  it('ignores a callback whose body is not JSON', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive({ type: 'CALLBACK', headers: { messageId: 'c-1' }, data: 'not JSON at all' })
    await h.settle()
    expect(h.messages).toEqual([])
    expect(socket?.sent).toEqual([])
  })

  it('acknowledges only while the socket is open', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.receive(callbackFrame(DIRECT_MESSAGE))
    await h.settle()
    expect(socket.sent).toEqual([])
    expect(h.messages).toHaveLength(1)
    socket.open()
    socket.receive(callbackFrame(DIRECT_MESSAGE))
    await h.settle()
    expect(socket.sent).toHaveLength(1)
  })

  it('keeps handling frames when delivery fails', async () => {
    const h = createHarness({
      gettoken: [tokenAnswer()],
      open: [endpointAnswer()],
      throwOnDelivery: 'the bridge refused the message',
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive(callbackFrame(DIRECT_MESSAGE, 'm-1'))
    socket?.receive(callbackFrame(DIRECT_MESSAGE, 'm-2'))
    await h.settle()
    expect(h.messages).toHaveLength(2)
    expect(h.warnings).toHaveLength(2)
    expect(h.warnings[0]).toContain('dingtalk message m1 was not delivered')
  })

  it('acknowledges system frames and reconnects on disconnect', async () => {
    const h = createHarness({
      gettoken: [tokenAnswer()],
      open: [endpointAnswer(), endpointAnswer('ticket-2')],
    })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive(systemFrame('ping', 'p-1'))
    socket.receive(systemFrame('disconnect', 'p-2'))
    await h.settle()
    expect(socket.closed).toEqual([1000])
    expect(h.statuses).toEqual([{ state: 'ready' }, { state: 'reconnecting', error: 'DingTalk requested a reconnect' }])
    expect(socket.sent).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(FakeSocket.instances[1]?.url).toBe('wss://stream.test/connect?ticket=ticket-2')
  })

  it('acknowledges a system frame that names no message id', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive({ type: 'SYSTEM', headers: { topic: 'ping' } })
    socket.receive({ type: 'SYSTEM' })
    socket.emit('message', 'not JSON at all')
    await h.settle()
    const acks = socket.sent.map(frame => JSON.parse(frame) as { readonly headers?: { readonly messageId?: string } })
    expect(acks.map(ack => ack.headers?.messageId)).toEqual(['', ''])
  })

  it('ignores frames and closes from a replaced socket', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    if (socket === undefined) throw new Error('the adapter never opened a socket')
    socket.open()
    socket.receive(systemFrame('disconnect', 'p-1'))
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    const statuses = h.statuses.length
    socket.emit('open')
    socket.receive(callbackFrame(DIRECT_MESSAGE))
    socket.emit('close')
    socket.emit('error')
    await h.settle()
    expect(h.messages).toEqual([])
    expect(h.statuses).toHaveLength(statuses)
  })

  it('reconnects when the socket reports an error', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.emit('error')
    await h.settle()
    expect(h.statuses).toEqual([{ state: 'ready' }, { state: 'reconnecting', error: 'DingTalk reported a socket error' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('reconnects after the socket closes on its own', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.close(1006)
    await h.settle()
    expect(h.statuses.at(-1)?.error).toBe('DingTalk closed the socket')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
  })
})

describe('liveness', () => {
  it('reconnects when the socket goes idle', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS)
    await h.settle()
    expect(socket?.closed).toEqual([1000])
    expect(h.statuses.at(-1)?.error).toBe('DingTalk received no frames for 10 minutes')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('keeps the socket while frames arrive', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer(), endpointAnswer()] })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    socket?.receive(systemFrame('ping'))
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    socket?.receive(systemFrame('ping'))
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    expect(FakeSocket.instances).toHaveLength(1)
    expect(socket?.closed).toEqual([])
  })

  it('stops when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()], signal: controller.signal })
    await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    controller.abort(new Error('owner left'))
    expect(socket?.closed).toEqual([1000])
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS)
    expect(FakeSocket.instances).toHaveLength(1)
  })
})

describe('sending', () => {
  it('replies through the passive webhook', async () => {
    const { h, transport } = await connectedWithChat({
      webhook: [jsonResponse({ errcode: 0, processQueryKey: 'w1' })],
      inbound: { ...DIRECT_MESSAGE, sessionWebhook: WEBHOOK },
    })
    const text = 'a'.repeat(40)
    await expect(transport.send(text)).resolves.toEqual({ messageId: 'w1' })
    const sent = h.requests.filter(request => request.route === 'webhook')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe(WEBHOOK)
    expect(sent[0]?.body).toEqual({ msgtype: 'markdown', markdown: { title: 'a'.repeat(30), text } })
    expect(h.requests.filter(request => request.route === 'batchSend')).toEqual([])
  })

  it('sends the direct OpenAPI path without a webhook', async () => {
    const { h, transport } = await connectedWithChat({ batchSend: [jsonResponse({ processQueryKey: 'b1' })] })
    await expect(transport.send('hello')).resolves.toEqual({ messageId: 'b1' })
    const sent = h.requests.filter(request => request.route === 'batchSend')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe(`${GATEWAY}/v1.0/robot/oToMessages/batchSend`)
    expect(sent[0]?.accessToken).toBe('app-token')
    expect(sent[0]?.body).toEqual({
      robotCode: CLIENT_ID,
      userIds: ['S1'],
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({ title: 'hello', text: 'hello' }),
    })
  })

  it('sends the group OpenAPI path without a webhook', async () => {
    const { h, transport } = await connectedWithChat({
      groupMessages: [jsonResponse({ processQueryKey: 'g1' })],
      inbound: GROUP_MESSAGE,
    })
    await expect(transport.send('hello team')).resolves.toEqual({ messageId: 'g1' })
    const sent = h.requests.filter(request => request.route === 'groupMessages')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.body).toEqual({
      robotCode: CLIENT_ID,
      openConversationId: 'C1',
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({ title: 'hello team', text: 'hello team' }),
    })
  })

  it('falls back to the OpenAPI path after the webhook expires', async () => {
    const { h, transport, socket } = await connectedWithChat({
      webhook: [jsonResponse({ errcode: 0, processQueryKey: 'w1' })],
      batchSend: [jsonResponse({ processQueryKey: 'b1' })],
      inbound: { ...DIRECT_MESSAGE, sessionWebhook: WEBHOOK },
    })
    await expect(transport.send('first')).resolves.toEqual({ messageId: 'w1' })
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    socket.receive(systemFrame('ping'))
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    socket.receive(systemFrame('ping'))
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1)
    await expect(transport.send('second')).resolves.toEqual({ messageId: 'b1' })
    expect(h.requests.filter(request => request.route === 'webhook')).toHaveLength(1)
    expect(h.requests.filter(request => request.route === 'batchSend')).toHaveLength(1)
  })

  it('chunks a long answer at the platform limit', async () => {
    const { h, transport } = await connectedWithChat({
      webhook: [
        jsonResponse({ errcode: 0, processQueryKey: 'w1' }),
        jsonResponse({ errcode: 0, processQueryKey: 'w2' }),
        jsonResponse({ errcode: 0, processQueryKey: 'w3' }),
      ],
      inbound: { ...DIRECT_MESSAGE, sessionWebhook: WEBHOOK },
    })
    await expect(transport.send('word '.repeat(3_000))).resolves.toEqual({ messageId: 'w3' })
    const sent = h.requests.filter(request => request.route === 'webhook')
    expect(sent).toHaveLength(3)
    expect(sent.map(markdownOf).every(markdown => markdown.text.length <= 5_000)).toBe(true)
  })

  it('sends nothing for empty text', async () => {
    const { h, transport } = await connectedWithChat()
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(h.requests.filter(request => request.route === 'webhook' || request.route === 'batchSend')).toEqual([])
  })

  it('refuses to send before a chat wrote', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [endpointAnswer()] })
    const transport = await connect(h)
    await h.settle()
    await expect(transport.send('hello')).rejects.toThrow('DingTalk has no chat to answer yet')
  })

  it('refreshes the app token near expiry', async () => {
    const h = createHarness({
      gettoken: [tokenAnswer(60), tokenAnswer(60)],
      open: [endpointAnswer()],
      batchSend: [jsonResponse({ processQueryKey: 'b1' }), jsonResponse({ processQueryKey: 'b2' })],
    })
    const transport = await connect(h)
    await h.settle()
    const socket = FakeSocket.instances[0]
    socket?.open()
    socket?.receive(callbackFrame(DIRECT_MESSAGE))
    await h.settle()
    await expect(transport.send('first')).resolves.toEqual({ messageId: 'b1' })
    await vi.advanceTimersByTimeAsync(31_000)
    await expect(transport.send('second')).resolves.toEqual({ messageId: 'b2' })
    expect(h.requests.filter(request => request.route === 'gettoken')).toHaveLength(2)
  })

  it('treats a webhook refusal as permanent', async () => {
    const { transport } = await connectedWithChat({
      webhook: [jsonResponse({ errcode: 310_000, errmsg: 'invalid webhook' })],
      inbound: { ...DIRECT_MESSAGE, sessionWebhook: WEBHOOK },
    })
    const sending = transport.send('hello')
    await expect(sending).rejects.toBeInstanceOf(PermanentSendError)
    await expect(sending).rejects.toThrow('invalid webhook')
  })

  it('names a webhook refusal that carries no message', async () => {
    const { transport } = await connectedWithChat({
      webhook: [jsonResponse({ errcode: 310_000 })],
      inbound: { ...DIRECT_MESSAGE, sessionWebhook: WEBHOOK },
    })
    await expect(transport.send('hello')).rejects.toThrow('DingTalk refused the reply')
  })

  it('retries a refused robot send', async () => {
    const { h, transport } = await connectedWithChat({
      batchSend: [jsonResponse({ message: 'busy' }, 503), jsonResponse({ processQueryKey: 'b2' })],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: 'b2' })
    expect(h.requests.filter(request => request.route === 'batchSend')).toHaveLength(2)
  })

  it('waits out a rate-limited robot send', async () => {
    const { h, transport } = await connectedWithChat({
      batchSend: [jsonResponse({ message: 'slow down' }, 429), jsonResponse({ processQueryKey: 'b2' })],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: 'b2' })
    expect(h.requests.filter(request => request.route === 'batchSend')).toHaveLength(2)
  })

  it('does not retry a permanent robot refusal', async () => {
    const { h, transport } = await connectedWithChat({
      batchSend: [jsonResponse({}, 400)],
    })
    await expect(transport.send('hello')).rejects.toThrow('DingTalk answered 400')
    expect(h.requests.filter(request => request.route === 'batchSend')).toHaveLength(1)
  })

  it('stops idempotently and refuses later sends', async () => {
    const { transport, socket } = await connectedWithChat()
    await transport.stop()
    await transport.stop()
    expect(socket.closed).toEqual([1000])
    await expect(transport.send('hello')).rejects.toThrow('dingtalk transport stopped')
  })

  it('clears a scheduled reconnect on stop', async () => {
    const h = createHarness({ gettoken: [tokenAnswer()], open: [jsonResponse({ message: 'busy' }, 503), endpointAnswer()] })
    const transport = await connect(h)
    await h.settle()
    await transport.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.requests.filter(request => request.route === 'connections.open')).toHaveLength(1)
    expect(FakeSocket.instances).toEqual([])
  })
})
