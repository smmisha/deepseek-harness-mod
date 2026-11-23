/** Feishu adapter: frame codec, credential check, long connection, and chunked sends. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PermanentSendError, RETRY_DELAYS_MS } from '../src/retry.ts'
import { decodeFrame, encodeFrame, feishuAdapter, type FeishuFrame } from '../src/feishu.ts'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { FakeFeishuSocket } from './feishu-socket.ts'

/** Origin the default connection calls. */
const FEISHU = 'https://open.feishu.cn'
/** Origin the `lark` domain calls. */
const LARK = 'https://open.larksuite.com'
/** Token path every connection fetches first. */
const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
/** Bot-info path the adapter learns its identity from. */
const BOT_PATH = '/open-apis/bot/v3/info'
/** Long-connection endpoint path. */
const ENDPOINT_PATH = '/callback/ws/endpoint'
/** Message send path. */
const SEND_PATH = '/open-apis/im/v1/messages'
/** Socket address the scripted endpoint names. */
const WS_URL = 'wss://ws.example/?service_id=7'
/** Bot open id the scripted bot-info answer reports. */
const BOT_OPEN_ID = 'ou_bot'
/** Connection field values the specs submit, with surrounding whitespace. */
const FIELDS: Readonly<Record<string, string>> = { domain: '', appId: ' cli_app ', appSecret: ' secret ' }
/** First policy wait, in milliseconds. */
const FIRST_DELAY = RETRY_DELAYS_MS[0] ?? 250

/** One scripted fetch answer: an immediate response, a rejection, or a promise settled elsewhere. */
type Scripted = Response | Error | Promise<Response>

/** One recorded outbound request. */
interface RecordedCall {
  readonly url: string
  readonly method: string
  readonly body: Record<string, unknown>
  readonly authorization: string | undefined
  readonly signal: AbortSignal | undefined
}

/** Maps one recorded call to its answer; undefined leaves the call pending. */
type Route = (call: RecordedCall) => Scripted | undefined

/** Scripted answers per Feishu path; an empty queue answers with the happy case. */
interface Script {
  readonly token?: readonly Scripted[]
  readonly bot?: readonly Scripted[]
  readonly endpoint?: readonly Scripted[]
  readonly send?: readonly Scripted[]
}

/** One status the adapter reported. */
interface RecordedStatus {
  readonly state: 'ready' | 'reconnecting'
  readonly error?: string
}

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
 * @returns the response.
 */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Build one tenant-token answer.
 * @param token - token value.
 * @param expire - token lifetime in seconds, when the scripted answer reports one.
 * @returns the response.
 */
function tokenAnswer(token: string, expire?: number): Response {
  return json({ code: 0, tenant_access_token: token, ...(expire === undefined ? {} : { expire }) })
}

/**
 * Build one long-connection endpoint answer.
 * @param url - socket address.
 * @param interval - ping interval in seconds, when the scripted answer reports one.
 * @returns the response.
 */
function endpointAnswer(url: string = WS_URL, interval?: number): Response {
  return json({
    code: 0,
    data: { URL: url, ...(interval === undefined ? {} : { ClientConfig: { PingInterval: interval } }) },
  })
}

/**
 * Build one route whose answers come from per-path queues and fall back to the happy case.
 * @param script - scripted answers per path.
 * @returns the route.
 */
function scripted(script: Script = {}): Route {
  const tokens = [...(script.token ?? [])]
  const bots = [...(script.bot ?? [])]
  const endpoints = [...(script.endpoint ?? [])]
  const sends = [...(script.send ?? [])]
  let tokenCount = 0
  let messageCount = 0
  return (call) => {
    if (call.url.endsWith(TOKEN_PATH)) {
      const next = tokens.shift()
      if (next !== undefined) return next
      tokenCount += 1
      return tokenAnswer(`token-${tokenCount}`, 3600)
    }
    if (call.url.endsWith(BOT_PATH)) {
      return bots.shift() ?? json({ bot: { open_id: BOT_OPEN_ID, app_name: 'LarkBot' } })
    }
    if (call.url.endsWith(ENDPOINT_PATH)) {
      return endpoints.shift() ?? endpointAnswer(WS_URL, 5)
    }
    if (call.url.includes(SEND_PATH)) {
      const next = sends.shift()
      if (next !== undefined) return next
      messageCount += 1
      return json({ code: 0, data: { message_id: `om_${messageCount}` } })
    }
    return undefined
  }
}

/**
 * Build one pending answer that settles when the call is aborted.
 * @param signal - signal the fetch call carries.
 * @returns the pending answer.
 */
