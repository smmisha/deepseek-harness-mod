/**
 * WeCom adapter behavior: the subscription credential check, the socket
 * lifecycle (subscribe, ready, ping, reconnect, stop), inbound callback
 * normalization, and outbound replies through the callback request id or
 * `aibot_send_msg`. The `ws` module is replaced with the scripted socket in
 * `wecom-socket.ts`, so every frame and socket event is deterministic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import { wecomAdapter } from '../src/wecom.ts'
import { WecomFakeSocket } from './wecom-socket.ts'

vi.mock('ws', async () => {
  const { WecomFakeSocket: Fake } = await import('./wecom-socket.ts')
  return { default: Fake }
})

/** Bot id every spec submits. */
const BOT_ID = 'bot-test'
/** Secret every spec submits. */
const SECRET = 'secret-test'
/** Connection fields every spec submits. */
const FIELDS: Readonly<Record<string, string>> = { botId: BOT_ID, secret: SECRET }
/** Gateway endpoint the adapter must open. */
const WSS = 'wss://openws.work.weixin.qq.com'
/** How long the credential check waits for the subscription answer, in milliseconds. */
const CHECK_TIMEOUT = 10_000
/** How long one send waits for its answer, in milliseconds. */
const SEND_TIMEOUT = 15_000
/** How often the adapter pings an open socket, in milliseconds. */
const PING = 30_000
/** Wait before the adapter reconnects a dropped socket, in milliseconds. */
const RECONNECT = 2_000

/** One status the adapter reported. */
interface RecordedStatus {
  /** Connection lifecycle state. */
  readonly state: 'ready' | 'reconnecting'
  /** Failure text reported with a reconnect. */
  readonly error?: string
}

/** One outbound frame the adapter wrote, parsed for assertions. */
interface SentFrame {
  /** Command name. */
  readonly cmd?: string
  /** Request headers. */
  readonly headers?: { readonly req_id?: string }
  /** Command payload. */
  readonly body?: {
    /** Outbound message kind. */
    readonly msgtype?: string
    /** Markdown body. */
    readonly markdown?: { readonly content?: string }
    /** Direct-chat recipient. */
    readonly userid?: string
    /** Group recipient. */
    readonly chatid?: string
    /** Subscription secret. */
    readonly secret?: string
    /** Subscription bot id. */
    readonly bot_id?: string
  }
}

/** One test adapter environment plus the observations the specs assert on. */
interface Harness {
  /** Adapter environment. */
  readonly env: ImAdapterEnv
  /** Inbound and status callbacks. */
  readonly handlers: ImAdapterHandlers
  /** Messages the adapter delivered. */
  readonly messages: ImInboundMessage[]
  /** Statuses the adapter reported. */
  readonly statuses: RecordedStatus[]
  /** Warnings the adapter logged. */
  readonly warnings: string[]
  /** Let every pending promise chain settle without advancing the clock. */
  settle(): Promise<void>
}

/**
 * Build one adapter environment and its recording handlers.
 * @param options - connection signal and a failure the bridge raises on delivery.
 * @returns the environment, handlers, and observations.
 */
