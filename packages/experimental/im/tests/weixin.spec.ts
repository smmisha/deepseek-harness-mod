import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImQrCode, ImTransport } from '../src/types.ts'
import { PermanentSendError } from '../src/retry.ts'
import { weixinAdapter } from '../src/weixin.ts'

/** Origin the QR login starts from. */
const QR_ORIGIN = 'https://ilinkai.weixin.qq.com'
/** Path every iLink call shares. */
const API = '/ilink/bot'
/** Token a stored connection carries. */
const TOKEN = 'stored-token'
/** Base URL a confirmed login stored, without its trailing slash. */
const BASE = 'https://wx.test'
/** Base URL a confirmed login stored. */
const BASE_URL = `${BASE}/`
/** What one confirmed QR login answers. */
const CONFIRMED = {
  status: 'confirmed',
  bot_token: 'qr-token',
  baseurl: BASE_URL,
  ilink_bot_id: 'bot-1',
  ilink_user_id: 'owner-1',
}
/** One direct message with a text item and a voice transcript. */
const VOICE_MESSAGE = {
  from_user_id: 'u1',
  client_id: 'c-1',
  context_token: 'ctx-1',
  item_list: [
    { type: 1, text_item: { text: 'hello' } },
    { type: 3, voice_item: { text: 'voice note' } },
  ],
}
/** One direct message that only carries a platform message id. */
const MESSAGE_ID_MESSAGE = {
  from_user_id: 'u2',
  message_id: 'm-2',
  item_list: [{ type: 1, text_item: { text: 'one' } }],
}

/** One scripted fetch answer: a response, a rejection, a held response, or a response that honors the call signal. */
type ScriptEntry = Response | Error | Promise<Response> | ((signal: AbortSignal | undefined) => Promise<Response>)

/** Endpoints the script keys. */
type ScriptEndpoint =
  | 'get_bot_qrcode'
  | 'get_qrcode_status'
  | 'msg/notifystart'
  | 'getupdates'
  | 'sendmessage'
  | 'getconfig'
  | 'sendtyping'

/** One recorded outbound request. */
interface RecordedRequest {
  readonly url: string
  readonly endpoint: ScriptEndpoint
  readonly headers: Headers
  readonly body: Record<string, unknown>
  readonly signal: AbortSignal | undefined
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
  readonly qrCodes: Array<ImQrCode | undefined>
  readonly accounts: string[]
  readonly state: Map<string, string>
  readonly hooks: { afterMessage: ((message: ImInboundMessage) => void) | undefined }
  /** Yield until one observation holds. */
  waitFor(predicate: () => boolean): Promise<void>
  /** Let every pending promise chain settle without advancing the clock. */
  settle(): Promise<void>
}

/**
 * Build one JSON HTTP response.
 * @param payload - JSON body.
 * @returns the response.
 */
function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}

/**
 * Build one response body that is not JSON.
 * @param text - raw body.
 * @returns the response.
 */
function rawResponse(text: string): Response {
  return new Response(text, { status: 200 })
}

/**
 * Resolve the endpoint one iLink request URL names.
 * @param url - request URL.
 * @returns the endpoint key.
 */
function endpointOf(url: string): ScriptEndpoint {
  const path = url.slice(url.indexOf(`${API}/`) + `${API}/`.length)
  const queryAt = path.indexOf('?')
  return (queryAt === -1 ? path : path.slice(0, queryAt)) as ScriptEndpoint
}

/**
 * Build one response that never arrives; the call rejects when its signal aborts.
 * @param signal - the call signal.
 * @returns the held response promise.
 */
function holdRequest(signal: AbortSignal | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => { reject(new Error('request aborted')) })
  })
}

/** One scripted response that only arrives when the spec settles it. */
interface Deferred {
  readonly entry: ScriptEntry
  resolve(response: Response): void
}

/**
 * Build one scripted response the spec settles.
 * @returns its script entry and resolver.
 */
function deferred(): Deferred {
  let settle: (response: Response) => void = () => undefined
  const entry: ScriptEntry = () => new Promise<Response>((resolve) => { settle = resolve })
  return { entry, resolve: (response) => { settle(response) } }
}

/**
 * Build one script entry that never arrives and rejects on abort.
 * @returns the script entry.
 */
function held(): ScriptEntry {
  return signal => holdRequest(signal)
}

/**
 * Build one adapter environment whose fetch answers from scripted endpoint queues.
 * @param options - scripted answers and environment overrides.
 * @returns the environment, handlers, and observations.
 */
