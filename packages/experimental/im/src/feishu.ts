/**
 * Feishu / Lark adapter: a tenant access token, one long connection over the
 * pbbp2 protobuf WebSocket protocol, and chunked text replies through the
 * OpenAPI. A `p2p` message is direct; a group message counts when a mention
 * carries the bot's open id or the first mention key. The frame codec below
 * implements only the pbbp2 frame shape, ported from
 * `@larksuiteoapi/node-sdk` (MIT).
 * @module @deepseek-ai/dsh-im/feishu
 */

import { chunkMarkdown } from './format.ts'
import { PermanentSendError, retryDelay, retryWait, withRetry } from './retry.ts'
import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImSendResult, ImTransport } from './types.ts'

/** Feishu OpenAPI origin; every call appends its path. */
const FEISHU_ORIGIN = 'https://open.feishu.cn'
/** Lark OpenAPI origin, used when the connection names the `lark` domain. */
const LARK_ORIGIN = 'https://open.larksuite.com'
/** Feishu's per-message text limit, in characters. */
const TEXT_LIMIT = 4000
/** Ping interval used when the endpoint names none, in milliseconds. */
const PING_FALLBACK_MS = 90_000
/** How long one sent ping waits for any inbound frame before the socket is replaced, in milliseconds. */
const HEARTBEAT_TIMEOUT_MS = 30_000
/** Shortest ping interval the adapter honors, in milliseconds. */
const MIN_PING_MS = 1_000
/** Longest interval a Node timer accepts, in milliseconds. */
const MAX_TIMER_MS = 2_147_483_647
/** Seconds a token lives when Feishu reports no lifetime. */
const DEFAULT_TOKEN_TTL_S = 7200
/** Seconds before a token's expiry the adapter refreshes it. */
const TOKEN_REFRESH_MARGIN_S = 300
/** Shortest cache lifetime a token keeps, in seconds. */
const MIN_TOKEN_TTL_S = 60
/** `readyState` of an open WebSocket. */
const SOCKET_OPEN = 1
/** Close code the adapter uses for a socket it abandons. */
const RECONNECT_CODE = 4001
/** Close code an owner stop uses. */
const STOP_CODE = 1000
/** Mention key Feishu assigns to the first mention in a group message. */
const FIRST_MENTION_KEY = '@_user_1'
/** Feishu mention markup left in a text body. */
const MENTION_MARKUP = /@_user_\d+/g
/** Event type an inbound user message arrives as. */
const MESSAGE_EVENT = 'im.message.receive_v1'
/** JSON request headers every OpenAPI call sends. */
const JSON_HEADERS = { 'content-type': 'application/json' }
/** Wire type of a varint field. */
const WIRE_VARINT = 0
/** Wire type of a fixed 64-bit field. */
const WIRE_FIXED64 = 1
/** Wire type of a length-delimited field. */
const WIRE_LENGTH = 2
/** Wire type of a fixed 32-bit field. */
const WIRE_FIXED32 = 5
/** Fields with no bytes: a varint field, or an absent payload. */
const EMPTY = new Uint8Array()

/** One pbbp2 header entry. */
export interface FeishuFrameHeader {
  /** Header name, such as `type` or `message_id`. */
  readonly key: string
  /** Header value. */
  readonly value: string
}

/** One pbbp2 frame; a caller writes only the fields it sends. */
export interface FeishuFrame {
  /** Frame sequence number. */
  readonly SeqID?: number
  /** Request log identity. */
  readonly LogID?: number
  /** Service identity the socket belongs to. */
  readonly service?: number
  /** Frame method: 0 for control frames, 1 for data frames. */
  readonly method?: number
  /** Frame headers. */
  readonly headers?: readonly FeishuFrameHeader[]
  /** Payload encoding the sender declares. */
  readonly payloadEncoding?: string
  /** Payload type the sender declares. */
  readonly payloadType?: string
  /** Frame payload bytes. */
  readonly payload?: Uint8Array
  /** Newer request log identity. */
  readonly LogIDNew?: string
}

/** One frame decoded from the wire; `headers` is present even when the wire carried none. */
export interface FeishuDecodedFrame extends FeishuFrame {
  /** Decoded headers. */
  readonly headers: readonly FeishuFrameHeader[]
}

