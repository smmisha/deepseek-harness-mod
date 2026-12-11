import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { PermanentSendError, RETRY_DELAYS_MS, retryDelay, retryWait, withRetry } from '../src/retry.ts'
import { telegramAdapter } from '../src/telegram.ts'

/** Bot account every scripted `getMe` reports. */
const BOT = { id: 42, username: 'mybot' }
/** Connection field value the adapter receives. */
const TOKEN = 'test-token'
/** Origin the Cloud Bot API adapter must call. */
const API = 'https://api.telegram.org'
/** First policy wait, used by the retry tests. */
const FIRST_DELAY = RETRY_DELAYS_MS[0] ?? 250

/** One scripted fetch answer: an immediate response, a rejection, or a response settled elsewhere. */
type ScriptEntry = Response | Error | Promise<Response>

/** Bot API methods the script keys. */
type ScriptMethod = 'getMe' | 'getUpdates' | 'sendMessage' | 'sendChatAction'

/** One recorded outbound request. */
interface RecordedRequest {
  readonly url: string
  readonly method: string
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
  readonly cursors: Map<string, string>
  readonly pollSignals: Array<AbortSignal | null | undefined>
  readonly hooks: { afterMessage: ((message: ImInboundMessage) => void) | undefined }
  waitFor(predicate: () => boolean): Promise<void>
}

/** Body the Bot API answers a successful call with. */
const okResult = (result: unknown): Response => jsonResponse({ ok: true, result })

/** Body the Bot API answers a refusal with. */
const failure = (errorCode: number, description: string, extra: Record<string, unknown> = {}): Response =>
  jsonResponse({ ok: false, error_code: errorCode, description, ...extra }, errorCode)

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
 * Build one inbound update.
 * @param updateId - update identity.
 * @param message - message body.
 * @returns the update.
 */
function updateOf(updateId: number, message: Record<string, unknown>): Record<string, unknown> {
  return { update_id: updateId, message }
}

/** Transports created by the specs, stopped after each test. */
const transports: ImTransport[] = []

/**
 * Build one adapter environment whose fetch answers from scripted method queues.
 * @param options - scripted answers and environment overrides.
 * @returns the environment, handlers, and observations.
 */
function createHarness(options: {
  readonly getMe?: readonly ScriptEntry[]
  readonly getUpdates?: readonly ScriptEntry[]
  readonly sendMessage?: readonly ScriptEntry[]
  readonly sendChatAction?: readonly ScriptEntry[]
  readonly signal?: AbortSignal
  readonly cursor?: string
  readonly failMessages?: boolean
} = {}): Harness {
  const queues: Record<ScriptMethod, ScriptEntry[]> = {
    getMe: [...(options.getMe ?? [])],
    getUpdates: [...(options.getUpdates ?? [])],
    sendMessage: [...(options.sendMessage ?? [])],
    sendChatAction: [...(options.sendChatAction ?? [])],
  }
  const requests: RecordedRequest[] = []
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const pollSignals: Array<AbortSignal | null | undefined> = []
  const cursors = new Map<string, string>(options.cursor === undefined ? [] : [['offset', options.cursor]])
  const hooks: Harness['hooks'] = { afterMessage: undefined }
  const waiters: Array<() => void> = []
  const wake = (): void => {
    for (const resolve of waiters.splice(0)) resolve()
  }
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
    const method = url.slice(url.lastIndexOf('/') + 1)
    const raw = init?.body
    requests.push({ url, method, body: typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : {} })
    const next = queues[method as ScriptMethod].shift()
    if (next !== undefined) return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    if (method !== 'getUpdates') return Promise.reject(new Error(`unexpected ${method} call`))
    const signal = init?.signal
    pollSignals.push(signal)
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('long poll aborted')) })
    })
  })
  const env: ImAdapterEnv = {
    fetch: fetchImpl,
    logger: {
      warn: (message) => {
        warnings.push(message)
        wake()
      },
    },
    state: {
      get: key => cursors.get(key),
      async set(key, value) { cursors.set(key, value) },
    },
    signal: options.signal ?? new AbortController().signal,
  }
  const handlers: ImAdapterHandlers = {
    async onMessage(message) {
      messages.push(message)
      wake()
      if (hooks.afterMessage !== undefined) hooks.afterMessage(message)
      if (options.failMessages === true) throw new Error('bridge refused the message')
    },
    onStatus(state, error) {
      if (error === undefined) statuses.push({ state })
      else statuses.push({ state, error })
      wake()
    },
  }
  return {
    env,
    handlers,
    requests,
    messages,
    statuses,
    warnings,
    cursors,
    pollSignals,
    hooks,
    async waitFor(predicate) {
      while (!predicate()) await new Promise<void>((resolve) => { waiters.push(resolve) })
    },
  }
}