function createHarness(options: { readonly signal?: AbortSignal; readonly throwOnDelivery?: unknown } = {}): Harness {
  const messages: ImInboundMessage[] = []
  const statuses: RecordedStatus[] = []
  const warnings: string[] = []
  const env: ImAdapterEnv = {
    fetch: () => Promise.reject(new Error('the WeCom adapter never calls fetch')),
    logger: { warn: (message) => { warnings.push(message) } },
    state: { get: () => undefined, set: () => Promise.resolve() },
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
    messages,
    statuses,
    warnings,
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
  const transport = await wecomAdapter.connect(fields, h.env, h.handlers)
  transports.push(transport)
  return transport
}

/**
 * Read the socket the adapter opened last.
 * @returns the fake socket.
 */
function latestSocket(): WecomFakeSocket {
  const socket = WecomFakeSocket.instances.at(-1)
  if (socket === undefined) throw new Error('the adapter never opened a socket')
  return socket
}

/**
 * Parse every frame the adapter wrote.
 * @param socket - the socket the adapter sent on.
 * @returns the frames in send order.
 */
function framesOf(socket: WecomFakeSocket): SentFrame[] {
  return socket.sent.map(raw => JSON.parse(raw) as SentFrame)
}

/**
 * Parse the frame the adapter wrote last.
 * @param socket - the socket the adapter sent on.
 * @returns the last frame.
 */
function latestFrame(socket: WecomFakeSocket): SentFrame {
  const frame = framesOf(socket).at(-1)
  if (frame === undefined) throw new Error('the adapter wrote no frame')
  return frame
}

/**
 * Answer the frame the adapter wrote last with `errcode: 0`.
 * @param socket - the socket the adapter sent on.
 * @param body - answer body; omitted when WeCom answers without one.
 */
function answerLatest(socket: WecomFakeSocket, body?: Record<string, unknown>): void {
  const frame = latestFrame(socket)
  socket.receive({
    errcode: 0,
    errmsg: 'ok',
    headers: frame.headers,
    ...(body === undefined ? {} : { body }),
  })
}

/**
 * Start one connection whose socket subscribed and became ready.
 * @param options - connection signal and a failure the bridge raises on delivery.
 * @returns the environment, the live transport, and its socket.
 */
async function connected(
  options: { readonly signal?: AbortSignal; readonly throwOnDelivery?: unknown } = {},
): Promise<{ readonly h: Harness; readonly transport: ImTransport; readonly socket: WecomFakeSocket }> {
  const h = createHarness(options)
  const transport = await connect(h)
  const socket = latestSocket()
  socket.open()
  answerLatest(socket)
  await h.settle()
  return { h, transport, socket }
}

/**
 * Push one inbound callback to the adapter.
 * @param socket - the open socket.
 * @param body - callback payload.
 * @param reqId - callback request id; omitted to simulate a frame without headers.
 */
function callback(socket: WecomFakeSocket, body: Record<string, unknown>, reqId?: string): void {
  socket.receive({
    cmd: 'aibot_msg_callback',
    ...(reqId === undefined ? {} : { headers: { req_id: reqId } }),
    body,
  })
}

/**
 * Push one direct text callback from `U1`.
 * @param socket - the open socket.
 * @param content - message words.
 * @param reqId - callback request id, when the frame carries one.
 */
function directText(socket: WecomFakeSocket, content: string, reqId?: string): void {
  callback(socket, { msgid: 'm1', chattype: 'single', text: { content }, from: { userid: 'U1', name: 'Ada' } }, reqId)
}

beforeEach(() => {
  vi.useFakeTimers()
  WecomFakeSocket.reset()
})

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.stop()
  vi.useRealTimers()
})

describe('check', () => {
  it('reports the account the subscription belongs to', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    expect(socket.url).toBe(WSS)
    socket.open()
    expect(framesOf(socket)).toEqual([{
      cmd: 'aibot_subscribe',
      headers: { req_id: 'check-1' },
      body: { secret: SECRET, bot_id: BOT_ID },
    }])
    socket.receive({ errcode: 0, errmsg: 'ok', headers: { req_id: 'check-1' } })
    await expect(checking).resolves.toEqual({ account: BOT_ID })
    expect(socket.terminated).toBe(true)
  })

  it('surfaces a refused subscription', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    socket.open()
    socket.receive({ errcode: 40001, errmsg: 'invalid bot id', headers: { req_id: 'check-1' } })
    await expect(checking).rejects.toThrow('invalid bot id')
    expect(socket.terminated).toBe(true)
  })

  it('names the business code when a refusal carries no text', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    socket.open()
    socket.receive({ errcode: 40002 })
    await expect(checking).rejects.toThrow('WeCom answered 40002')
  })

  it('ignores frames that are not answers', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    socket.open()
    socket.raw('not JSON at all')
    socket.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'cb-1' }, body: {} })
    socket.receive({ errcode: 0, errmsg: 'ok', headers: { req_id: 'check-1' } })
    await expect(checking).resolves.toEqual({ account: BOT_ID })
  })

  it('rejects when the socket fails', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    socket.fail('boom')
    await expect(checking).rejects.toThrow('WeCom could not connect: boom')
    expect(socket.terminated).toBe(true)
  })

  it('rejects when the socket closes first', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    socket.close(1006)
    await expect(checking).rejects.toThrow('WeCom closed the socket before confirming the subscription')
    expect(socket.terminated).toBe(true)
  })

  it('rejects when the socket cannot be created', async () => {
    WecomFakeSocket.failure = new Error('endpoint refused')
    const h = createHarness()
    await expect(wecomAdapter.check(FIELDS, h.env)).rejects.toThrow('WeCom could not open a socket: endpoint refused')
    expect(WecomFakeSocket.instances).toEqual([])
  })

  it('asks for both credentials first', async () => {
    const h = createHarness()
    await expect(wecomAdapter.check({}, h.env)).rejects.toThrow('Paste the bot id first')
    await expect(wecomAdapter.check({ botId: BOT_ID }, h.env)).rejects.toThrow('Paste the secret first')
    expect(WecomFakeSocket.instances).toEqual([])
  })

  it('times out after ten seconds', async () => {
    const h = createHarness()
    const checking = wecomAdapter.check(FIELDS, h.env)
    const socket = latestSocket()
    const rejection = expect(checking).rejects.toThrow('WeCom did not answer the subscription')
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT)
    await rejection
    expect(socket.terminated).toBe(true)
  })
})