function pendingAnswer(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal === null || signal === undefined) return
    if (signal.aborted) {
      reject(signal.reason as Error)
      return
    }
    signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
  })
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
    const headers = new Headers(init?.headers)
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {},
      authorization: headers.get('authorization') ?? undefined,
      signal: init?.signal ?? undefined,
    }
    calls.push(call)
    const answer = route(call)
    if (answer === undefined) return pendingAnswer(init?.signal)
    if (answer instanceof Error) return Promise.reject(answer)
    return Promise.resolve(answer)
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
 * Build one inbound event envelope.
 * @param event - event payload.
 * @param eventType - event type the envelope reports.
 * @returns the envelope.
 */
function bodyOf(event: Record<string, unknown>, eventType = 'im.message.receive_v1'): Record<string, unknown> {
  return { header: { event_type: eventType }, event }
}

/**
 * Render one JSON payload as frame bytes.
 * @param value - value to serialize.
 * @returns the encoded bytes.
 */
function payloadOf(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value))
}

/**
 * Build one data frame carrying an event body.
 * @param body - event body.
 * @param extraHeaders - headers beyond the frame type and message id.
 * @returns the frame.
 */
function eventFrame(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): FeishuFrame {
  return {
    SeqID: 1,
    LogID: 2,
    service: 7,
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'om_frame' },
      ...Object.entries(extraHeaders).map(([key, value]) => ({ key, value })),
    ],
    payloadType: 'json',
    payload: payloadOf(body),
  }
}

/**
 * Build one control frame.
 * @param method - frame method.
 * @param type - `type` header value.
 * @param payload - payload text, when the frame carries one.
 * @returns the frame.
 */
function controlFrame(method: number, type: string, payload?: string): FeishuFrame {
  return {
    SeqID: 0,
    LogID: 0,
    service: 7,
    method,
    headers: [{ key: 'type', value: type }],
    ...(payload === undefined ? {} : { payload: Buffer.from(payload) }),
  }
}

/**
 * Decode one sent frame the adapter wrote last.
 * @param socket - socket the adapter wrote to.
 * @returns the decoded frame.
 */
function lastSent(socket: FakeFeishuSocket): ReturnType<typeof decodeFrame> {
  const frame = socket.sent.at(-1)
  if (frame === undefined) throw new Error('the adapter sent no frame')
  return decodeFrame(frame)
}

/** The socket the adapter opened last. */
function lastSocket(): FakeFeishuSocket {
  const socket = FakeFeishuSocket.opened.at(-1)
  if (socket === undefined) throw new Error('the adapter opened no socket')
  return socket
}

/**
 * Start the adapter under fake timers and remember its transport for teardown.
 * @param h - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport.
 */
async function connectAdapter(
  h: Harness,
  fields: Readonly<Record<string, string>> = FIELDS,
): Promise<ImTransport> {
  vi.useFakeTimers()
  const transport = await feishuAdapter.connect(fields, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/** Flush the microtasks and zero-delay timers the background handshake chains. */
async function settle(): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) {
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)
  }
}

/**
 * Start the adapter and open the socket it requested.
 * @param h - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport and its socket.
 */
async function connectAndOpen(
  h: Harness,
  fields: Readonly<Record<string, string>> = FIELDS,
): Promise<{ readonly transport: ImTransport; readonly socket: FakeFeishuSocket }> {
  const transport = await connectAdapter(h, fields)
  await settle()
  const socket = lastSocket()
  socket.open()
  return { transport, socket }
}

/**
 * Start one connection that already received a direct message, so sending has a chat.
 * @param route - answers for everything after the handshake.
 * @returns the environment, its live transport, and its socket.
 */