/**
 * Start the adapter and remember its transport for teardown.
 * @param harness - adapter environment.
 * @param fields - connection field values.
 * @returns the live transport.
 */
async function connectAdapter(
  harness: Harness,
  fields: Readonly<Record<string, string>> = { token: TOKEN },
): Promise<ImTransport> {
  const transport = await telegramAdapter.connect(fields, harness.env, harness.handlers)
  transports.push(transport)
  return transport
}


/**
 * Start one connection that already received a direct message, so sending has a chat.
 * @param options - scripted settlement answers.
 * @returns the environment and its live transport.
 */
async function connectedWithChat(options: {
  readonly sendMessage?: readonly ScriptEntry[]
  readonly sendChatAction?: readonly ScriptEntry[]
} = {}): Promise<{ readonly h: Harness; readonly transport: ImTransport }> {
  const h = createHarness({
    getMe: [okResult(BOT)],
    getUpdates: [okResult([updateOf(1, {
      message_id: 101,
      chat: { id: 100, type: 'private' },
      from: { id: 7, first_name: 'Ada' },
      text: 'hello',
    })])],
    ...(options.sendMessage === undefined ? {} : { sendMessage: options.sendMessage }),
    ...(options.sendChatAction === undefined ? {} : { sendChatAction: options.sendChatAction }),
  })
  const transport = await connectAdapter(h)
  await h.waitFor(() => h.messages.length === 1)
  return { h, transport }
}

/**
 * Build one deferred whose settlement the spec controls.
 * @returns the promise and its resolver.
 */
function deferred(): { readonly promise: Promise<Response>; resolve(response: Response): void } {
  let settle: (response: Response) => void = () => undefined
  const promise = new Promise<Response>((resolve) => { settle = resolve })
  return { promise, resolve: (response) => { settle(response) } }
}

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.useRealTimers()
})

describe('check', () => {
  it('reports the account the token belongs to', async () => {
    const h = createHarness({ getMe: [okResult(BOT)] })
    await expect(telegramAdapter.check({ token: ` ${TOKEN} ` }, h.env)).resolves.toEqual({ account: '@mybot' })
    expect(h.requests[0]?.url).toBe(`${API}/bot${TOKEN}/getMe`)
    expect(h.requests[0]?.body).toEqual({})
  })

  it('asks for a token first', async () => {
    const h = createHarness()
    await expect(telegramAdapter.check({}, h.env)).rejects.toThrow('Paste the bot token first')
    await expect(telegramAdapter.check({ token: '   ' }, h.env)).rejects.toThrow('Paste the bot token first')
    expect(h.requests).toEqual([])
  })

  it('surfaces a refused token', async () => {
    const h = createHarness({ getMe: [failure(401, 'Unauthorized')] })
    await expect(telegramAdapter.check({ token: 'bad' }, h.env)).rejects.toThrow('Unauthorized')
  })

  it('rejects a getMe result without an id', async () => {
    const h = createHarness({ getMe: [okResult({ id: '42', username: 'mybot' })] })
    await expect(telegramAdapter.check({ token: TOKEN }, h.env))
      .rejects.toThrow('Telegram did not say who this token belongs to')
  })

  it('rejects a getMe result without a username', async () => {
    const h = createHarness({ getMe: [okResult({ id: 42 })] })
    await expect(telegramAdapter.check({ token: TOKEN }, h.env))
      .rejects.toThrow('Telegram did not say who this token belongs to')
  })
})