describe('connect', () => {
  it('subscribes on open and reports readiness', async () => {
    const h = createHarness()
    const transport = await connect(h)
    const socket = latestSocket()
    expect(socket.url).toBe(WSS)
    expect(h.statuses).toEqual([])
    socket.open()
    expect(framesOf(socket)).toEqual([{
      cmd: 'aibot_subscribe',
      headers: { req_id: 'r1' },
      body: { secret: SECRET, bot_id: BOT_ID },
    }])
    socket.receive({ errcode: 0, errmsg: 'ok', headers: { req_id: 'r1' } })
    expect(h.statuses).toEqual([{ state: 'ready' }])
    expect(Object.keys(transport)).toEqual(['send', 'stop'])
  })

  it('reports a refused subscription and keeps the socket', async () => {
    const h = createHarness()
    await connect(h)
    const socket = latestSocket()
    socket.open()
    socket.receive({ errcode: 40001, errmsg: 'invalid bot id', headers: { req_id: 'r1' } })
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'invalid bot id' }])
    expect(h.warnings).toEqual(['wecom refused a command: invalid bot id'])
  })

  it('reports a refusal that names no text and no request', async () => {
    const h = createHarness()
    await connect(h)
    const socket = latestSocket()
    socket.open()
    socket.receive({ errcode: 500 })
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'WeCom answered 500' }])
    expect(h.warnings).toEqual(['wecom refused a command: WeCom answered 500'])
  })

  it('subscribes with empty credentials it was not given', async () => {
    const h = createHarness()
    await connect(h, {})
    const socket = latestSocket()
    socket.open()
    expect(latestFrame(socket).body).toEqual({ secret: '', bot_id: '' })
  })

  it('reports readiness for an answer without a request id', async () => {
    const h = createHarness()
    await connect(h)
    const socket = latestSocket()
    socket.open()
    socket.receive({ errcode: 0, errmsg: 'ok' })
    expect(h.statuses).toEqual([{ state: 'ready' }])
  })

  it('ignores frames this adapter does not handle', async () => {
    const h = createHarness()
    await connect(h)
    const socket = latestSocket()
    socket.open()
    socket.raw('not JSON at all')
    socket.emit('message', [Buffer.from('still not '), Buffer.from('JSON')])
    socket.emit('message', Uint8Array.from([110, 111]).buffer)
    socket.receive({ cmd: 'aibot_event_callback', headers: { req_id: 'e1' }, body: { event: { event_type: 'template_card_event' } } })
    socket.receive({ cmd: 'unknown_command' })
    socket.receive({ errcode: 0, errmsg: 'ok', headers: { req_id: 'r1' } })
    expect(h.messages).toEqual([])
    expect(h.statuses).toEqual([{ state: 'ready' }])
    expect(framesOf(socket)).toHaveLength(1)
  })

  it('reports a socket failure and reconnects when it closes', async () => {
    const { h, socket } = await connected()
    socket.fail(new Error('connection reset'))
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeCom socket failed: connection reset' })
    socket.close(1006)
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'WeCom closed the socket' })
    await vi.advanceTimersByTimeAsync(RECONNECT)
    expect(WecomFakeSocket.instances).toHaveLength(2)
    expect(latestSocket().url).toBe(WSS)
  })

  it('reports a socket it cannot create and retries', async () => {
    WecomFakeSocket.failure = new Error('endpoint refused')
    const h = createHarness()
    await connect(h)
    expect(h.statuses).toEqual([{ state: 'reconnecting', error: 'WeCom could not open a socket: endpoint refused' }])
    await vi.advanceTimersByTimeAsync(RECONNECT)
    const socket = latestSocket()
    socket.open()
    expect(latestFrame(socket).cmd).toBe('aibot_subscribe')
  })

  it('pings every thirty seconds while the socket is open', async () => {
    const { h, socket } = await connected()
    await vi.advanceTimersByTimeAsync(PING)
    expect(latestFrame(socket)).toMatchObject({ cmd: 'ping', headers: { req_id: 'r2' } })
    socket.receive({ errcode: 0, errmsg: 'ok', headers: { req_id: 'r2' } })
    expect(h.statuses.at(-1)).toEqual({ state: 'ready' })
    socket.readyState = 3
    await vi.advanceTimersByTimeAsync(PING)
    expect(framesOf(socket).filter(frame => frame.cmd === 'ping')).toHaveLength(1)
  })

  it('stops the socket, its timers, and a pending send', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const sending = transport.send('first')
    const rejection = expect(sending).rejects.toThrow('wecom transport stopped')
    await transport.stop()
    await transport.stop()
    await rejection
    expect(socket.closed).toEqual([1000])
    await vi.advanceTimersByTimeAsync(PING * 4)
    expect(WecomFakeSocket.instances).toHaveLength(1)
    expect(framesOf(socket).filter(frame => frame.cmd === 'ping')).toEqual([])
  })

  it('clears a scheduled reconnect on stop', async () => {
    const { transport, socket } = await connected()
    socket.close(1006)
    await transport.stop()
    await vi.advanceTimersByTimeAsync(RECONNECT * 2)
    expect(WecomFakeSocket.instances).toHaveLength(1)
  })

  it('ignores socket events after it stopped', async () => {
    const { h, transport, socket } = await connected()
    await transport.stop()
    socket.open()
    directText(socket, 'late', 'late-1')
    socket.fail(new Error('late failure'))
    socket.emit('close')
    await h.settle()
    expect(h.messages).toEqual([])
    expect(h.statuses).toEqual([{ state: 'ready' }])
    await vi.advanceTimersByTimeAsync(RECONNECT)
    expect(WecomFakeSocket.instances).toHaveLength(1)
  })

  it('stops when the connection signal aborts', async () => {
    const controller = new AbortController()
    const { transport, socket } = await connected({ signal: controller.signal })
    controller.abort(new Error('owner left'))
    expect(socket.closed).toEqual([1000])
    await expect(transport.send('hello')).rejects.toThrow('wecom transport stopped')
    await vi.advanceTimersByTimeAsync(RECONNECT * 2)
    expect(WecomFakeSocket.instances).toHaveLength(1)
  })

  it('returns an already stopped transport when the signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const h = createHarness({ signal: controller.signal })
    const transport = await connect(h)
    await vi.advanceTimersByTimeAsync(RECONNECT * 2)
    expect(WecomFakeSocket.instances).toEqual([])
    await expect(transport.send('hello')).rejects.toThrow('wecom transport stopped')
  })
})