async function connectedWithChat(route: Route = scripted()): Promise<{
  readonly h: Harness
  readonly transport: ImTransport
  readonly socket: FakeFeishuSocket
}> {
  const h = createHarness(route)
  const { transport, socket } = await connectAndOpen(h)
  socket.receive(eventFrame(bodyOf({
    sender: { sender_id: { open_id: 'ou_sender' } },
    message: { message_id: 'om_direct', chat_id: 'oc_direct', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
  })))
  expect(h.messages).toHaveLength(1)
  return { h, transport, socket }
}

beforeEach(() => {
  FakeFeishuSocket.reset()
  vi.stubGlobal('WebSocket', FakeFeishuSocket)
})

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('codec', () => {
  it('round-trips every frame field', () => {
    const frame: FeishuFrame = {
      SeqID: 42,
      LogID: 7,
      service: 3,
      method: 1,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'om_1' }],
      payloadEncoding: 'json',
      payloadType: 'json',
      payload: Uint8Array.from([1, 2, 3, 0, 255]),
      LogIDNew: 'log-new',
    }
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame)
  })

  it('round-trips varint edges', () => {
    for (const value of [0, 1, 127, 128, 255, 300, 16_384, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
      const frame = decodeFrame(encodeFrame({ SeqID: value, service: value % 2_147_483_647, method: value % 3 }))
      expect(frame.SeqID).toBe(value)
      expect(frame.service).toBe(value % 2_147_483_647)
      expect(frame.method).toBe(value % 3)
    }
  })

  it('omits absent fields', () => {
    expect(encodeFrame({})).toEqual(new Uint8Array())
    expect(decodeFrame(new Uint8Array())).toEqual({ headers: [] })
  })

  it('skips unknown fields of every wire type', () => {
    const unknown = Uint8Array.from([
      10 << 3, 5,
      11 << 3 | 2, 2, 7, 9,
      12 << 3 | 1, 1, 2, 3, 4, 5, 6, 7, 8,
      13 << 3 | 5, 1, 2, 3, 4,
    ])
    const frame = decodeFrame(Uint8Array.from([...unknown, ...encodeFrame({ SeqID: 5 })]))
    expect(frame.SeqID).toBe(5)
    expect(frame.headers).toEqual([])
  })

  it('rejects malformed frames', () => {
    expect(() => decodeFrame(Uint8Array.from([0x08]))).toThrow('ended inside a varint')
    expect(() => decodeFrame(Uint8Array.from([0x0a, 0x05, 0x01]))).toThrow('ended inside a value')
    expect(() => decodeFrame(Uint8Array.from([0x0d, 1, 2]))).toThrow('ended inside a value')
    expect(() => decodeFrame(Uint8Array.from(Array<number>(10).fill(0x80)))).toThrow('varint exceeds 64 bits')
    expect(() => decodeFrame(Uint8Array.from([0x1f]))).toThrow('unsupported wire type')
  })

  it('ignores unknown header fields', () => {
    const header = Uint8Array.from([0x0a, 1, 0x6b, 0x12, 1, 0x76, 0x1a, 1, 0x78])
    expect(decodeFrame(Uint8Array.from([0x2a, header.length, ...header])).headers).toEqual([{ key: 'k', value: 'v' }])
  })
})