function createHarness(options: {
  readonly getBotQrcode?: readonly ScriptEntry[]
  readonly getQrcodeStatus?: readonly ScriptEntry[]
  readonly notifystart?: readonly ScriptEntry[]
  readonly getupdates?: readonly ScriptEntry[]
  readonly sendmessage?: readonly ScriptEntry[]
  readonly getconfig?: readonly ScriptEntry[]
  readonly sendtyping?: readonly ScriptEntry[]
  readonly token?: string
  readonly baseUrl?: string
  readonly cursor?: string
  readonly signal?: AbortSignal
  readonly failMessages?: boolean
  readonly failStateSet?: boolean
} = {}): Harness {
  const queues = new Map<ScriptEndpoint, ScriptEntry[]>([
    ['get_bot_qrcode', [...(options.getBotQrcode ?? [])]],
    ['get_qrcode_status', [...(options.getQrcodeStatus ?? [])]],
    ['msg/notifystart', [...(options.notifystart ?? [])]],
    ['getupdates', [...(options.getupdates ?? [])]],
    ['sendmessage', [...(options.sendmessage ?? [])]],
    ['getconfig', [...(options.getconfig ?? [])]],
    ['sendtyping', [...(options.sendtyping ?? [])]],
  ])
  const requests: RecordedRequest[] = []
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const qrCodes: Array<ImQrCode | undefined> = []
  const accounts: string[] = []
  const state = new Map<string, string>()
  if (options.token !== undefined) state.set('token', options.token)
  if (options.baseUrl !== undefined) state.set('baseUrl', options.baseUrl)
  if (options.cursor !== undefined) state.set('cursor', options.cursor)
  const hooks: Harness['hooks'] = { afterMessage: undefined }
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    const endpoint = endpointOf(url)
    const raw = init?.body
    const signal = init?.signal ?? undefined
    requests.push({
      url,
      endpoint,
      headers: new Headers(init?.headers),
      body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {},
      signal,
    })
    const next = queues.get(endpoint)?.shift()
    if (next !== undefined) {
      if (typeof next === 'function') return next(signal)
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    }
    if (endpoint !== 'getupdates' && endpoint !== 'get_qrcode_status') {
      return Promise.reject(new Error(`unexpected ${endpoint} call`))
    }
    return holdRequest(signal)
  })
  const env: ImAdapterEnv = {
    fetch: fetchImpl,
    logger: {
      warn: (message) => { warnings.push(message) },
    },
    state: {
      get: key => state.get(key),
      async set(key, value) {
        if (options.failStateSet === true) throw 'state is read-only'
        state.set(key, value)
      },
    },
    signal: options.signal ?? new AbortController().signal,
  }
  const handlers: ImAdapterHandlers = {
    async onMessage(message) {
      messages.push(message)
      if (hooks.afterMessage !== undefined) hooks.afterMessage(message)
      if (options.failMessages === true) throw new Error('bridge refused the message')
    },
    onStatus(state, error) {
      statuses.push(error === undefined ? { state } : { state, error })
    },
    onQr(qr) {
      qrCodes.push(qr)
    },
    onAccount(account) {
      accounts.push(account)
    },
  }
  return {
    env,
    handlers,
    requests,
    messages,
    statuses,
    warnings,
    qrCodes,
    accounts,
    state,
    hooks,
    async settle() { await vi.advanceTimersByTimeAsync(0) },
    async waitFor(predicate) {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate()) return
        await vi.advanceTimersByTimeAsync(0)
      }
      throw new Error('the adapter never reached the expected state')
    },
  }
}

/** Transports the specs created, stopped after each test. */
const transports: ImTransport[] = []

/**
 * Start the adapter and remember its transport for teardown.
 * @param h - adapter environment.
 * @returns the live transport.
 */