describe('inbound messages', () => {
  it('normalizes a direct message', async () => {
    const { h, socket } = await connected()
    directText(socket, ' hello ', 'cb-1')
    await h.settle()
    expect(h.messages).toEqual([{
      chatId: 'U1',
      chatKind: 'direct',
      senderId: 'U1',
      senderName: 'Ada',
      messageId: 'm1',
      text: 'hello',
      mentioned: false,
    }])
  })

  it('normalizes group messages and their mention flag', async () => {
    const { h, socket } = await connected()
    callback(socket, {
      msgid: 'g1', chattype: 'group', chatid: 'G1', mention_robot: true,
      text: { content: 'ping' }, from: { userid: 'U2' },
    }, 'cb-1')
    callback(socket, {
      chattype: 'group', chatid: 'G1', mention_robot: false,
      text: { content: 'chatter' }, from: { userid: 'U3' },
    }, 'cb-2')
    await h.settle()
    expect(h.messages).toEqual([
      { chatId: 'G1', chatKind: 'group', senderId: 'U2', senderName: 'U2', messageId: 'g1', text: 'ping', mentioned: true },
      { chatId: 'G1', chatKind: 'group', senderId: 'U3', senderName: 'U3', messageId: '', text: 'chatter', mentioned: false },
    ])
  })

  it('delivers a voice transcription', async () => {
    const { h, socket } = await connected()
    callback(socket, { chattype: 'single', voice: { content: 'transcribed words' }, from: { userid: 'U1' } }, 'cb-1')
    callback(socket, { chattype: 'single', text: {}, voice: { content: 'second words' }, from: { userid: 'U1' } }, 'cb-2')
    await h.settle()
    expect(h.messages.map(message => message.text)).toEqual(['transcribed words', 'second words'])
  })

  it('joins the text items of a mixed message', async () => {
    const { h, socket } = await connected()
    callback(socket, {
      chattype: 'single',
      text: { content: 'caption' },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: 'item one' } },
          { msgtype: 'image', image: { url: 'https://example.test/a.png' } },
          { msgtype: 'text' },
          { msgtype: 'text', text: { content: '   ' } },
        ],
      },
      from: { userid: 'U1' },
    }, 'cb-1')
    await h.settle()
    expect(h.messages[0]?.text).toBe('caption\nitem one')
  })

  it('joins mixed items when the message carries no text of its own', async () => {
    const { h, socket } = await connected()
    callback(socket, {
      chattype: 'single',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: 'one' } }, { msgtype: 'text', text: { content: 'two' } }] },
      from: { userid: 'U1' },
    }, 'cb-1')
    await h.settle()
    expect(h.messages[0]?.text).toBe('one\ntwo')
  })

  it('delivers a message whose mixed payload has no items', async () => {
    const { h, socket } = await connected()
    callback(socket, { chattype: 'single', text: { content: 'plain' }, mixed: {}, from: { userid: 'U1' } }, 'cb-1')
    await h.settle()
    expect(h.messages[0]?.text).toBe('plain')
  })

  it('drops messages that carry no words but records their reply request', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question', 'cb-first')
    await h.settle()
    callback(socket, {
      chattype: 'single', msgtype: 'image', image: { url: 'https://example.test/a.png' }, from: { userid: 'U1' },
    }, 'cb-image')
    callback(socket, { chattype: 'single', mixed: { msg_item: [{ msgtype: 'image' }] }, from: { userid: 'U1' } }, 'cb-mixed')
    await h.settle()
    expect(h.messages.map(message => message.text)).toEqual(['question'])
    await transport.send('answer')
    expect(latestFrame(socket)).toMatchObject({ cmd: 'aibot_respond_msg', headers: { req_id: 'cb-mixed' } })
  })

  it('ignores callbacks that name no chat, sender, or payload', async () => {
    const { h, socket } = await connected()
    callback(socket, { chattype: 'single', text: { content: 'no sender' } }, 'cb-1')
    callback(socket, { chattype: 'group', text: { content: 'no chat id' }, from: { userid: 'U1' } }, 'cb-2')
    callback(socket, { chattype: 'group', chatid: 'G1', text: { content: 'no sender' } }, 'cb-3')
    socket.receive({ cmd: 'aibot_msg_callback', headers: { req_id: 'cb-4' } })
    callback(socket, { chattype: 'single', text: { content: 'no headers' }, from: { userid: 'U1' } })
    await h.settle()
    expect(h.messages.map(message => message.text)).toEqual(['no headers'])
  })

  it('keeps handling callbacks when delivery fails', async () => {
    const { h, socket } = await connected({ throwOnDelivery: 'the bridge refused the message' })
    directText(socket, 'first', 'cb-1')
    directText(socket, 'second', 'cb-2')
    await h.settle()
    expect(h.messages).toHaveLength(2)
    expect(h.warnings).toEqual([
      'wecom message was not delivered: the bridge refused the message',
      'wecom message was not delivered: the bridge refused the message',
    ])
  })
})