/** One protobuf field read from a frame buffer. */
interface WireField {
  /** Field number from the tag. */
  readonly number: number
  /** Wire type from the tag. */
  readonly wire: number
  /** Value of a varint field, or 0. */
  readonly varint: number
  /** Bytes of a length-delimited field, or empty. */
  readonly bytes: Uint8Array
  /** Offset just past the field. */
  readonly at: number
}

/** One offset-and-value pair a field read reports. */
interface WireValue {
  /** Value, or length, of the field. */
  readonly value: number
  /** Offset just past the field. */
  readonly at: number
}

/** One offset-and-bytes pair a length-delimited field read reports. */
interface WireBytes {
  /** Field bytes. */
  readonly bytes: Uint8Array
  /** Offset just past the field. */
  readonly at: number
}

/** One resolved connection: OpenAPI origin, app identity, and app secret. */
interface FeishuConfig {
  /** Origin every OpenAPI call appends its path to. */
  readonly base: string
  /** App identity the token and socket handshake report. */
  readonly appId: string
  /** App secret the token and socket handshake report. */
  readonly appSecret: string
}

/** One long-connection endpoint. */
interface FeishuEndpoint {
  /** WebSocket address the platform named. */
  readonly url: string
  /** Ping interval the endpoint config requests, in milliseconds. */
  readonly pingEvery: number
}

/** One cached tenant access token. */
interface TenantToken {
  /** Bearer token value. */
  readonly token: string
  /** Epoch milliseconds after which the token must be refreshed. */
  readonly expiresAt: number
}

/** The bot identity `/open-apis/bot/v3/info` reports. */
interface FeishuBot {
  /** Bot open id, which its mentions carry. */
  readonly open_id?: string
  /** Bot display name. */
  readonly app_name?: string
}

/** Fields the adapter reads out of one OpenAPI answer. */
interface FeishuAnswer {
  /** Business code; 0 marks success. */
  readonly code?: number
  /** Business failure text. */
  readonly msg?: string
  /** Tenant access token, on a token answer. */
  readonly tenant_access_token?: string
  /** Token lifetime in seconds, as the answer carries it. */
  readonly expire?: number | string
  /** Bot identity, on a bot-info answer. */
  readonly bot?: FeishuBot
  /** Endpoint or send payload. */
  readonly data?: {
    /** Long-connection address. */
    readonly URL?: string
    /** Socket client configuration. */
    readonly ClientConfig?: { readonly PingInterval?: number }
    /** Sent message identity. */
    readonly message_id?: string
  }
}

/** One user mention in an inbound message. */
interface FeishuMention {
  /** Mention key, such as `@_user_1`. */
  readonly key?: string
  /** Mentioned entity. */
  readonly id?: { readonly open_id?: string }
}

/** The message body of one `im.message.receive_v1` event. */
interface FeishuMessage {
  /** Message identity. */
  readonly message_id?: string
  /** Chat identity. */
  readonly chat_id?: string
  /** Chat kind; `p2p` marks a direct chat. */
  readonly chat_type?: string
  /** JSON message content. */
  readonly content?: string
  /** Users the message mentions. */
  readonly mentions?: readonly FeishuMention[]
}

/** The sender fields the adapter reads. */
interface FeishuSender {
  /** Sender identities. */
  readonly sender_id?: { readonly open_id?: string; readonly user_id?: string }
  /** Legacy sender identity field. */
  readonly user_id?: string
}

/** One inbound event. */
interface FeishuEvent {
  /** Event sender. */
  readonly sender?: FeishuSender
  /** Event message. */
  readonly message?: FeishuMessage
}

/** The envelope one data frame carries; only Feishu event callbacks are read. */
interface FeishuEventBody {
  /** Event metadata. */
  readonly header?: { readonly event_type?: string }
  /** Event payload. */
  readonly event?: FeishuEvent
}

/** One socket message event carrying the binary frame the platform sent. */
interface FeishuSocketEvent {
  /** Frame bytes; the adapter selects `arraybuffer` before reading one. */
  readonly data: ArrayBuffer
}