async function connectAdapter(h: Harness): Promise<ImTransport> {
  const transport = await weixinAdapter.connect({}, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/**
 * Start one connection that already received a direct message, so sending has a chat.
 * @param options - scripted send answers and the inbound message.
 * @returns the environment and its live transport.
 */
async function connectedWithChat(options: {
  readonly sendmessage?: readonly ScriptEntry[]
  readonly inbound?: Record<string, unknown>
} = {}): Promise<{ readonly h: Harness; readonly transport: ImTransport }> {
  const h = createHarness({
    token: TOKEN,
    notifystart: [jsonResponse({})],
    getupdates: [jsonResponse({ msgs: [options.inbound ?? VOICE_MESSAGE] })],
    ...options.sendmessage === undefined ? {} : { sendmessage: options.sendmessage },
  })
  const transport = await connectAdapter(h)
  await h.waitFor(() => h.messages.length === 1)
  return { h, transport }
}

/**
 * Read one nested record out of a recorded request body.
 * @param body - recorded body.
 * @param key - field to read.
 * @returns the nested record.
 */
function recordIn(body: Record<string, unknown>, key: string): Record<string, unknown> {
  return body[key] as Record<string, unknown>
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.useRealTimers()
})

describe('check', () => {
  it('reports the WeChat account without any network call', async () => {
    const h = createHarness()
    await expect(weixinAdapter.check({}, h.env)).resolves.toEqual({ account: 'WeChat' })
    expect(weixinAdapter.fields).toEqual([])
    expect(h.requests).toEqual([])
  })
})

describe('QR login', () => {
  it('starts a QR login when no token is stored', async () => {
    const startedAt = Date.now()
    const h = createHarness({
      getBotQrcode: [jsonResponse({ qrcode: 'qr-1', qrcode_img_content: 'data:image/png;base64,QR' })],
      getQrcodeStatus: [
        jsonResponse({ status: 'wait' }),
        jsonResponse({ status: 'scaned' }),
        jsonResponse(CONFIRMED),
      ],
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [], get_updates_buf: 'cur-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    const qrRequest = h.requests[0]
    expect(qrRequest?.url).toBe(`${QR_ORIGIN}${API}/get_bot_qrcode?bot_type=3`)
    expect(qrRequest?.body).toEqual({ local_token_list: [], base_info: { channel_version: 'dsh-im' } })
    expect(qrRequest?.headers.get('iLink-App-Id')).toBe('bot')
    expect(qrRequest?.headers.get('iLink-App-ClientVersion')).toBe('132102')
    expect(qrRequest?.headers.get('content-type')).toBe('application/json')
    expect(qrRequest?.headers.get('authorization')).toBeNull()
    const uin = Buffer.from(qrRequest?.headers.get('X-WECHAT-UIN') ?? '', 'base64').toString('utf8')
    expect(uin).toMatch(/^\d+$/)
    expect(h.qrCodes[0]).toEqual({ image: 'data:image/png;base64,QR', expiresAt: startedAt + 300_000 })
    expect(h.qrCodes.at(-1)).toBeUndefined()
    expect(h.accounts).toEqual(['bot-1'])
    expect([...h.state.entries()].sort()).toEqual([
      ['account', 'bot-1'],
      ['baseUrl', BASE_URL],
      ['cursor', 'cur-1'],
      ['owner', 'owner-1'],
      ['token', 'qr-token'],
    ])
    const statusCodes = h.requests.filter(request => request.endpoint === 'get_qrcode_status')
    expect(statusCodes).toHaveLength(3)
    expect(statusCodes[0]?.url).toBe(`${QR_ORIGIN}${API}/get_qrcode_status?qrcode=qr-1`)
    expect(statusCodes[0]?.headers.get('authorization')).toBeNull()
    const started = h.requests.find(request => request.endpoint === 'msg/notifystart')
    expect(started?.url).toBe(`${BASE}${API}/msg/notifystart`)
    expect(started?.headers.get('authorization')).toBe('Bearer qr-token')
    expect(started?.headers.get('AuthorizationType')).toBe('ilink_bot_token')
    expect(started?.body).toEqual({ base_info: { channel_version: 'dsh-im' } })
    const polls = h.requests.filter(request => request.endpoint === 'getupdates')
    expect(polls[0]?.body).toEqual({ get_updates_buf: '', base_info: { channel_version: 'dsh-im' } })
    expect(polls[0]?.headers.get('authorization')).toBe('Bearer qr-token')
    expect(h.statuses.filter(status => status.state === 'ready')).toHaveLength(1)
    await transport.stop()
  })

  it('asks for a fresh code when one expires or is invalid', async () => {
    const startedAt = Date.now()
    const h = createHarness({
      getBotQrcode: [
        jsonResponse({ qrcode: 'qr-1' }),
        jsonResponse({ qrcode: 'qr-2', qrcode_img_content: 'img-2' }),
        jsonResponse({ qrcode: 'qr-3' }),
      ],
      getQrcodeStatus: [
        jsonResponse({ status: 'expired' }),
        jsonResponse({ status: 'invalid' }),
        jsonResponse({ status: 'confirmed', bot_token: 'tok-2' }),
      ],
      notifystart: [jsonResponse({ ret: 0 })],
      getupdates: [jsonResponse({ msgs: [], get_updates_buf: 'cur-2' })],
    })
    const transport = await connectAdapter(h)
    const shown = (): Array<ImQrCode | undefined> => h.qrCodes.filter(code => code !== undefined)
    await h.waitFor(() => shown().length === 1)
    expect(shown()[0]).toEqual({ image: 'qr-1', expiresAt: startedAt + 300_000 })
    expect(h.qrCodes.at(-1)).toBeUndefined()
    expect(h.statuses).toContainEqual({ state: 'reconnecting', error: 'WeChat QR code expired; scan again' })
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waitFor(() => shown().length === 2)
    expect(shown()[1]).toEqual({ image: 'img-2', expiresAt: startedAt + 2_000 + 300_000 })
    await h.waitFor(() => h.qrCodes.at(-1) === undefined)
    await vi.advanceTimersByTimeAsync(5_000)
    await h.waitFor(() => h.accounts.length === 1)
    expect(h.accounts).toEqual(['WeChat'])
    expect(h.state.get('token')).toBe('tok-2')
    expect(h.state.get('baseUrl')).toBe(`${QR_ORIGIN}/`)
    expect(h.state.get('account')).toBe('WeChat')
    expect(h.state.get('owner')).toBe('')
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    expect(shown()).toHaveLength(3)
    await transport.stop()
  })

  it('retries a QR login iLink refused to start', async () => {
    const h = createHarness({
      getBotQrcode: [
        jsonResponse({}),
        new Error('offline'),
        jsonResponse({ qrcode: 'qr-9' }),
      ],
      getQrcodeStatus: [jsonResponse(CONFIRMED)],
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [], get_updates_buf: 'cur-9' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toContain('WeChat did not return a QR code')
    expect(h.statuses[0]).toEqual({
      state: 'reconnecting',
      error: 'WeChat could not start the QR login: WeChat did not return a QR code',
    })
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waitFor(() => h.warnings.length === 2)
    expect(h.warnings[1]).toContain('offline')
    await vi.advanceTimersByTimeAsync(5_000)
    await h.waitFor(() => h.accounts.length === 1)
    expect(h.accounts).toEqual(['bot-1'])
    await transport.stop()
  })

  it('gives up after three QR codes expired', async () => {
    const h = createHarness({
      getBotQrcode: [
        jsonResponse({ qrcode: 'qr-1' }),
        jsonResponse({ qrcode: 'qr-2' }),
        jsonResponse({ qrcode: 'qr-3' }),
      ],
      getQrcodeStatus: [
        jsonResponse({ status: 'expired' }),
        jsonResponse({ status: 'expired' }),
        jsonResponse({ status: 'expired' }),
      ],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.qrCodes.length === 2)
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waitFor(() => h.qrCodes.length === 4)
    await vi.advanceTimersByTimeAsync(5_000)
    await h.waitFor(() => h.warnings.some(warning => warning.includes('gave up')))
    expect(h.accounts).toEqual([])
    expect(h.requests.some(request => request.endpoint === 'msg/notifystart')).toBe(false)
    await transport.stop()
  })

  it('stops a QR login that waits for a scan', async () => {
    const h = createHarness({
      getBotQrcode: [jsonResponse({ qrcode: 'qr-1' })],
      getQrcodeStatus: [held()],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.some(request => request.endpoint === 'get_qrcode_status'))
    const scan = h.requests.find(request => request.endpoint === 'get_qrcode_status')
    expect(scan?.signal?.aborted).toBe(false)
    await transport.stop()
    expect(scan?.signal?.aborted).toBe(true)
    await h.settle()
    expect(h.accounts).toEqual([])
    expect(h.requests.some(request => request.endpoint === 'msg/notifystart')).toBe(false)
  })

  it('retries a failed QR status poll', async () => {
    const h = createHarness({
      getBotQrcode: [jsonResponse({ qrcode: 'qr-1' })],
      getQrcodeStatus: [new Error('offline'), jsonResponse(CONFIRMED)],
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [], get_updates_buf: 'cur-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toBe('weixin QR status poll failed: offline')
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waitFor(() => h.accounts.length === 1)
    expect(h.accounts).toEqual(['bot-1'])
    await transport.stop()
  })

  it('stops a pending QR code request', async () => {
    const h = createHarness({ getBotQrcode: [held()] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.length === 1)
    const start = h.requests[0]
    await transport.stop()
    expect(start?.signal?.aborted).toBe(true)
    await h.settle()
    expect(h.requests.some(request => request.endpoint === 'get_qrcode_status')).toBe(false)
    expect(h.accounts).toEqual([])
  })

  it('leaves the QR login after a stop during the retry wait', async () => {
    const h = createHarness({ getBotQrcode: [new Error('offline')] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    await transport.stop()
    await h.settle()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.requests.filter(request => request.endpoint === 'get_bot_qrcode')).toHaveLength(1)
    expect(h.accounts).toEqual([])
  })
})

describe('reconnecting with a stored token', () => {
  it('skips the QR code and reuses the cursor', async () => {
    const h = createHarness({
      token: TOKEN,
      baseUrl: BASE_URL,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [VOICE_MESSAGE], get_updates_buf: 'cur-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.messages.length === 1)
    expect(h.qrCodes).toEqual([])
    expect(h.requests.some(request => request.endpoint === 'get_bot_qrcode')).toBe(false)
    const started = h.requests.find(request => request.endpoint === 'msg/notifystart')
    expect(started?.url).toBe(`${BASE}${API}/msg/notifystart`)
    expect(started?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    await h.waitFor(() => h.state.get('cursor') === 'cur-1')
    const polls = h.requests.filter(request => request.endpoint === 'getupdates')
    expect(polls[0]?.body).toEqual({ get_updates_buf: '', base_info: { channel_version: 'dsh-im' } })
    await h.waitFor(() => polls.length >= 2)
    expect(h.requests.filter(request => request.endpoint === 'getupdates')[1]?.body)
      .toEqual({ get_updates_buf: 'cur-1', base_info: { channel_version: 'dsh-im' } })
    expect(h.statuses).toContainEqual({ state: 'ready' })
    expect(h.messages[0]).toEqual({
      chatId: 'u1',
      chatKind: 'direct',
      senderId: 'u1',
      senderName: 'u1',
      messageId: 'c-1',
      text: 'hello\nvoice note',
      mentioned: false,
    })
    await transport.stop()
  })

  it('accepts every updates answer shape', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [
        jsonResponse({ get_updates_buf: 'c-0' }),
        jsonResponse({ sync_buf: 's-1' }),
        jsonResponse({ msgs: [MESSAGE_ID_MESSAGE], get_updates_buf: 'c-1' }),
      ],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.messages.length === 1)
    await h.waitFor(() => h.requests.filter(request => request.endpoint === 'getupdates').length === 4)
    expect(h.state.get('cursor')).toBe('c-1')
    expect(h.statuses.filter(status => status.state === 'ready')).toHaveLength(3)
    const polls = h.requests.filter(request => request.endpoint === 'getupdates')
    expect(polls.map(poll => poll.body['get_updates_buf'])).toEqual(['', 'c-0', 'c-0', 'c-1'])
    await transport.stop()
  })

  it('retries an answer that is not a JSON object', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [
        rawResponse('nope'),
        rawResponse('null'),
        rawResponse('[]'),
        jsonResponse({ msgs: [], get_updates_buf: 'c-1' }),
      ],
    })
    const transport = await connectAdapter(h)
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await h.waitFor(() => h.warnings.length === attempt)
      expect(h.warnings[attempt - 1]).toBe('weixin poll failed: WeChat answered an unreadable response')
      await vi.advanceTimersByTimeAsync(3_000)
    }
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    expect(h.state.get('cursor')).toBe('c-1')
    await transport.stop()
  })

  it('retries an updates answer that carries no messages or cursor', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ ok: true }), jsonResponse({ msgs: [], get_updates_buf: 'c-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toBe('weixin getupdates answered an unreadable response')
    await vi.advanceTimersByTimeAsync(3_000)
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    expect(h.state.get('cursor')).toBe('c-1')
    await transport.stop()
  })

  it('retries a transient poll refusal', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ ret: 7, errmsg: 'busy' }), jsonResponse({ msgs: [], get_updates_buf: 'c-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toBe('weixin getupdates answered 7')
    await vi.advanceTimersByTimeAsync(3_000)
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    expect(h.state.get('cursor')).toBe('c-1')
    await transport.stop()
  })

  it('reports a poll network failure and retries after the wait', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [new Error('offline'), jsonResponse({ msgs: [], get_updates_buf: 'c-1' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toBe('weixin poll failed: offline')
    expect(h.statuses).toContainEqual({ state: 'reconnecting', error: 'WeChat poll failed: offline' })
    await vi.advanceTimersByTimeAsync(3_000)
    await h.waitFor(() => h.statuses.some(status => status.state === 'ready'))
    await transport.stop()
  })

  it('leaves the poll loop after a stop during the retry wait', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ ret: 7 })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    await transport.stop()
    await h.settle()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.requests.filter(request => request.endpoint === 'getupdates')).toHaveLength(1)
  })

  it('continues after a long poll timeout', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [held()],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.filter(request => request.endpoint === 'getupdates').length === 1)
    await vi.advanceTimersByTimeAsync(50_000)
    await h.waitFor(() => h.requests.filter(request => request.endpoint === 'getupdates').length === 2)
    expect(h.warnings).toEqual([])
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(false)
    await transport.stop()
  })

  it('stops when iLink reports an expired session while polling', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ errcode: -14, errmsg: 'session timeout' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.error?.includes('session expired')))
    expect(h.statuses.at(-1)).toEqual({
      state: 'reconnecting',
      error: 'WeChat session expired; scan the QR code again',
    })
    await h.settle()
    expect(h.state.get('token')).toBe('')
    expect(h.requests.filter(request => request.endpoint === 'getupdates')).toHaveLength(1)
    await expect(transport.send('hello')).rejects.toThrow('WeChat has no session; scan the QR code again')
  })

  it('reports an expired session when the message session cannot start', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({ errcode: -14 })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.error?.includes('session expired')))
    expect(h.state.get('token')).toBe('')
    expect(h.requests.some(request => request.endpoint === 'getupdates')).toBe(false)
    await transport.stop()
  })

  it('stops when iLink refuses to start the message session', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({ ret: 12, errmsg: 'bad' })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.state === 'reconnecting'))
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeChat did not start the session (12)' })
    expect(h.warnings).toContain('weixin session start answered 12')
    expect(h.requests.some(request => request.endpoint === 'getupdates')).toBe(false)
    await transport.stop()
  })

  it('retries a session start network failure until stopped', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [new Error('offline'), new Error('offline'), new Error('offline'), new Error('offline')],
    })
    const transport = await connectAdapter(h)
    const started = (): number => h.requests.filter(request => request.endpoint === 'msg/notifystart').length
    await h.waitFor(() => h.warnings.length === 1)
    await vi.advanceTimersByTimeAsync(250)
    await h.waitFor(() => h.warnings.length === 2)
    await vi.advanceTimersByTimeAsync(1_000)
    await h.waitFor(() => h.warnings.length === 3)
    await vi.advanceTimersByTimeAsync(3_000)
    await h.waitFor(() => h.warnings.length === 4)
    expect(started()).toBe(4)
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeChat could not start the session: offline' })
    await transport.stop()
    await h.settle()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(started()).toBe(4)
  })

  it('stops polling when iLink answers 401', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ ret: 401 })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.state === 'reconnecting'))
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeChat answered 401' })
    expect(h.warnings).toContain('weixin poll stopped: WeChat answered 401')
    await h.settle()
    expect(h.requests.filter(request => request.endpoint === 'getupdates')).toHaveLength(1)
    await transport.stop()
  })

  it('stops polling when iLink answers 403', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ errcode: 403 })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.state === 'reconnecting'))
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeChat answered 403' })
    await transport.stop()
  })

  it('stops a hanging long poll', async () => {
    const h = createHarness({ token: TOKEN, notifystart: [jsonResponse({})], getupdates: [held()] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.filter(request => request.endpoint === 'getupdates').length === 1)
    const poll = h.requests.find(request => request.endpoint === 'getupdates')
    expect(poll?.signal?.aborted).toBe(false)
    await transport.stop()
    expect(poll?.signal?.aborted).toBe(true)
    await h.settle()
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(false)
  })

  it('discards a poll answer that lands after a stop', async () => {
    const later = deferred()
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [later.entry],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.filter(request => request.endpoint === 'getupdates').length === 1)
    await transport.stop()
    later.resolve(jsonResponse({ msgs: [VOICE_MESSAGE], get_updates_buf: 'cur-1' }))
    await h.settle()
    expect(h.messages).toEqual([])
    await h.settle()
    expect(h.state.get('cursor')).toBeUndefined()
  })

  it('stops when the connection environment aborts', async () => {
    const controller = new AbortController()
    const h = createHarness({ token: TOKEN, signal: controller.signal, notifystart: [held()] })
    await connectAdapter(h)
    await h.waitFor(() => h.requests.length === 1)
    const started = h.requests[0]
    expect(started?.signal?.aborted).toBe(false)
    controller.abort(new Error('owner left'))
    expect(started?.signal?.aborted).toBe(true)
    await h.settle()
    expect(h.requests.some(request => request.endpoint === 'getupdates')).toBe(false)
  })

  it('creates a stopped transport when the environment is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness({ signal: controller.signal })
    const transport = await connectAdapter(h)
    await h.settle()
    expect(h.requests).toEqual([])
    expect(h.accounts).toEqual([])
    await expect(transport.send('hello')).rejects.toThrow('weixin transport stopped')
  })
})