describe('sending', () => {
  it('answers through the callback request id', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question', 'cb-1')
    await h.settle()
    await expect(transport.send('**answer**')).resolves.toEqual({})
    expect(framesOf(socket).filter(frame => frame.cmd === 'aibot_respond_msg')).toEqual([{
      cmd: 'aibot_respond_msg',
      headers: { req_id: 'cb-1' },
      body: { msgtype: 'markdown', markdown: { content: '**answer**' } },
    }])
    expect(framesOf(socket).filter(frame => frame.cmd === 'aibot_send_msg')).toEqual([])
  })

  it('sends a direct reply through aibot_send_msg and returns its message id', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const sending = transport.send('answer')
    const request = latestFrame(socket)
    expect(request).toEqual({
      cmd: 'aibot_send_msg',
      headers: { req_id: 'r2' },
      body: { msgtype: 'markdown', markdown: { content: 'answer' }, userid: 'U1' },
    })
    socket.receive({ errcode: 0, errmsg: 'ok', headers: request.headers, body: { msgid: 'w1' } })
    await expect(sending).resolves.toEqual({ messageId: 'w1' })
  })

  it('sends a group reply through aibot_send_msg with the chat id', async () => {
    const { h, transport, socket } = await connected()
    callback(socket, { chattype: 'group', chatid: 'G1', text: { content: 'question' }, from: { userid: 'U2' } })
    await h.settle()
    const sending = transport.send('answer')
    const request = latestFrame(socket)
    expect(request.body).toEqual({ msgtype: 'markdown', markdown: { content: 'answer' }, chatid: 'G1' })
    socket.receive({ errcode: 0, errmsg: 'ok', headers: request.headers, body: { msgid: 'w2' } })
    await expect(sending).resolves.toEqual({ messageId: 'w2' })
  })

  it('reuses the newest callback request id for later replies', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'first question', 'cb-1')
    await h.settle()
    await transport.send('first answer')
    directText(socket, 'second question', 'cb-2')
    await h.settle()
    await transport.send('second answer')
    expect(framesOf(socket).filter(frame => frame.cmd === 'aibot_respond_msg').map(frame => frame.headers?.req_id))
      .toEqual(['cb-1', 'cb-2'])
  })

  it('answers a later chunk through the callback that arrived meanwhile', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const sending = transport.send('word '.repeat(900))
    const request = latestFrame(socket)
    expect(request.cmd).toBe('aibot_send_msg')
    directText(socket, 'follow-up', 'cb-new')
    await h.settle()
    socket.receive({ errcode: 0, errmsg: 'ok', headers: request.headers, body: { msgid: 'w1' } })
    await expect(sending).resolves.toEqual({})
    const responses = framesOf(socket).filter(frame => frame.cmd === 'aibot_respond_msg')
    expect(responses.map(frame => frame.headers?.req_id)).toEqual(['cb-new'])
  })

  it('splits an answer over the four thousand character limit', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question', 'cb-1')
    await h.settle()
    await expect(transport.send('word '.repeat(900))).resolves.toEqual({})
    const responses = framesOf(socket).filter(frame => frame.cmd === 'aibot_respond_msg')
    expect(responses).toHaveLength(2)
    for (const response of responses) {
      expect(Array.from(response.body?.markdown?.content ?? '').length).toBeLessThanOrEqual(4000)
    }
    expect(responses.map(response => response.body?.markdown?.content).join('')).toContain('word word')
  })

  it('reports no message id when a send answer names none', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const first = transport.send('one')
    answerLatest(socket, {})
    await expect(first).resolves.toEqual({})
    const second = transport.send('two')
    answerLatest(socket)
    await expect(second).resolves.toEqual({})
  })

  it('rejects a send WeCom never answers', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const sending = transport.send('hello')
    const rejection = expect(sending).rejects.toThrow('WeCom did not answer the send')
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT)
    await rejection
  })

  it('rejects a refused send with its failure text', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question')
    await h.settle()
    const sending = transport.send('hello')
    const request = latestFrame(socket)
    const rejection = expect(sending).rejects.toThrow('bot has no permission')
    socket.receive({ errcode: 60020, errmsg: 'bot has no permission', headers: request.headers })
    await rejection
    expect(h.warnings).toContain('wecom refused a command: bot has no permission')
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', error: 'bot has no permission' })
  })

  it('refuses to send before a chat wrote', async () => {
    const { transport } = await connected()
    await expect(transport.send('hello')).rejects.toThrow('WeCom has no chat to answer yet')
  })

  it('refuses to send while the socket is down', async () => {
    const first = await connected()
    directText(first.socket, 'question', 'cb-1')
    await first.h.settle()
    first.socket.close(1006)
    await expect(first.transport.send('hello')).rejects.toThrow('WeCom is not connected')
    const second = await connected()
    directText(second.socket, 'question', 'cb-1')
    await second.h.settle()
    second.socket.readyState = 3
    await expect(second.transport.send('hello')).rejects.toThrow('WeCom is not connected')
  })

  it('sends nothing for empty text', async () => {
    const { h, transport, socket } = await connected()
    directText(socket, 'question', 'cb-1')
    await h.settle()
    await expect(transport.send('   ')).resolves.toEqual({})
    expect(framesOf(socket).filter(frame => frame.cmd === 'aibot_respond_msg')).toEqual([])
  })
})