describe('check', () => {
  it('reports the bot account from the feishu origin', async () => {
    const h = createHarness(scripted())
    await expect(feishuAdapter.check(FIELDS, h.env)).resolves.toEqual({ account: '@LarkBot' })
    expect(h.calls.map(call => call.url)).toEqual([`${FEISHU}${TOKEN_PATH}`, `${FEISHU}${BOT_PATH}`])
    expect(h.calls[0]?.body).toEqual({ app_id: 'cli_app', app_secret: 'secret' })
    expect(h.calls[0]?.method).toBe('POST')
    expect(h.calls[1]?.authorization).toBe('Bearer token-1')
    expect(h.calls[1]?.method).toBe('GET')
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('uses the lark origin for the lark domain', async () => {
    const h = createHarness(scripted())
    await expect(feishuAdapter.check({ ...FIELDS, domain: ' lark ' }, h.env)).resolves.toEqual({ account: '@LarkBot' })
    expect(h.calls.map(call => call.url)).toEqual([`${LARK}${TOKEN_PATH}`, `${LARK}${BOT_PATH}`])
  })

  it('falls back to the app id when the bot reports no name', async () => {
    const named = createHarness(scripted({ bot: [json({ bot: { open_id: BOT_OPEN_ID } })] }))
    await expect(feishuAdapter.check(FIELDS, named.env)).resolves.toEqual({ account: 'cli_app' })
    const anonymous = createHarness(scripted({ bot: [json({})] }))
    await expect(feishuAdapter.check(FIELDS, anonymous.env)).resolves.toEqual({ account: 'cli_app' })
  })

  it('treats missing connection fields as empty', async () => {
    const h = createHarness(scripted())
    await expect(feishuAdapter.check({}, h.env)).resolves.toEqual({ account: '@LarkBot' })
    expect(h.calls[0]?.url).toBe(`${FEISHU}${TOKEN_PATH}`)
    expect(h.calls[0]?.body).toEqual({ app_id: '', app_secret: '' })
  })

  it('falls back to the status text for a refusal without a message', async () => {
    const h = createHarness(scripted({ bot: [json({}, 403)] }))
    const refused = feishuAdapter.check(FIELDS, h.env)
    await expect(refused).rejects.toBeInstanceOf(PermanentSendError)
    await expect(refused).rejects.toThrow('Feishu answered 403')
  })

  it('refuses a rejected token permanently', async () => {
    const h = createHarness(scripted({ token: [json({ code: 10_003, msg: 'invalid app id' }, 401)] }))
    const refused = feishuAdapter.check(FIELDS, h.env)
    await expect(refused).rejects.toBeInstanceOf(PermanentSendError)
    await expect(refused).rejects.toThrow('invalid app id')
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('reports a service failure as transient', async () => {
    const gateway = createHarness(scripted({ token: [json({ msg: 'bad gateway' }, 502)] }))
    const failed = feishuAdapter.check(FIELDS, gateway.env)
    await expect(failed).rejects.toThrow('bad gateway')
    await expect(failed).rejects.not.toBeInstanceOf(PermanentSendError)
    const limited = createHarness(scripted({ token: [json({ msg: 'slow down' }, 429)] }))
    const rateLimited = feishuAdapter.check(FIELDS, limited.env)
    await expect(rateLimited).rejects.toThrow('slow down')
    await expect(rateLimited).rejects.not.toBeInstanceOf(PermanentSendError)
  })

  it('refuses an answer without a token', async () => {
    const h = createHarness(scripted({ token: [json({ code: 0, tenant_access_token: '' }, 200)] }))
    await expect(feishuAdapter.check(FIELDS, h.env)).rejects.toBeInstanceOf(PermanentSendError)
  })

  it('surfaces a bot-info business error with its message', async () => {
    const h = createHarness(scripted({ bot: [json({ code: 1, msg: 'bot info refused' })] }))
    const failed = feishuAdapter.check(FIELDS, h.env)
    await expect(failed).rejects.toThrow('bot info refused')
    await expect(failed).rejects.not.toBeInstanceOf(PermanentSendError)
  })
})

describe('connect', () => {
  it('returns the transport before the handshake completes', async () => {
    const gate = Promise.withResolvers<Response>()
    const h = createHarness(call => (call.url.endsWith(TOKEN_PATH) ? gate.promise : undefined))
    const transport = await connectAdapter(h)
    expect(typeof transport.send).toBe('function')
    await transport.stop()
    gate.resolve(tokenAnswer('token-late'))
    await settle()
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('opens a socket and reports ready', async () => {
    const h = createHarness(scripted())
    const { transport, socket } = await connectAndOpen(h)
    expect(typeof transport.stop).toBe('function')
    expect(socket.url).toBe(WS_URL)
    expect(socket.binaryType).toBe('arraybuffer')
    expect(h.statuses).toEqual([{ state: 'ready' }])
    expect(h.calls.map(call => call.url)).toEqual([`${FEISHU}${TOKEN_PATH}`, `${FEISHU}${BOT_PATH}`, `${FEISHU}${ENDPOINT_PATH}`])
    expect(h.calls[2]?.authorization).toBe('Bearer token-1')
    expect(h.calls[2]?.body).toEqual({ AppID: 'cli_app', AppSecret: 'secret' })
    expect(lastSent(socket)).toMatchObject({
      SeqID: 0, LogID: 0, service: 7, method: 0, headers: [{ key: 'type', value: 'ping' }],
    })
  })

  it('falls back to service 0 when the socket address names none', async () => {
    const h = createHarness(scripted({ endpoint: [endpointAnswer('wss://ws.example/', 5)] }))
    const { socket } = await connectAndOpen(h)
    expect(lastSent(socket).service).toBe(0)
  })

  it('retries a transient endpoint failure', async () => {
    const h = createHarness(scripted({ endpoint: [json({ msg: 'unavailable' }, 503)] }))
    await connectAdapter(h)
    await settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'unavailable' }])
    expect(FakeFeishuSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    expect(FakeFeishuSocket.opened).toHaveLength(1)
    lastSocket().open()
    expect(h.statuses.at(-1)).toEqual({ state: 'ready' })
  })

  it('stops on an endpoint answer without a socket address', async () => {
    const missing = createHarness(scripted({ endpoint: [json({})] }))
    await connectAdapter(missing)
    await settle()
    expect(missing.warnings[0]).toContain('Feishu answered 200')
    expect(missing.statuses).toEqual([{ state: 'reconnecting', error: 'Feishu answered 200' }])
    expect(FakeFeishuSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(missing.calls.filter(call => call.url.endsWith(ENDPOINT_PATH))).toHaveLength(1)
    const blank = createHarness(scripted({ endpoint: [json({ data: { URL: '' }, msg: 'no address' })] }))
    await connectAdapter(blank)
    await settle()
    expect(blank.statuses).toEqual([{ state: 'reconnecting', error: 'no address' }])
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('stops on a permanent endpoint refusal', async () => {
    const h = createHarness(scripted({ endpoint: [json({ msg: 'invalid app' }, 400)] }))
    await connectAdapter(h)
    await settle()
    expect(h.warnings[0]).toContain('invalid app')
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'invalid app' }])
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('reports a socket it cannot construct', async () => {
    FakeFeishuSocket.failures = 1
    const h = createHarness(scripted())
    await connectAdapter(h)
    await settle()
    expect(h.statuses.at(-1)?.error).toContain('could not open a socket: fixture socket refused the URL')
    expect(FakeFeishuSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    expect(FakeFeishuSocket.opened).toHaveLength(1)
  })

  it('reports a socket address it cannot parse', async () => {
    const h = createHarness(scripted({ endpoint: [endpointAnswer('not a url', 5)] }))
    await connectAdapter(h)
    await settle()
    expect(h.statuses.at(-1)?.error).toContain('could not open a socket')
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('retries the tenant token while the service is down', async () => {
    const h = createHarness(scripted({ token: [json({ msg: 'unavailable' }, 503)] }))
    await connectAdapter(h)
    await settle()
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'unavailable' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    lastSocket().open()
    expect(h.statuses.at(-1)).toEqual({ state: 'ready' })
  })

  it('stops retrying when the tenant token is rejected', async () => {
    const h = createHarness(scripted({ token: [json({ msg: 'invalid app id' }, 401)] }))
    await connectAdapter(h)
    await settle()
    expect(h.warnings[0]).toContain('invalid app id')
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'invalid app id' }])
    expect(FakeFeishuSocket.opened).toEqual([])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.calls.filter(call => call.url.endsWith(TOKEN_PATH))).toHaveLength(1)
  })

  it('opens the socket when the bot identity cannot be read', async () => {
    const h = createHarness(scripted({ bot: [json({ msg: 'no bot' }, 403)] }))
    const { socket } = await connectAndOpen(h)
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: {
        message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group',
        content: JSON.stringify({ text: '@_user_1 ping' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID } }],
      },
    })))
    expect(h.messages[0]).toMatchObject({ text: 'ping', mentioned: true })
  })
})