describe('inbound messages', () => {
  it('normalizes text and voice items and drops everything else', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({
        msgs: [
          VOICE_MESSAGE,
          MESSAGE_ID_MESSAGE,
          { from_user_id: '', item_list: [{ type: 1, text_item: { text: 'nobody' } }] },
          {},
          42,
          null,
          { from_user_id: 'u3', item_list: [{ type: 2, image_item: { media: {} } }] },
          { from_user_id: 'u4', item_list: [{ type: 1, text_item: { text: '   ' } }, { type: 4, file_item: {} }] },
          { from_user_id: 'u5', item_list: [7, { type: 1, text_item: { text: 'after bad item' } }, { type: 1 }] },
        ],
      })],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.messages.length === 3)
    expect(h.messages).toEqual([
      { chatId: 'u1', chatKind: 'direct', senderId: 'u1', senderName: 'u1', messageId: 'c-1', text: 'hello\nvoice note', mentioned: false },
      { chatId: 'u2', chatKind: 'direct', senderId: 'u2', senderName: 'u2', messageId: 'm-2', text: 'one', mentioned: false },
      { chatId: 'u5', chatKind: 'direct', senderId: 'u5', senderName: 'u5', messageId: '', text: 'after bad item', mentioned: false },
    ])
    await transport.stop()
  })

  it('keeps polling when the bridge refuses one message', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [VOICE_MESSAGE], get_updates_buf: 'c-1' })],
      failMessages: true,
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length === 1)
    expect(h.warnings[0]).toBe('weixin message was not delivered: bridge refused the message')
    await h.waitFor(() => h.state.get('cursor') === 'c-1')
    expect(h.messages).toHaveLength(1)
    await transport.stop()
  })

  it('leaves the poll loop when a stop lands during delivery', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [VOICE_MESSAGE], get_updates_buf: 'c-1' })],
    })
    const transport = await connectAdapter(h)
    h.hooks.afterMessage = () => { void transport.stop() }
    await h.waitFor(() => h.messages.length === 1)
    await h.settle()
    expect(h.requests.filter(request => request.endpoint === 'getupdates')).toHaveLength(1)
    expect(h.state.get('cursor')).toBeUndefined()
  })
})