/** The Node global WebSocket surface this adapter drives. */
interface FeishuSocket {
  /** Payload type; the adapter selects `arraybuffer`. */
  binaryType: string
  /** Standard `readyState`; 1 is open. */
  readonly readyState: number
  /**
   * Register one listener for a socket event with a payload.
   * @param type - event name.
   * @param listener - receives the event.
   */
  addEventListener(type: 'message', listener: (event: FeishuSocketEvent) => void): void
  /**
   * Register one listener for a socket event without a payload.
   * @param type - event name.
   * @param listener - receives nothing.
   */
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void
  /**
   * Send one binary frame.
   * @param data - protobuf frame bytes.
   */
  send(data: Uint8Array): void
  /**
   * Close the socket.
   * @param code - close code.
   * @param reason - close reason.
   */
  close(code: number, reason: string): void
}

/**
 * Node's global WebSocket constructor; `@types/node` 22 does not promise the
 * global shape this adapter drives, so this module states it.
 */
declare const WebSocket: new (url: string) => FeishuSocket

/**
 * Diagnostic text of one thrown value.
 * @param error - the thrown value.
 * @returns its message, or the value rendered as text.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve the connection fields into the origin and credentials every call needs.
 * @param fields - submitted connection field values.
 * @returns the trimmed credentials and the origin they belong to.
 */
function configOf(fields: Readonly<Record<string, string>>): FeishuConfig {
  return {
    base: (fields['domain'] ?? '').trim() === 'lark' ? LARK_ORIGIN : FEISHU_ORIGIN,
    appId: (fields['appId'] ?? '').trim(),
    appSecret: (fields['appSecret'] ?? '').trim(),
  }
}

/**
 * Append one protobuf varint.
 * @param out - byte sink.
 * @param value - non-negative number to write.
 */
function appendVarint(out: number[], value: number): void {
  let rest = BigInt.asUintN(64, BigInt(value))
  while (rest > 127n) {
    out.push(Number(rest & 127n) | 128)
    rest >>= 7n
  }
  out.push(Number(rest))
}

/**
 * Append one varint field.
 * @param out - byte sink.
 * @param number - field number.
 * @param value - non-negative field value.
 */
function appendVarintField(out: number[], number: number, value: number): void {
  appendVarint(out, number << 3)
  appendVarint(out, value)
}

/**
 * Append one length-delimited field.
 * @param out - byte sink.
 * @param number - field number.
 * @param bytes - field bytes.
 */
function appendBytes(out: number[], number: number, bytes: Uint8Array): void {
  appendVarint(out, (number << 3) | WIRE_LENGTH)
  appendVarint(out, bytes.length)
  for (const byte of bytes) out.push(byte)
}

/**
 * Render one text field as UTF-8 bytes.
 * @param text - field text.
 * @returns the encoded bytes.
 */
function encodeText(text: string): Uint8Array {
  return Buffer.from(text, 'utf8')
}

/**
 * Read one length-delimited value as UTF-8 text.
 * @param bytes - field bytes.
 * @returns the decoded text.
 */