describe('connect', () => {
  it('rejects when the first getMe is refused', async () => {
    const h = createHarness({ getMe: [failure(401, 'Unauthorized')] })
    await expect(telegramAdapter.connect({ token: 'bad' }, h.env, h.handlers)).rejects.toThrow('Unauthorized')
  })

  it('rejects when the connection is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('owner left'))
    const h = createHarness({ getMe: [okResult(BOT)], signal: controller.signal })
    await expect(connectAdapter(h)).rejects.toThrow('telegram transport stopped')
    expect(h.requests).toEqual([])
  })
})

describe('polling', () => {
  it('normalizes direct and group messages and every mention form', async () => {
    const h = createHarness({
      getMe: [okResult(BOT)],
      getUpdates: [
        okResult([
          updateOf(11, {
            message_id: 101,
            chat: { id: 100, type: 'private' },
            from: { id: 7, first_name: 'Ada', last_name: 'Lovelace' },
            text: 'hello',
          }),
          updateOf(12, {
            message_id: 102,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8, first_name: 'Bob' },
            text: '@mybot ping',
            entities: [{ type: 'mention', offset: 0, length: 6 }],
          }),
          updateOf(13, {
            message_id: 103,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8, first_name: 'Bob' },
            text: '@mybot again',
          }),
          updateOf(14, {
            message_id: 104,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 9, username: 'pilot' },
            text: 'sure',
            reply_to_message: { message_id: 900, from: { id: 42, username: 'mybot', is_bot: true } },
          }),
          updateOf(15, {
            message_id: 105,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 10 },
            text: '/start@MyBot',
          }),
          updateOf(16, {
            message_id: 106,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8 },
            text: '@otherbot hi',
            entities: [{ type: 'mention', offset: 0, length: 9 }],
          }),
          updateOf(17, {
            message_id: 107,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8 },
            text: '/start@otherbot',
          }),
          updateOf(18, {
            message_id: 108,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8 },
            text: 'thanks',
            reply_to_message: { message_id: 901, from: { id: 55, username: 'otherbot', is_bot: true } },
          }),
          updateOf(19, {
            message_id: 109,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8 },
            text: 'noted',
            reply_to_message: { message_id: 902 },
          }),
          updateOf(20, {
            message_id: 110,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            from: { id: 8 },
            text: '/help',
            entities: [{ type: 'bot_command', offset: 0, length: 5 }],
          }),
          updateOf(21, {
            message_id: 111,
            chat: { id: 300, type: 'channel' },
            text: 'announcement',
          }),
          updateOf(22, {
            message_id: 112,
            chat: { id: 200, type: 'supergroup', title: 'Team' },
            photo: [{ file_id: 'photo-1' }],
          }),
          { update_id: 23, callback_query: { id: 'query-1' } },
        ]),
        okResult([]),
      ],
    })
    await connectAdapter(h)
    await h.waitFor(() => h.statuses.length >= 3)
    expect(h.messages).toEqual([
      { chatId: '100', chatKind: 'direct', senderId: '7', senderName: 'Ada Lovelace', messageId: '101', text: 'hello', mentioned: false },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: 'Bob', messageId: '102', text: 'ping', mentioned: true },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: 'Bob', messageId: '103', text: 'again', mentioned: true },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '9', senderName: '@pilot', messageId: '104', text: 'sure', mentioned: true },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '10', senderName: '10', messageId: '105', text: '/start@MyBot', mentioned: true },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: '8', messageId: '106', text: '@otherbot hi', mentioned: false },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: '8', messageId: '107', text: '/start@otherbot', mentioned: false },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: '8', messageId: '108', text: 'thanks', mentioned: false },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: '8', messageId: '109', text: 'noted', mentioned: false },
      { chatId: '200', chatKind: 'group', chatTitle: 'Team', senderId: '8', senderName: '8', messageId: '110', text: '/help', mentioned: false },
      { chatId: '300', chatKind: 'group', senderId: '', senderName: '', messageId: '111', text: 'announcement', mentioned: false },
    ])
    expect(h.cursors.get('offset')).toBe('24')
    const polls = h.requests.filter(request => request.method === 'getUpdates')
    expect(polls[0]?.body).toEqual({ offset: 0, timeout: 50, allowed_updates: ['message', 'callback_query'] })
    expect(polls[1]?.body).toMatchObject({ offset: 24 })
    expect(h.statuses[0]).toEqual({ state: 'ready' })
  })

  it('reconnects after a transient poll failure', async () => {
    vi.useFakeTimers()
    const h = createHarness({
      getMe: [okResult(BOT)],
      getUpdates: [failure(502, 'Bad Gateway'), okResult([])],
    })
    await connectAdapter(h)
    await h.waitFor(() => h.statuses.some(status => status.state === 'reconnecting'))
    expect(h.statuses.find(status => status.state === 'reconnecting')?.error).toContain('Bad Gateway')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await h.waitFor(() => h.statuses.filter(status => status.state === 'ready').length >= 2)
    expect(h.requests.filter(request => request.method === 'getUpdates').length).toBeGreaterThanOrEqual(2)
  })

  it('stops polling on a permanent refusal', async () => {
    const h = createHarness({ getMe: [okResult(BOT)], getUpdates: [failure(401, 'Unauthorized')] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.warnings.length > 0)
    expect(h.warnings[0]).toContain('Unauthorized')
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(false)
    await transport.stop()
  })

  it('stops polling when another program owns the bot', async () => {
    const h = createHarness({
      getMe: [okResult(BOT)],
      getUpdates: [failure(409, 'Conflict: terminated by other getUpdates request')],
    })
    await connectAdapter(h)
    await h.waitFor(() => h.warnings.length > 0)
    expect(h.warnings[0]).toContain('Conflict')
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(false)
  })

  it('swallows a failed inbound handler and keeps polling', async () => {
    const update = (updateId: number, text: string): Record<string, unknown> => updateOf(updateId, {
      message_id: updateId,
      chat: { id: 100, type: 'private' },
      from: { id: 7, first_name: 'Ada' },
      text,
    })
    const h = createHarness({
      getMe: [okResult(BOT)],
      getUpdates: [okResult([update(1, 'one')]), okResult([update(2, 'two')])],
      failMessages: true,
    })
    await connectAdapter(h)
    await h.waitFor(() => h.messages.length >= 2)
    await h.waitFor(() => h.warnings.length >= 2)
    expect(h.messages.map(message => message.text)).toEqual(['one', 'two'])
    expect(h.warnings[0]).toContain('was not delivered')
    expect(h.cursors.get('offset')).toBe('3')
  })

  it('stops a pending long poll', async () => {
    const h = createHarness({ getMe: [okResult(BOT)] })
    const transport = await connectAdapter(h)
    await h.waitFor(() => h.pollSignals.length > 0)
    expect(h.pollSignals[0]?.aborted).toBe(false)
    await transport.stop()
    expect(h.pollSignals[0]?.aborted).toBe(true)
    expect(h.statuses.some(status => status.state === 'reconnecting')).toBe(false)
  })

  it('stops polling when the connection aborts', async () => {
    const controller = new AbortController()
    const h = createHarness({ getMe: [okResult(BOT)], signal: controller.signal })
    await connectAdapter(h)
    await h.waitFor(() => h.pollSignals.length > 0)
    controller.abort(new Error('owner left'))
    expect(h.pollSignals[0]?.aborted).toBe(true)
  })

  it('leaves the poll loop between polls after a stop', async () => {
    const firstPoll = deferred()
    const h = createHarness({ getMe: [okResult(BOT)], getUpdates: [firstPoll.promise] })
    const transport = await connectAdapter(h)
    h.hooks.afterMessage = () => { void transport.stop() }
    firstPoll.resolve(okResult([updateOf(1, {
      message_id: 101,
      chat: { id: 100, type: 'private' },
      from: { id: 7, first_name: 'Ada' },
      text: 'hello',
    })]))
    await h.waitFor(() => h.statuses.filter(status => status.state === 'ready').length >= 2)
    expect(h.requests.filter(request => request.method === 'getUpdates')).toHaveLength(1)
    expect(h.messages).toHaveLength(1)
  })
})