describe('sending', () => {
  it('sends each chunk to the last chat with its context token', async () => {
    const { h, transport } = await connectedWithChat({
      sendmessage: [jsonResponse({}), jsonResponse({}), jsonResponse({})],
    })
    const text = 'a'.repeat(4_000)
    const result = await transport.send(text)
    expect(result.messageId).toMatch(/^im-[0-9a-f]{16}$/)
    const sent = h.requests.filter(request => request.endpoint === 'sendmessage')
    expect(sent).toHaveLength(3)
    expect(sent.map(request => recordIn(request.body, 'msg')['client_id'])).toHaveLength(3)
    const message = recordIn(sent[0]?.body ?? {}, 'msg')
    expect(message).toMatchObject({
      from_user_id: '',
      to_user_id: 'u1',
      message_type: 2,
      message_state: 2,
      context_token: 'ctx-1',
    })
    expect(message['client_id']).toMatch(/^im-[0-9a-f]{16}$/)
    expect(message['item_list']).toEqual([{ type: 1, text_item: { text: 'a'.repeat(1_800) } }])
    expect((recordIn(sent[2]?.body ?? {}, 'msg')['item_list'] as Array<{ text_item: { text: string } }>)[0]?.text_item.text)
      .toHaveLength(400)
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(h.requests.filter(request => request.endpoint === 'sendmessage')).toHaveLength(3)
    await transport.stop()
  })

  it('sends without a context token when the message carried none', async () => {
    const { h, transport } = await connectedWithChat({
      inbound: MESSAGE_ID_MESSAGE,
      sendmessage: [jsonResponse({})],
    })
    const result = await transport.send('hi')
    expect(result.messageId).toMatch(/^im-/)
    const message = recordIn(h.requests.filter(request => request.endpoint === 'sendmessage')[0]?.body ?? {}, 'msg')
    expect(message).not.toHaveProperty('context_token')
    await transport.stop()
  })

  it('refuses to send before any chat wrote', async () => {
    const h = createHarness({ token: TOKEN, notifystart: [jsonResponse({})], getupdates: [held()] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.length === 2)
    await expect(transport.send('hello')).rejects.toThrow('WeChat has no chat to answer yet')
    await transport.stop()
  })

  it('throws a permanent error when iLink refuses the reply', async () => {
    const { h, transport } = await connectedWithChat({
      sendmessage: [jsonResponse({ ret: 9, errmsg: 'too long' }), jsonResponse({ ret: 7 })],
    })
    await expect(transport.send('**hello**')).rejects.toBeInstanceOf(PermanentSendError)
    await expect(transport.send('hello')).rejects.toThrow('WeChat refused the reply (7)')
    expect(recordIn(h.requests.filter(request => request.endpoint === 'sendmessage')[0]?.body ?? {}, 'msg'))
      .toMatchObject({ to_user_id: 'u1' })
    await transport.stop()
  })

  it('reports a refused send', async () => {
    const { transport } = await connectedWithChat({ sendmessage: [rawResponse('nope')] })
    await expect(transport.send('hello')).rejects.toThrow('WeChat answered an unreadable response')
    await transport.stop()
  })
})

describe('typing', () => {
  it('shows a typing indicator with the config ticket', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [VOICE_MESSAGE] })],
      getconfig: [jsonResponse({ typing_ticket: 'ticket-1' })],
      sendtyping: [jsonResponse({})],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.messages.length === 1)
    await expect(transport.typing?.()).resolves.toBeUndefined()
    expect(h.requests.find(request => request.endpoint === 'getconfig')?.body)
      .toEqual({ ilink_user_id: 'u1', base_info: { channel_version: 'dsh-im' } })
    expect(h.requests.find(request => request.endpoint === 'sendtyping')?.body)
      .toEqual({ ilink_user_id: 'u1', typing_ticket: 'ticket-1', status: 1, base_info: { channel_version: 'dsh-im' } })
    await transport.stop()
  })

  it('ignores a typing indicator without a ticket or with a refusal', async () => {
    const h = createHarness({
      token: TOKEN,
      notifystart: [jsonResponse({})],
      getupdates: [jsonResponse({ msgs: [VOICE_MESSAGE] })],
      getconfig: [jsonResponse({}), new Error('nope')],
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.messages.length === 1)
    await expect(transport.typing?.()).resolves.toBeUndefined()
    await expect(transport.typing?.()).resolves.toBeUndefined()
    expect(h.requests.some(request => request.endpoint === 'sendtyping')).toBe(false)
    await transport.stop()
  })

  it('ignores typing before any chat wrote', async () => {
    const h = createHarness({ token: TOKEN, notifystart: [jsonResponse({})], getupdates: [held()] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.requests.length === 2)
    await expect(transport.typing?.()).resolves.toBeUndefined()
    expect(h.requests.some(request => request.endpoint === 'getconfig')).toBe(false)
    await transport.stop()
  })
})

describe('stopping', () => {
  it('is idempotent and refuses later sends', async () => {
    const { transport } = await connectedWithChat()
    await transport.stop()
    await transport.stop()
    await expect(transport.send('hello')).rejects.toThrow('weixin transport stopped')
    await expect(transport.typing?.()).resolves.toBeUndefined()
  })

  it('reports an unexpected connection failure', async () => {
    const h = createHarness({
      getBotQrcode: [jsonResponse({ qrcode: 'qr-1' })],
      getQrcodeStatus: [jsonResponse(CONFIRMED)],
      failStateSet: true,
    })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.some(warning => warning.includes('connection failed')))
    expect(h.warnings.at(-1)).toBe('weixin connection failed: state is read-only')
    expect(h.requests.some(request => request.endpoint === 'msg/notifystart')).toBe(false)
    await transport.stop()
  })
})