function decodeText(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Encode one pbbp2 frame.
 * @param frame - frame fields to write; absent fields are omitted.
 * @returns the protobuf wire bytes.
 */
export function encodeFrame(frame: FeishuFrame): Uint8Array {
  const out: number[] = []
  if (frame.SeqID !== undefined) appendVarintField(out, 1, frame.SeqID)
  if (frame.LogID !== undefined) appendVarintField(out, 2, frame.LogID)
  if (frame.service !== undefined) appendVarintField(out, 3, frame.service)
  if (frame.method !== undefined) appendVarintField(out, 4, frame.method)
  for (const header of frame.headers ?? []) {
    appendBytes(out, 5, encodeFrameHeader(header))
  }
  if (frame.payloadEncoding !== undefined) appendBytes(out, 6, encodeText(frame.payloadEncoding))
  if (frame.payloadType !== undefined) appendBytes(out, 7, encodeText(frame.payloadType))
  if (frame.payload !== undefined) appendBytes(out, 8, frame.payload)
  if (frame.LogIDNew !== undefined) appendBytes(out, 9, encodeText(frame.LogIDNew))
  return Uint8Array.from(out)
}

/**
 * Encode one header entry.
 * @param header - header to write.
 * @returns the protobuf wire bytes of the entry.
 */
function encodeFrameHeader(header: FeishuFrameHeader): Uint8Array {
  const out: number[] = []
  appendBytes(out, 1, encodeText(header.key))
  appendBytes(out, 2, encodeText(header.value))
  return Uint8Array.from(out)
}

/**
 * Read one protobuf varint.
 * @param data - buffer to read.
 * @param start - offset of the varint's first byte.
 * @returns the value and the offset just past the varint.
 */
function readVarintAt(data: Uint8Array, start: number): WireValue {
  let value = 0n
  let shift = 0n
  let at = start
  for (;;) {
    if (at >= data.length) throw new Error('Feishu frame ended inside a varint')
    const byte = data[at] as number
    at += 1
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7n
    if (shift >= 64n) throw new Error('Feishu frame varint exceeds 64 bits')
  }
  return { value: Number(value), at }
}

/**
 * Read one length-delimited value.
 * @param data - buffer to read.
 * @param start - offset of the value's first byte.
 * @returns the value bytes and the offset just past them.
 */
function readBytesAt(data: Uint8Array, start: number): WireBytes {
  const length = readVarintAt(data, start)
  if (length.at + length.value > data.length) throw new Error('Feishu frame ended inside a value')
  return { bytes: data.subarray(length.at, length.at + length.value), at: length.at + length.value }
}

/**
 * Read one protobuf field.
 * @param data - buffer to read.
 * @param start - offset of the field's tag.
 * @returns the field and the offset just past it.
 */
function readFieldAt(data: Uint8Array, start: number): WireField {
  const tag = readVarintAt(data, start)
  const number = Math.floor(tag.value / 8)
  const wire = tag.value % 8
  if (wire === WIRE_VARINT) {
    const field = readVarintAt(data, tag.at)
    return { number, wire, varint: field.value, bytes: EMPTY, at: field.at }
  }
  if (wire === WIRE_LENGTH) {
    const field = readBytesAt(data, tag.at)
    return { number, wire, varint: 0, bytes: field.bytes, at: field.at }
  }
  const width = wire === WIRE_FIXED64 ? 8 : wire === WIRE_FIXED32 ? 4 : 0
  if (width === 0) throw new Error(`Feishu frame field ${number} has an unsupported wire type`)
  if (tag.at + width > data.length) throw new Error('Feishu frame ended inside a value')
  return { number, wire, varint: 0, bytes: EMPTY, at: tag.at + width }
}

/**
 * Decode one header entry.
 * @param data - header bytes.
 * @returns the header key and value; an absent one stays empty.
 */
function decodeFrameHeader(data: Uint8Array): FeishuFrameHeader {
  let key = ''
  let value = ''
  let at = 0
  while (at < data.length) {
    const field = readFieldAt(data, at)
    at = field.at
    if (field.number === 1) key = decodeText(field.bytes)
    else if (field.number === 2) value = decodeText(field.bytes)
  }
  return { key, value }
}

/**
 * Decode one pbbp2 frame.
 * @param data - protobuf wire bytes.
 * @returns the decoded frame.
 */
export function decodeFrame(data: Uint8Array): FeishuDecodedFrame {
  const frame: {
    SeqID?: number
    LogID?: number
    service?: number
    method?: number
    headers: FeishuFrameHeader[]
    payloadEncoding?: string
    payloadType?: string
    payload?: Uint8Array
    LogIDNew?: string
  } = { headers: [] }
  let at = 0
  while (at < data.length) {
    const field = readFieldAt(data, at)
    at = field.at
    if (field.wire === WIRE_VARINT) {
      if (field.number === 1) frame.SeqID = field.varint
      else if (field.number === 2) frame.LogID = field.varint
      else if (field.number === 3) frame.service = field.varint
      else if (field.number === 4) frame.method = field.varint
      continue
    }
    if (field.number === 5) frame.headers.push(decodeFrameHeader(field.bytes))
    else if (field.number === 6) frame.payloadEncoding = decodeText(field.bytes)
    else if (field.number === 7) frame.payloadType = decodeText(field.bytes)
    else if (field.number === 8) frame.payload = field.bytes
    else if (field.number === 9) frame.LogIDNew = decodeText(field.bytes)
  }
  return frame
}

/**
 * Read one header value.
 * @param frame - decoded frame.
 * @param key - header name.
 * @returns the first matching value, or undefined.
 */
function headerOf(frame: FeishuDecodedFrame, key: string): string | undefined {
  return frame.headers.find(header => header.key === key)?.value
}

/**
 * Build the pong answer to one ping frame.
 * @param frame - the ping frame.
 * @returns the encoded pong.
 */
function pongOf(frame: FeishuDecodedFrame): Uint8Array {
  return encodeFrame({
    ...frame,
    headers: [...frame.headers.filter(header => header.key !== 'type'), { key: 'type', value: 'pong' }],
    payload: encodeText('pong'),
  })
}

/**
 * Build the acknowledgement of one data frame: the same frame with a `biz_rt`
 * header and a success payload.
 * @param frame - the data frame.
 * @returns the encoded acknowledgement.
 */
function ackOf(frame: FeishuDecodedFrame): Uint8Array {
  return encodeFrame({
    ...frame,
    headers: [...frame.headers.filter(header => header.key !== 'biz_rt'), { key: 'biz_rt', value: '0' }],
    payloadType: 'json',
    payload: encodeText(JSON.stringify({ code: 200 })),
  })
}

/**
 * Join the parts of one split payload in sequence order.
 * @param received - parts keyed by sequence number.
 * @returns the joined payload.
 */
function joinParts(received: Map<number, Uint8Array>): Uint8Array {
  const ordered = [...received.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, bytes]) => bytes)
  const total = ordered.reduce((length, bytes) => length + bytes.length, 0)
  const joined = new Uint8Array(total)
  let at = 0
  for (const bytes of ordered) {
    joined.set(bytes, at)
    at += bytes.length
  }
  return joined
}