describe('sending', () => {
  it('sends long Markdown as several HTML chunks', async () => {
    const { h, transport } = await connectedWithChat({
      sendMessage: [okResult({ message_id: 51 }), okResult({ message_id: 52 })],
    })
    await expect(transport.send('**bold** item\n'.repeat(300))).resolves.toEqual({ messageId: '52' })
    const sent = h.requests.filter(request => request.method === 'sendMessage')
    expect(sent).toHaveLength(2)
    expect(sent[0]?.body).toMatchObject({ chat_id: '100', parse_mode: 'HTML' })
    expect(sent[1]?.body).toMatchObject({ chat_id: '100', parse_mode: 'HTML' })
    expect(sent[0]?.body.text).toEqual(expect.stringContaining('<b>bold</b> item'))
  })

  it('sends nothing for empty text', async () => {
    const { h, transport } = await connectedWithChat()
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(h.requests.some(request => request.method === 'sendMessage')).toBe(false)
  })

  it('refuses to send before any chat wrote', async () => {
    const h = createHarness({ getMe: [okResult(BOT)] })
    const transport = await connectAdapter(h)
    await expect(transport.send('hello')).rejects.toThrow('Telegram has no chat to answer yet')
  })

  it('resends a chunk as plain text when Telegram cannot parse its entities', async () => {
    const { h, transport } = await connectedWithChat({
      sendMessage: [
        failure(400, "Bad Request: can't parse entities: Unsupported start tag"),
        okResult({ message_id: 61 }),
      ],
    })
    await expect(transport.send('**broken**')).resolves.toEqual({ messageId: '61' })
    const sent = h.requests.filter(request => request.method === 'sendMessage')
    expect(sent).toHaveLength(2)
    expect(sent[1]?.body).toEqual({ chat_id: '100', text: 'broken' })
  })

  it('retries a chunk on a transient failure', async () => {
    vi.useFakeTimers()
    const { h, transport } = await connectedWithChat({
      sendMessage: [failure(500, 'Internal Server Error'), okResult({ message_id: 71 })],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(sending).resolves.toEqual({ messageId: '71' })
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(2)
  })

  it('gives up after the fourth attempt', async () => {
    vi.useFakeTimers()
    const { h, transport } = await connectedWithChat({
      sendMessage: [
        failure(500, 'Internal Server Error'),
        failure(500, 'Internal Server Error'),
        failure(500, 'Internal Server Error'),
        failure(500, 'Internal Server Error'),
      ],
    })
    const sending = transport.send('hello')
    const rejected = expect(sending).rejects.toThrow('Internal Server Error')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejected
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(4)
  })

  it('does not retry a permanent refusal', async () => {
    const { h, transport } = await connectedWithChat({
      sendMessage: [failure(400, 'Bad Request: chat not found')],
    })
    await expect(transport.send('hello')).rejects.toBeInstanceOf(PermanentSendError)
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(1)
  })

  it('waits out a rate-limit refusal', async () => {
    vi.useFakeTimers()
    const { h, transport } = await connectedWithChat({
      sendMessage: [
        failure(429, 'Too Many Requests', { parameters: { retry_after: 2 } }),
        okResult({ message_id: 81 }),
      ],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(sending).resolves.toEqual({ messageId: '81' })
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(2)
  })

  it('caps a long rate-limit wait', async () => {
    vi.useFakeTimers()
    const { h, transport } = await connectedWithChat({
      sendMessage: [
        failure(429, 'Too Many Requests', { parameters: { retry_after: 120 } }),
        okResult({ message_id: 82 }),
      ],
    })
    const sending = transport.send('hello')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(h.requests.filter(request => request.method === 'sendMessage')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(sending).resolves.toEqual({ messageId: '82' })
  })

  it('cancels a rate-limit wait on stop', async () => {
    vi.useFakeTimers()
    const { transport } = await connectedWithChat({
      sendMessage: [failure(429, 'Too Many Requests', { parameters: { retry_after: 5 } })],
    })
    const sending = transport.send('hello')
    const rejected = expect(sending).rejects.toThrow('telegram transport stopped')
    await vi.advanceTimersByTimeAsync(0)
    await transport.stop()
    await rejected
  })
})

describe('typing', () => {
  it('reports a typing indicator to the last chat', async () => {
    const { h, transport } = await connectedWithChat({ sendChatAction: [okResult(true)] })
    await expect(transport.typing!()).resolves.toBeUndefined()
    expect(h.requests.filter(request => request.method === 'sendChatAction')[0]?.body)
      .toEqual({ chat_id: '100', action: 'typing' })
  })

  it('ignores a refused typing indicator', async () => {
    const { transport } = await connectedWithChat({ sendChatAction: [failure(400, 'Bad Request: chat not found')] })
    await expect(transport.typing!()).resolves.toBeUndefined()
  })

  it('ignores typing before any chat wrote', async () => {
    const h = createHarness({ getMe: [okResult(BOT)] })
    const transport = await connectAdapter(h)
    await expect(transport.typing!()).resolves.toBeUndefined()
  })
})

describe('stopping', () => {
  it('is idempotent and refuses later sends', async () => {
    const { transport } = await connectedWithChat()
    await transport.stop()
    await transport.stop()
    await expect(transport.send('hello')).rejects.toThrow('telegram transport stopped')
    await expect(transport.typing!()).resolves.toBeUndefined()
  })
})

describe('retry policy', () => {
  it('exposes a growing clamped delay table', () => {
    expect(RETRY_DELAYS_MS).toEqual([250, 500, 1_000, 2_000, 5_000, 15_000, 30_000])
    expect(retryDelay(0)).toBe(250)
    expect(retryDelay(-3)).toBe(250)
    expect(retryDelay(2)).toBe(1_000)
    expect(retryDelay(99)).toBe(30_000)
  })

  it('marks a permanent refusal as permanent', () => {
    const error = new PermanentSendError('the token was rejected')
    expect(error.name).toBe('PermanentSendError')
    expect(error.message).toBe('the token was rejected')
  })

  it('waits without holding the process open', async () => {
    vi.useFakeTimers()
    let settled = false
    const waiting = retryWait(100).then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(100)
    await waiting
    expect(settled).toBe(true)
  })

  it('retries a transient failure without a connection signal', async () => {
    vi.useFakeTimers()
    const operation = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('flaky'))
      .mockResolvedValueOnce('done')
    const result = withRetry(operation)
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await expect(result).resolves.toBe('done')
    expect(operation).toHaveBeenCalledTimes(2)
  })

  it('gives up after the fourth failure without a connection signal', async () => {
    vi.useFakeTimers()
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(new Error('down'))
    const result = withRetry(operation)
    const rejected = expect(result).rejects.toThrow('down')
    await vi.advanceTimersByTimeAsync(FIRST_DELAY)
    await vi.advanceTimersByTimeAsync(500)
    await vi.advanceTimersByTimeAsync(1_000)
    await rejected
    expect(operation).toHaveBeenCalledTimes(4)
  })

  it('rethrows a permanent refusal without waiting', async () => {
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(new PermanentSendError('refused'))
    await expect(withRetry(operation)).rejects.toBeInstanceOf(PermanentSendError)
    expect(operation).toHaveBeenCalledTimes(1)
  })

  it('stops waiting when the connection aborts', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(new Error('flaky'))
    const result = withRetry(operation, controller.signal)
    const rejected = expect(result).rejects.toThrow('owner left')
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('owner left'))
    await rejected
    expect(operation).toHaveBeenCalledTimes(1)
  })

  it('refuses to start when the connection already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already gone'))
    const operation = vi.fn<() => Promise<string>>()
    await expect(withRetry(operation, controller.signal)).rejects.toThrow('already gone')
    expect(operation).not.toHaveBeenCalled()
  })
})