describe('inbound', () => {
  it('normalizes direct and group messages', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_direct' } },
      message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', content: JSON.stringify({ text: ' hello ' }) },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_group' } },
      message: {
        message_id: 'om_2', chat_id: 'oc_2', chat_type: 'group',
        content: JSON.stringify({ text: '@_user_1 hi' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID } }],
      },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { user_id: 'uid_group' } },
      message: {
        message_id: 'om_3', chat_id: 'oc_3', chat_type: 'group',
        content: JSON.stringify({ text: 'key only' }),
        mentions: [{ key: '@_user_1' }],
      },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { user_id: 'legacy_user' },
      message: {
        message_id: 'om_4', chat_id: 'oc_4', chat_type: 'group', content: JSON.stringify({ text: 'other' }),
        mentions: [{ key: '@_user_2', id: { open_id: 'ou_other' } }],
      },
    })))
    socket.receive(eventFrame(bodyOf({
      message: { chat_type: 'group' },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_media' } },
      message: { message_id: 'om_6', chat_id: 'oc_6', chat_type: 'p2p', content: JSON.stringify({ image_key: 'img_1' }) },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_bad' } },
      message: { message_id: 'om_7', chat_id: 'oc_7', chat_type: 'p2p', content: 'not json' },
    })))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_null' } },
      message: { message_id: 'om_8', chat_id: 'oc_8', chat_type: 'p2p', content: 'null' },
    })))
    expect(h.messages).toEqual([
      { chatId: 'oc_1', chatKind: 'direct', senderId: 'ou_direct', senderName: 'ou_direct', messageId: 'om_1', text: 'hello', mentioned: false },
      { chatId: 'oc_2', chatKind: 'group', senderId: 'ou_group', senderName: 'ou_group', messageId: 'om_2', text: 'hi', mentioned: true },
      { chatId: 'oc_3', chatKind: 'group', senderId: 'uid_group', senderName: 'uid_group', messageId: 'om_3', text: 'key only', mentioned: true },
      { chatId: 'oc_4', chatKind: 'group', senderId: 'legacy_user', senderName: 'legacy_user', messageId: 'om_4', text: 'other', mentioned: false },
      { chatId: '', chatKind: 'group', senderId: '', senderName: '', messageId: '', text: '', mentioned: false },
      { chatId: 'oc_6', chatKind: 'direct', senderId: 'ou_media', senderName: 'ou_media', messageId: 'om_6', text: '', mentioned: false },
      { chatId: 'oc_7', chatKind: 'direct', senderId: 'ou_bad', senderName: 'ou_bad', messageId: 'om_7', text: '', mentioned: false },
      { chatId: 'oc_8', chatKind: 'direct', senderId: 'ou_null', senderName: 'ou_null', messageId: 'om_8', text: '', mentioned: false },
    ])
  })

  it('acknowledges data frames and reassembles split payloads', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    const body = payloadOf(bodyOf({
      sender: { sender_id: { open_id: 'ou_split' } },
      message: { message_id: 'om_split', chat_id: 'oc_split', chat_type: 'p2p', content: JSON.stringify({ text: 'split text' }) },
    }))
    const half = Math.ceil(body.length / 2)
    const part = (seq: number, bytes: Uint8Array): FeishuFrame => ({
      SeqID: seq,
      service: 7,
      method: 1,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'om_split' },
        { key: 'sum', value: '2' },
        { key: 'seq', value: String(seq) },
        { key: 'biz_rt', value: '1' },
      ],
      payload: bytes,
    })
    socket.receive(part(2, body.subarray(half)))
    expect(h.messages).toHaveLength(0)
    socket.receive(part(1, body.subarray(0, half)))
    expect(h.messages).toEqual([
      { chatId: 'oc_split', chatKind: 'direct', senderId: 'ou_split', senderName: 'ou_split', messageId: 'om_split', text: 'split text', mentioned: false },
    ])
    const ack = lastSent(socket)
    expect(ack.headers).toContainEqual({ key: 'biz_rt', value: '0' })
    expect(ack.headers.filter(header => header.key === 'biz_rt')).toHaveLength(1)
    expect(ack.payloadType).toBe('json')
    expect(JSON.parse(Buffer.from(ack.payload ?? new Uint8Array()).toString('utf8'))).toEqual({ code: 200 })
    expect(ack.payload).toBeDefined()
  })

  it('ignores frames and bodies it does not handle', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.receiveBytes(Uint8Array.from([0x1f]))
    socket.receive(controlFrame(1, 'card', '{}'))
    socket.receive(controlFrame(2, 'event', '{}'))
    socket.receive(controlFrame(0, 'other'))
    socket.receive({ method: 1, headers: [{ key: 'type', value: 'event' }] })
    socket.receive({ method: 1, headers: [{ key: 'type', value: 'event' }], payload: Buffer.from('not json') })
    socket.receive({ method: 1, headers: [{ key: 'type', value: 'event' }], payload: Buffer.from('null') })
    socket.receive(eventFrame({ header: { event_type: 'im.message.receive_v1' } }))
    socket.receive(eventFrame(bodyOf({})))
    socket.receive(eventFrame(bodyOf({}, 'im.chat.updated')))
    expect(h.messages).toEqual([])
    expect(h.warnings).toEqual([])
  })

  it('answers pings and keeps the interval a pong names', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    expect(socket.sent).toHaveLength(1)
    socket.receive(controlFrame(0, 'ping'))
    expect(lastSent(socket).headers).toEqual([{ key: 'type', value: 'pong' }])
    expect(Buffer.from(lastSent(socket).payload ?? new Uint8Array()).toString('utf8')).toBe('pong')
    socket.receive(controlFrame(0, 'pong', JSON.stringify({ PingInterval: 2 })))
    await vi.advanceTimersByTimeAsync(1_999)
    expect(socket.sent).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(socket.sent).toHaveLength(3)
  })

  it('ignores pong payloads that name no usable interval', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.receive(controlFrame(0, 'pong'))
    socket.receive(controlFrame(0, 'pong', 'null'))
    socket.receive(controlFrame(0, 'pong', JSON.stringify({ PingInterval: 0.5 })))
    socket.receive(controlFrame(0, 'pong', JSON.stringify({ PingInterval: 10_000_000_000 })))
    await vi.advanceTimersByTimeAsync(4_999)
    expect(socket.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(socket.sent).toHaveLength(2)
  })

  it('falls back to a 90 second ping interval', async () => {
    const h = createHarness(scripted({ endpoint: [endpointAnswer('wss://ws.example/', undefined)] }))
    const { socket } = await connectAndOpen(h)
    socket.receive(controlFrame(0, 'pong'))
    await vi.advanceTimersByTimeAsync(89_999)
    expect(socket.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(socket.sent).toHaveLength(2)
  })

  it('skips a ping once the socket stopped being open', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.readyState = 0
    socket.receive(controlFrame(0, 'ping'))
    expect(socket.sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(socket.sent).toHaveLength(1)
  })

  it('replaces a socket whose ping stays unanswered', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(h.statuses).toEqual([{ state: 'ready' }])
    await vi.advanceTimersByTimeAsync(1)
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'Feishu heartbeat timed out' })
    expect(socket.closed).toEqual([{ code: 4001, reason: 'reconnect' }])
  })

  it('reconnects when the socket closes', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.drop()
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'Feishu socket closed' })
    expect(socket.closed).toEqual([{ code: 4001, reason: 'reconnect' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    expect(FakeFeishuSocket.opened).toHaveLength(2)
    const second = lastSocket()
    second.open()
    expect(h.statuses.at(-1)).toEqual({ state: 'ready' })
    socket.receive(controlFrame(0, 'ping'))
    expect(socket.sent).toHaveLength(1)
  })

  it('reconnects when Feishu asks for it', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.receive(controlFrame(1, 'reconnect'))
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'Feishu requested a reconnect' })
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    expect(FakeFeishuSocket.opened).toHaveLength(2)
  })

  it('reconnects after a socket error', async () => {
    const h = createHarness(scripted())
    const { socket } = await connectAndOpen(h)
    socket.emit('error')
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'Feishu socket error' })
    expect(socket.closed).toEqual([{ code: 4001, reason: 'reconnect' }])
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await settle()
    expect(FakeFeishuSocket.opened).toHaveLength(2)
  })

  it('warns when the bridge refuses a message', async () => {
    const h = createHarness(scripted())
    h.hooks.failMessages = true
    const { socket } = await connectAndOpen(h)
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    await settle()
    expect(h.warnings[0]).toContain('bridge refused the message')
  })
})