/**
 * Parse one JSON body, ignoring a value that is not JSON.
 * @param text - JSON text.
 * @returns the parsed value, or undefined when the text does not parse.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (_malformed) {
    return undefined
  }
}

/**
 * Read one wait interval.
 * @param seconds - interval the platform reported, in seconds.
 * @returns the interval in milliseconds, or undefined when it is unusable.
 */
function pingIntervalOf(seconds: unknown): number | undefined {
  const ms = Number(seconds) * 1000
  return Number.isFinite(ms) && ms >= MIN_PING_MS && ms <= MAX_TIMER_MS ? ms : undefined
}

/**
 * Read the ping interval one pong payload names.
 * @param text - pong payload text.
 * @returns the interval in milliseconds, or undefined when the payload names none.
 */
function pongIntervalOf(text: string): number | undefined {
  const parsed = parseJson(text) as { readonly PingInterval?: unknown } | null | undefined
  if (parsed === null || parsed === undefined) return undefined
  return pingIntervalOf(parsed.PingInterval)
}

/**
 * Read the service identity out of a socket address.
 * @param address - endpoint address the platform named.
 * @returns the `service_id` query value, or 0.
 */
function serviceOf(address: string): number {
  return Math.max(0, Number(new URL(address).searchParams.get('service_id') ?? 0) || 0)
}

/**
 * Read the text of one message content.
 * @param content - JSON content the message carried.
 * @returns the text without mention markup; empty when the message carries none.
 */
function textOf(content: string | undefined): string {
  const parsed = parseJson(content ?? '') as { readonly text?: unknown } | null | undefined
  if (parsed === null || parsed === undefined) return ''
  const text = parsed.text
  return typeof text === 'string' ? text.replace(MENTION_MARKUP, '').trim() : ''
}

/**
 * Whether one message mentions the bot.
 * @param mentions - users the message mentions.
 * @param botOpenId - the bot's open id, empty when its identity is unknown.
 * @returns true when a mention carries the bot's open id or the first mention key.
 */
function mentionsBot(mentions: readonly FeishuMention[] | undefined, botOpenId: string): boolean {
  return (mentions ?? []).some(mention => mention.id?.open_id === botOpenId || mention.key === FIRST_MENTION_KEY)
}

/**
 * Normalize one event body for the bridge.
 * @param body - the event envelope.
 * @param botOpenId - the bot's open id, empty when its identity is unknown.
 * @returns the normalized message, or undefined for a body that is not a user message.
 */
function normalizeEvent(body: FeishuEventBody, botOpenId: string): ImInboundMessage | undefined {
  if (body.header?.event_type !== MESSAGE_EVENT) return undefined
  const event = body.event
  if (event === undefined) return undefined
  const message = event.message
  if (message === undefined) return undefined
  const direct = message.chat_type === 'p2p'
  const sender = event.sender
  const senderId = sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? sender?.user_id ?? ''
  return {
    chatId: message.chat_id ?? '',
    chatKind: direct ? 'direct' : 'group',
    senderId,
    senderName: senderId,
    messageId: message.message_id ?? '',
    text: textOf(message.content),
    mentioned: !direct && mentionsBot(message.mentions, botOpenId),
  }
}

/**
 * Turn one refusal into the error its caller reports.
 * @param status - HTTP status of the refusal.
 * @param message - platform failure text, when one was carried.
 * @returns a permanent error for a 4xx refusal other than a rate limit, a transient error otherwise.
 */
function failureOf(status: number, message: string | undefined): Error {
  const text = message ?? `Feishu answered ${status}`
  return status >= 400 && status < 500 && status !== 429 ? new PermanentSendError(text) : new Error(text)
}

/**
 * Run one OpenAPI call.
 * @param env - adapter environment.
 * @param config - origin and credentials the call belongs to.
 * @param token - tenant access token the call authorizes with.
 * @param path - path under the OpenAPI origin.
 * @param options - HTTP method and optional JSON body.
 * @param signal - connection lifetime.
 * @returns the successful answer body.
 */
async function api(
  env: ImAdapterEnv,
  config: FeishuConfig,
  token: string,
  path: string,
  options: { readonly method: 'GET' | 'POST'; readonly body?: unknown },
  signal: AbortSignal,
): Promise<FeishuAnswer> {
  const response = await env.fetch(`${config.base}${path}`, {
    method: options.method,
    headers: { authorization: `Bearer ${token}`, ...JSON_HEADERS },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal,
  })
  const answer = await response.json() as FeishuAnswer
  if (!response.ok || (answer.code !== undefined && answer.code !== 0)) {
    throw failureOf(response.status, answer.msg)
  }
  return answer
}

/**
 * Fetch one tenant access token.
 * @param config - origin and credentials.
 * @param env - adapter environment.
 * @param signal - connection lifetime.
 * @returns the token and the cache deadline.
 */