describe('sending', () => {
  it('sends long Markdown as several chunks and returns the last id', async () => {
    const { h, transport } = await connectedWithChat()
    await expect(transport.send('word '.repeat(1200))).resolves.toEqual({ messageId: 'om_2' })
    const posts = h.calls.filter(call => call.url.includes(SEND_PATH))
    expect(posts).toHaveLength(2)
    for (const post of posts) {
      expect(post.method).toBe('POST')
      expect(post.authorization).toBe('Bearer token-1')
      expect(post.body).toMatchObject({ receive_id: 'oc_direct', msg_type: 'text' })
      expect(typeof post.body['content']).toBe('string')
    }
    const content = JSON.parse(String(posts[0]?.body['content'])) as { readonly text: string }
    expect(typeof content.text).toBe('string')
    expect(content.text.length).toBeGreaterThan(0)
  })

  it('returns no id when Feishu reports none', async () => {
    const { h, transport } = await connectedWithChat(scripted({ send: [json({ code: 0 })] }))
    await expect(transport.send('hello')).resolves.toEqual({})
    expect(h.calls.filter(call => call.url.includes(SEND_PATH))).toHaveLength(1)
  })

  it('sends nothing for empty text', async () => {
    const { h, transport } = await connectedWithChat()
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(h.calls.filter(call => call.url.includes(SEND_PATH))).toHaveLength(0)
  })

  it('refuses to send before any chat wrote', async () => {
    const h = createHarness(scripted())
    const { transport } = await connectAndOpen(h)
    await expect(transport.send('hello')).rejects.toThrow('Feishu has no chat to answer yet')
  })

  it('refuses a permanent send refusal', async () => {
    const { h, transport } = await connectedWithChat(scripted({ send: [json({ msg: 'bot has no permission' }, 403)] }))
    const refused = transport.send('hello')
    await expect(refused).rejects.toBeInstanceOf(PermanentSendError)
    await expect(refused).rejects.toThrow('bot has no permission')
    expect(h.calls.filter(call => call.url.includes(SEND_PATH))).toHaveLength(1)
  })

  it('retries a server failure', async () => {
    const { h, transport } = await connectedWithChat(scripted({
      send: [json({ msg: 'boom' }, 500), json({ code: 0, data: { message_id: 'om_9' } })],
    }))
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: 'om_9' })
    expect(h.calls.filter(call => call.url.includes(SEND_PATH))).toHaveLength(2)
  })

  it('retries a rate-limit refusal', async () => {
    const { transport } = await connectedWithChat(scripted({
      send: [json({ msg: 'slow down' }, 429), json({ code: 0, data: { message_id: 'om_8' } })],
    }))
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: 'om_8' })
  })

  it('gives up on a business refusal after the fourth attempt', async () => {
    const refusal = (): Response => json({ code: 230_002, msg: 'bot is not in the chat' })
    const { h, transport } = await connectedWithChat(scripted({
      send: [refusal(), refusal(), refusal(), refusal()],
    }))
    const sending = transport.send('hello')
    const rejected = expect(sending).rejects.toThrow('bot is not in the chat')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejected
    expect(h.calls.filter(call => call.url.includes(SEND_PATH))).toHaveLength(4)
  })

  it('refreshes the tenant token before it expires', async () => {
    const h = createHarness(scripted({
      token: [tokenAnswer('token-1', 400), tokenAnswer('token-2', 3600)],
      endpoint: [endpointAnswer(WS_URL, 100_000)],
    }))
    const { transport, socket } = await connectAndOpen(h)
    socket.receive(controlFrame(0, 'pong'))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_direct', chat_id: 'oc_direct', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    await transport.send('first')
    await vi.advanceTimersByTimeAsync(100_001)
    await transport.send('second')
    const tokens = h.calls.filter(call => call.url.endsWith(TOKEN_PATH))
    expect(tokens).toHaveLength(2)
    const posts = h.calls.filter(call => call.url.includes(SEND_PATH))
    expect(posts.map(post => post.authorization)).toEqual(['Bearer token-1', 'Bearer token-2'])
  })

  it('keeps the default token lifetime when Feishu reports none', async () => {
    const h = createHarness(scripted({
      token: [json({ code: 0, tenant_access_token: 'token-1' })],
      endpoint: [endpointAnswer(WS_URL, 100_000)],
    }))
    const { transport, socket } = await connectAndOpen(h)
    socket.receive(controlFrame(0, 'pong'))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_direct', chat_id: 'oc_direct', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    await transport.send('first')
    await vi.advanceTimersByTimeAsync(6_900_001)
    await transport.send('second')
    expect(h.calls.filter(call => call.url.endsWith(TOKEN_PATH))).toHaveLength(2)
  })

  it('shares one refresh between concurrent sends', async () => {
    const h = createHarness(scripted({
      token: [tokenAnswer('token-1', 400), tokenAnswer('token-2', 3600)],
      endpoint: [endpointAnswer(WS_URL, 100_000)],
    }))
    const { transport, socket } = await connectAndOpen(h)
    socket.receive(controlFrame(0, 'pong'))
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_direct', chat_id: 'oc_direct', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    await transport.send('first')
    await vi.advanceTimersByTimeAsync(100_001)
    await Promise.all([transport.send('one'), transport.send('two')])
    expect(h.calls.filter(call => call.url.endsWith(TOKEN_PATH))).toHaveLength(2)
  })

  it('cancels a pending send on stop', async () => {
    const answers = scripted()
    const h = createHarness(call => (call.url.includes(SEND_PATH) ? undefined : answers(call)))
    const { transport, socket } = await connectAndOpen(h)
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_direct', chat_id: 'oc_direct', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    const sending = transport.send('hello')
    const rejected = expect(sending).rejects.toThrow('feishu transport stopped')
    await vi.advanceTimersByTimeAsync(0)
    const pending = h.calls.at(-1)
    expect(pending?.signal?.aborted).toBe(false)
    await transport.stop()
    expect(pending?.signal?.aborted).toBe(true)
    await rejected
  })
})