async function tenantTokenOf(config: FeishuConfig, env: ImAdapterEnv, signal: AbortSignal): Promise<TenantToken> {
  const response = await env.fetch(`${config.base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }),
    signal,
  })
  const answer = await response.json() as FeishuAnswer
  const token = answer.tenant_access_token
  if (typeof token !== 'string' || token === '') {
    const message = answer.msg ?? `Feishu answered ${response.status}`
    throw response.status >= 500 || response.status === 429
      ? new Error(message)
      : new PermanentSendError(message)
  }
  const ttl = Number(answer.expire ?? DEFAULT_TOKEN_TTL_S)
  return { token, expiresAt: Date.now() + Math.max(MIN_TOKEN_TTL_S, ttl - TOKEN_REFRESH_MARGIN_S) * 1000 }
}

/** Feishu / Lark adapter; keeps one long connection open and answers the last chat that wrote. */
export const feishuAdapter: ImAdapter = {
  id: 'feishu',
  fields: [{ key: 'domain', secret: false }, { key: 'appId', secret: false }, { key: 'appSecret', secret: true }],

  async check(fields, env) {
    const config = configOf(fields)
    const token = (await tenantTokenOf(config, env, env.signal)).token
    const answer = await api(env, config, token, '/open-apis/bot/v3/info', { method: 'GET' }, env.signal)
    const appName = answer.bot?.app_name
    return { account: appName === undefined ? config.appId : `@${appName}` }
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const config = configOf(fields)
    const lifetime = new AbortController()
    const signal = AbortSignal.any([env.signal, lifetime.signal])
    let stopped = false
    let generation = 0
    let socket: FeishuSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setTimeout> | undefined
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
    let openAttempt = 0
    let pingEvery = PING_FALLBACK_MS
    let botOpenId = ''
    let activeChatId: string | undefined
    let tenant: TenantToken | undefined
    let refreshing: Promise<TenantToken> | undefined
    // Split data frames reassemble by message id until every part arrived.
    const parts = new Map<string, { readonly sum: number; readonly received: Map<number, Uint8Array> }>()

    const stopReason = (): Error => new Error('feishu transport stopped')

    const halted = (): boolean => stopped

    const clearSocketTimers = (): void => {
      clearTimeout(pingTimer)
      clearTimeout(heartbeatTimer)
    }

    const halt = (): void => {
      if (halted()) return
      stopped = true
      generation += 1
      clearTimeout(reconnectTimer)
      clearSocketTimers()
      parts.clear()
      const previous = socket
      socket = undefined
      if (previous !== undefined) previous.close(STOP_CODE, 'stop')
      lifetime.abort(stopReason())
    }
    signal.addEventListener('abort', halt, { once: true })
    if (signal.aborted) halt()

    const freshToken = async (): Promise<string> => {
      const cached = tenant
      if (cached !== undefined && Date.now() < cached.expiresAt) return cached.token
      refreshing ??= tenantTokenOf(config, env, signal)
        .then((got) => {
          tenant = got
          return got
        })
        .finally(() => { refreshing = undefined })
      return (await refreshing).token
    }

    const endpointOf = async (): Promise<FeishuEndpoint> => {
      const token = await freshToken()
      const response = await env.fetch(`${config.base}/callback/ws/endpoint`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: `Bearer ${token}` },
        body: JSON.stringify({ AppID: config.appId, AppSecret: config.appSecret }),
        signal,
      })
      const answer = await response.json() as FeishuAnswer
      const url = answer.data?.URL
      if (url === undefined || url === '') {
        const message = answer.msg ?? `Feishu answered ${response.status}`
        if (response.ok) throw new PermanentSendError(message)
        throw failureOf(response.status, message)
      }
      return { url, pingEvery: pingIntervalOf(answer.data?.ClientConfig?.PingInterval) ?? PING_FALLBACK_MS }
    }

    const postMessage = async (chatId: string, chunk: string): Promise<FeishuAnswer> => {
      const token = await freshToken()
      return await api(env, config, token, '/open-apis/im/v1/messages?receive_id_type=chat_id', {
        method: 'POST',
        body: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: chunk }) },
      }, signal)
    }

    const dispatch = async (payload: Uint8Array): Promise<void> => {
      const body = parseJson(decodeText(payload)) as FeishuEventBody | null | undefined
      if (body === null || body === undefined) return
      const message = normalizeEvent(body, botOpenId)
      if (message === undefined) return
      activeChatId = message.chatId
      await handlers.onMessage(message)
    }

    const retry = (reason: string): void => {
      generation += 1
      clearSocketTimers()
      const previous = socket
      socket = undefined
      if (previous !== undefined) previous.close(RECONNECT_CODE, 'reconnect')
      handlers.onStatus('reconnecting', reason)
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { void open() }, retryDelay(openAttempt))
      reconnectTimer.unref()
      openAttempt += 1
    }

    const open = async (): Promise<void> => {
      if (halted()) return
      const gen = ++generation
      let endpoint: FeishuEndpoint
      try {
        endpoint = await endpointOf()
      } catch (error: unknown) {
        if (halted() || generation !== gen) return
        if (error instanceof PermanentSendError) {
          env.logger.warn(`feishu connection stopped: ${error.message}`)
          handlers.onStatus('reconnecting', error.message)
          return
        }
        retry(reasonOf(error))
        return
      }
      if (halted() || generation !== gen) return
      let next: FeishuSocket
      let service: number
      try {
        service = serviceOf(endpoint.url)
        next = new WebSocket(endpoint.url)
        next.binaryType = 'arraybuffer'
      } catch (error: unknown) {
        retry(`Feishu could not open a socket: ${reasonOf(error)}`)
        return
      }
      socket = next
      pingEvery = endpoint.pingEvery
      const current = (): boolean => !halted() && generation === gen && socket === next
      const sendFrame = (frame: Uint8Array): void => {
        if (next.readyState === SOCKET_OPEN) next.send(frame)
      }
      const schedulePing = (): void => {
        clearTimeout(pingTimer)
        pingTimer = setTimeout(() => { ping() }, pingEvery)
        pingTimer.unref()
      }
      const ping = (): void => {
        if (next.readyState !== SOCKET_OPEN) return
        if (heartbeatTimer === undefined) {
          heartbeatTimer = setTimeout(() => { retry('Feishu heartbeat timed out') }, HEARTBEAT_TIMEOUT_MS)
          heartbeatTimer.unref()
        }
        next.send(encodeFrame({
          SeqID: 0, LogID: 0, service, method: 0, headers: [{ key: 'type', value: 'ping' }],
        }))
        schedulePing()
      }
      const handleFrame = (frame: FeishuDecodedFrame): void => {
        const type = headerOf(frame, 'type')
        if (frame.method === 0 && type === 'ping') {
          sendFrame(pongOf(frame))
          return
        }
        if (frame.method === 0 && type === 'pong') {
          const interval = pongIntervalOf(decodeText(frame.payload ?? EMPTY))
          if (interval !== undefined) {
            pingEvery = interval
            schedulePing()
          }
          return
        }
        if (frame.method === 1 && type === 'reconnect') {
          retry('Feishu requested a reconnect')
          return
        }
        if (frame.method !== 1 || type !== 'event') return
        const messageId = headerOf(frame, 'message_id') ?? ''
        const sum = Number(headerOf(frame, 'sum') ?? 1)
        const seq = Number(headerOf(frame, 'seq') ?? 1)
        sendFrame(ackOf(frame))
        let payload = frame.payload ?? EMPTY
        if (sum > 1) {
          const held = parts.get(messageId) ?? { sum, received: new Map<number, Uint8Array>() }
          held.received.set(seq, payload)
          parts.set(messageId, held)
          if (held.received.size !== sum) return
          payload = joinParts(held.received)
          parts.delete(messageId)
        }
        void dispatch(payload).catch((error: unknown) => {
          env.logger.warn(`feishu message was not delivered: ${reasonOf(error)}`)
        })
      }
      next.addEventListener('message', (event) => {
        if (!current()) return
        clearTimeout(heartbeatTimer)
        heartbeatTimer = undefined
        let frame: FeishuDecodedFrame
        try {
          frame = decodeFrame(new Uint8Array(event.data))
        } catch (_malformed) {
          return
        }
        handleFrame(frame)
      })
      next.addEventListener('open', () => {
        if (!current()) return
        openAttempt = 0
        handlers.onStatus('ready')
        ping()
      })
      next.addEventListener('close', () => {
        if (!current()) return
        retry('Feishu socket closed')
      })
      next.addEventListener('error', () => {
        if (!current()) return
        retry('Feishu socket error')
      })
    }

    const start = async (): Promise<void> => {
      let attempt = 0
      while (!halted()) {
        try {
          const token = await freshToken()
          const answer = await api(env, config, token, '/open-apis/bot/v3/info', { method: 'GET' }, signal)
            .catch(() => undefined)
          botOpenId = answer?.bot?.open_id ?? ''
          break
        } catch (error: unknown) {
          if (halted()) return
          if (error instanceof PermanentSendError) {
            env.logger.warn(`feishu connection stopped: ${error.message}`)
            handlers.onStatus('reconnecting', error.message)
            return
          }
          handlers.onStatus('reconnecting', reasonOf(error))
          await retryWait(retryDelay(attempt))
          attempt += 1
        }
      }
      await open()
    }

    const targetChat = (): string => {
      const chatId = activeChatId
      if (chatId === undefined) throw new Error('Feishu has no chat to answer yet')
      return chatId
    }

    const send = async (text: string): Promise<ImSendResult> => {
      signal.throwIfAborted()
      const chatId = targetChat()
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) {
        const answer = await withRetry(() => postMessage(chatId, chunk), signal)
        const sent = answer.data?.message_id
        if (sent !== undefined) messageId = sent
      }
      return messageId === undefined ? {} : { messageId }
    }

    void start()
    return Promise.resolve({
      send,
      stop: () => {
        halt()
        return Promise.resolve()
      },
    })
  },
}