describe('stopping', () => {
  it('closes the socket and stops delivering', async () => {
    const h = createHarness(scripted())
    const { transport, socket } = await connectAndOpen(h)
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
    })))
    await transport.stop()
    expect(socket.closed).toEqual([{ code: 1000, reason: 'stop' }])
    socket.receive(eventFrame(bodyOf({
      sender: { sender_id: { open_id: 'ou_sender' } },
      message: { message_id: 'om_2', chat_id: 'oc_1', chat_type: 'p2p', content: JSON.stringify({ text: 'late' }) },
    })))
    socket.emit('close')
    socket.emit('error')
    socket.emit('open')
    expect(h.messages).toHaveLength(1)
    expect(h.statuses).toEqual([{ state: 'ready' }])
    await expect(transport.send('hello')).rejects.toThrow('feishu transport stopped')
    await expect(transport.stop()).resolves.toBeUndefined()
  })

  it('stops when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness(scripted(), { signal: controller.signal })
    const { transport, socket } = await connectAndOpen(h)
    controller.abort(new Error('owner left'))
    expect(socket.closed).toEqual([{ code: 1000, reason: 'stop' }])
    await transport.stop()
    expect(h.statuses).toEqual([{ state: 'ready' }])
  })

  it('does not start when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness(scripted(), { signal: controller.signal })
    const transport = await connectAdapter(h)
    await settle()
    expect(h.calls).toEqual([])
    expect(FakeFeishuSocket.opened).toEqual([])
    await expect(transport.send('hello')).rejects.toThrow('owner left')
  })

  it('stops before the token arrives', async () => {
    const gate = Promise.withResolvers<Response>()
    const h = createHarness(call => (call.url.endsWith(TOKEN_PATH) ? gate.promise : undefined))
    const transport = await connectAdapter(h)
    await settle()
    await transport.stop()
    gate.reject(new Error('network down'))
    await settle()
    expect(FakeFeishuSocket.opened).toEqual([])
    expect(h.statuses).toEqual([])
    expect(h.warnings).toEqual([])
  })

  it('stops before the bot identity arrives', async () => {
    const h = createHarness(call => (call.url.endsWith(BOT_PATH) ? undefined : scripted()(call)))
    const transport = await connectAdapter(h)
    await settle()
    const botCall = h.calls.find(call => call.url.endsWith(BOT_PATH))
    expect(botCall?.signal?.aborted).toBe(false)
    await transport.stop()
    expect(botCall?.signal?.aborted).toBe(true)
    await settle()
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('aborts an in-flight endpoint request on stop', async () => {
    const h = createHarness(call => (call.url.endsWith(ENDPOINT_PATH) ? undefined : scripted()(call)))
    const transport = await connectAdapter(h)
    await settle()
    const endpointCall = h.calls.find(call => call.url.endsWith(ENDPOINT_PATH))
    expect(endpointCall?.signal?.aborted).toBe(false)
    await transport.stop()
    expect(endpointCall?.signal?.aborted).toBe(true)
    await settle()
    expect(FakeFeishuSocket.opened).toEqual([])
  })

  it('does not open a socket for an endpoint that arrives after stop', async () => {
    const gate = Promise.withResolvers<Response>()
    const h = createHarness(call => (call.url.endsWith(ENDPOINT_PATH) ? gate.promise : scripted()(call)))
    const transport = await connectAdapter(h)
    await settle()
    await transport.stop()
    gate.resolve(endpointAnswer())
    await settle()
    expect(FakeFeishuSocket.opened).toEqual([])
  })
})
