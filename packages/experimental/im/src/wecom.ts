/**
 * WeCom (Enterprise WeChat) intelligent-robot adapter over one long-lived
 * WebSocket carrying `{ cmd, headers: { req_id }, body }` frames. The
 * `aibot_subscribe` frame is also the credential check; inbound
 * `aibot_msg_callback` messages answer through `aibot_respond_msg` with the
 * chat's latest callback request id, and later replies use `aibot_send_msg`.
 * Ping frames keep the connection alive, and a dropped socket reconnects after
 * two seconds.
 *
 * The gateway accepts a socket on its root path only and matches the
 * `Connection` and `Upgrade` headers case-sensitively, so this adapter uses the
 * `ws` client: Node's global WebSocket sends those header names in lowercase.
 *
 * Text only. Callbacks that carry media are not downloaded or decrypted, so the
 * per-link AES-256 media decryption is deferred; such a message delivers just
 * the words it carries, and a media-only message is dropped.
 * @module @deepseek-ai/dsh-im/wecom
 */

import WebSocket from 'ws'
import { requiredField, reasonOf } from './field-values.ts'
import { chunkMarkdown } from './format.ts'
import type { ImAdapter, ImInboundMessage, ImSendResult, ImTransport } from './types.ts'

/** WeCom intelligent-robot gateway; only its root path accepts a socket. */
const WSS = 'wss://openws.work.weixin.qq.com'
/** WeCom's per-message Markdown limit, in characters. */
const TEXT_LIMIT = 4000
/** `readyState` of an established socket. */
const SOCKET_OPEN = 1
/** Close code an owner stop uses. */
const CLOSE_CODE = 1000
/** How long the credential check waits for the subscription answer, in milliseconds. */
const CHECK_TIMEOUT_MS = 10_000
/** How long one send waits for its answer, in milliseconds. */
const SEND_TIMEOUT_MS = 15_000
/** How often the adapter pings an open socket, in milliseconds. */
const PING_MS = 30_000
/** Wait before reopening a dropped socket, in milliseconds. */
const RECONNECT_MS = 2000
/** Request id the credential check subscribes with. */
const CHECK_REQ_ID = 'check-1'

/** One text-like payload: a message's words, a voice transcription, or one mixed item's words. */
interface WecomTextPart {
  /** The words. */
  readonly content?: string
}

/** One item of a mixed (text and image) message. */
interface WecomMixedItem {
  /** Item kind; only `text` carries words this adapter delivers. */
  readonly msgtype?: string
  /** Item words, on a text item. */
  readonly text?: WecomTextPart
}

/** One mixed message: words and images in message order. */
interface WecomMixed {
  /** The items. */
  readonly msg_item?: readonly WecomMixedItem[]
}

/** One inbound message sender. */
interface WecomSender {
  /** Sender identity. */
  readonly userid?: string
  /** Sender display name. */
  readonly name?: string
}

/** One inbound `aibot_msg_callback` payload. */
interface WecomMessageBody {
  /** Message identity. */
  readonly msgid?: string
  /** Chat kind; `single` is a direct chat and anything else is a group. */
  readonly chattype?: string
  /** Words of a text message. */
  readonly text?: WecomTextPart
  /** Voice transcription, which is all the words a voice message has. */
  readonly voice?: WecomTextPart
  /** Words and images of a mixed message. */
  readonly mixed?: WecomMixed
  /** Whether a group message addressed the bot. */
  readonly mention_robot?: boolean
  /** Group chat identity. */
  readonly chatid?: string
  /** Sender. */
  readonly from?: WecomSender
}

/** One parsed socket frame; the command decides which fields apply. */
interface WecomFrame {
  /** Command name on a callback frame. */
  readonly cmd?: string
  /** Frame headers; an answer echoes the request id it settles. */
  readonly headers?: WecomHeaders
  /** Command payload of the untrusted frame. */
  readonly body?: unknown
  /** Business code on an answer; absent on a callback. */
  readonly errcode?: number
  /** Failure text on a nonzero business code. */
  readonly errmsg?: string
}

/** Frame headers. */
interface WecomHeaders {
  /** Request identity the answer echoes. */
  readonly req_id?: string
}

/** One request frame the adapter writes. */
interface WecomRequest {
  /** Command name. */
  readonly cmd: string
  /** Request identity. */
  readonly headers: { readonly req_id: string }
  /** Command payload. */
  readonly body?: Readonly<Record<string, unknown>>
}

/** One accepted `aibot_send_msg` answer body. */
interface WecomSendAnswer {
  /** Message identity. */
  readonly msgid?: string
}

/** The chat the transport answers: the last one an inbound message named. */
interface WecomChat {
  /** Chat identity. */
  readonly key: string
  /** Direct chat or group. */
  readonly kind: 'direct' | 'group'
}

/** One `aibot_send_msg` awaiting its answer. */
interface WecomPendingSend {
  /** Settle with the answer body. */
  readonly resolve: (body: unknown) => void
  /** Reject with the refusal or the timeout. */
  readonly reject: (error: Error) => void
  /** Timer that rejects an unanswered send. */
  readonly timer: ReturnType<typeof setTimeout>
}

/** One normalized callback: the message and the request id a passive reply reuses. */
interface WecomInbound {
  /** Message for the bridge. */
  readonly message: ImInboundMessage
  /** Callback request id, when the frame named one. */
  readonly reqId: string | undefined
}

/**
 * Read the text of one frame the `ws` client delivered.
 * @param data - raw frame value.
 * @returns the decoded frame text.
 */
function frameTextOf(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return data.toString('utf8')
}

/**
 * Read the words one text-like payload carries.
 * @param part - payload, when the message or item has one.
 * @returns the trimmed words, or an empty string.
 */
function contentOf(part: WecomTextPart | undefined): string {
  return part?.content?.trim() ?? ''
}

/**
 * Read the words of a mixed message, ignoring its images.
 * @param mixed - the mixed payload, when the message is one.
 * @returns the non-empty text items in message order.
 */
function mixedWordsOf(mixed: WecomMixed | undefined): string[] {
  const items = mixed?.msg_item
  if (items === undefined) return []
  const words: string[] = []
  for (const item of items) {
    if (item.msgtype !== 'text') continue
    const text = contentOf(item.text)
    if (text !== '') words.push(text)
  }
  return words
}

/**
 * Read the words one inbound message carries: its own text or voice
 * transcription, then the text items of a mixed message.
 * @param body - the inbound message payload.
 * @returns the joined words, empty when the message carries no word this adapter delivers.
 */
function messageWordsOf(body: WecomMessageBody): string {
  const own = contentOf(body.text) || contentOf(body.voice)
  const mixed = mixedWordsOf(body.mixed)
  if (mixed.length === 0) return own
  return own === '' ? mixed.join('\n') : [own, ...mixed].join('\n')
}

/**
 * Read the message identity out of one accepted send answer.
 * @param answer - the answer body.
 * @returns the platform message id, when WeCom named one.
 */
function messageIdOf(answer: unknown): string | undefined {
  const body = answer as WecomSendAnswer | undefined
  const msgid = body?.msgid
  return typeof msgid === 'string' ? msgid : undefined
}

/**
 * Normalize one `aibot_msg_callback` for the bridge.
 * @param frame - the callback frame.
 * @returns the message and its reply request id, or undefined when the callback names no chat or sender.
 */
function normalizeCallback(frame: WecomFrame): WecomInbound | undefined {
  const body = frame.body as WecomMessageBody | undefined
  if (body === undefined) return undefined
  const direct = body.chattype === 'single'
  const sender = body.from
  const chatId = direct ? sender?.userid : body.chatid
  const senderId = sender?.userid
  if (chatId === undefined || senderId === undefined) return undefined
  return {
    message: {
      chatId,
      chatKind: direct ? 'direct' : 'group',
      senderId,
      senderName: sender?.name ?? senderId,
      messageId: body.msgid ?? '',
      text: messageWordsOf(body),
      mentioned: !direct && body.mention_robot === true,
    },
    reqId: frame.headers?.req_id,
  }
}

/** WeCom intelligent-robot adapter; one socket carries inbound messages and outbound replies. */
export const wecomAdapter: ImAdapter = {
  id: 'wecom',
  fields: [{ key: 'botId', secret: false }, { key: 'secret', secret: true }],

  async check(fields, _env) {
    const botId = requiredField(fields, 'botId', 'bot id')
    const secret = requiredField(fields, 'secret', 'secret')
    return await new Promise<{ account: string }>((resolve, reject) => {
      let socket: WebSocket | undefined
      let settled = false
      const settle = (error: Error | undefined, account: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket?.terminate()
        if (error === undefined) resolve({ account })
        else reject(error)
      }
      const timer = setTimeout(() => { settle(new Error('WeCom did not answer the subscription'), '') }, CHECK_TIMEOUT_MS)
      try {
        socket = new WebSocket(WSS)
      } catch (error: unknown) {
        settle(new Error(`WeCom could not open a socket: ${reasonOf(error)}`), '')
        return
      }
      socket.on('open', () => {
        socket.send(JSON.stringify({
          cmd: 'aibot_subscribe',
          headers: { req_id: CHECK_REQ_ID },
          body: { secret, bot_id: botId },
        }))
      })
      socket.on('message', (data) => {
        let frame: WecomFrame
        try {
          frame = JSON.parse(frameTextOf(data)) as WecomFrame
        } catch (_malformed) {
          return
        }
        const errcode = frame.errcode
        if (errcode === undefined) return
        if (errcode === 0) {
          settle(undefined, botId)
          return
        }
        settle(new Error(frame.errmsg ?? `WeCom answered ${errcode}`), '')
      })
      socket.on('error', (error) => { settle(new Error(`WeCom could not connect: ${reasonOf(error)}`), '') })
      socket.on('close', () => { settle(new Error('WeCom closed the socket before confirming the subscription'), '') })
    })
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const botId = (fields.botId ?? '').trim()
    const secret = (fields.secret ?? '').trim()
    let stopped = false
    let socket: WebSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let reqCounter = 0
    let activeChat: WecomChat | undefined
    // Passive replies reuse the last callback req_id of each chat.
    const lastReqId = new Map<string, string>()
    const pending = new Map<string, WecomPendingSend>()

    const nextReqId = (): string => `r${++reqCounter}`

    const reportRetry = (message: string): void => {
      handlers.onStatus('reconnecting', message)
    }

    const settleSend = (reqId: string, error: Error | undefined, body: unknown): void => {
      const held = pending.get(reqId)
      if (held === undefined) return
      pending.delete(reqId)
      clearTimeout(held.timer)
      if (error === undefined) held.resolve(body)
      else held.reject(error)
    }

    const handleAnswer = (frame: WecomFrame, errcode: number): void => {
      const reqId = frame.headers?.req_id
      if (errcode === 0) {
        if (reqId !== undefined) settleSend(reqId, undefined, frame.body)
        handlers.onStatus('ready')
        return
      }
      const message = frame.errmsg ?? `WeCom answered ${errcode}`
      env.logger.warn(`wecom refused a command: ${message}`)
      if (reqId !== undefined) settleSend(reqId, new Error(message), undefined)
      reportRetry(message)
    }

    const deliver = async (frame: WecomFrame): Promise<void> => {
      const inbound = normalizeCallback(frame)
      if (inbound === undefined) return
      if (inbound.reqId !== undefined) lastReqId.set(inbound.message.chatId, inbound.reqId)
      if (inbound.message.text === '') return
      activeChat = { key: inbound.message.chatId, kind: inbound.message.chatKind }
      await handlers.onMessage(inbound.message)
    }

    const handleFrame = (data: string): void => {
      let frame: WecomFrame
      try {
        frame = JSON.parse(data) as WecomFrame
      } catch (_malformed) {
        return
      }
      const errcode = frame.errcode
      if (errcode !== undefined) {
        handleAnswer(frame, errcode)
        return
      }
      // Template-card events (aibot_event_callback) carry no bridge action surface and are ignored.
      if (frame.cmd !== 'aibot_msg_callback') return
      void deliver(frame).catch((error: unknown) => {
        env.logger.warn(`wecom message was not delivered: ${reasonOf(error)}`)
      })
    }

    const scheduleReconnect = (): void => {
      reconnectTimer = setTimeout(() => { open() }, RECONNECT_MS)
      reconnectTimer.unref()
    }

    const open = (): void => {
      let next: WebSocket
      try {
        next = new WebSocket(WSS)
      } catch (error: unknown) {
        reportRetry(`WeCom could not open a socket: ${reasonOf(error)}`)
        scheduleReconnect()
        return
      }
      socket = next
      next.on('open', () => {
        if (stopped) return
        next.send(JSON.stringify({
          cmd: 'aibot_subscribe',
          headers: { req_id: nextReqId() },
          body: { secret, bot_id: botId },
        }))
      })
      next.on('message', (data) => {
        if (stopped) return
        handleFrame(frameTextOf(data))
      })
      next.on('close', () => {
        clearInterval(pingTimer)
        if (stopped) return
        socket = undefined
        reportRetry('WeCom closed the socket')
        scheduleReconnect()
      })
      next.on('error', (error) => {
        if (stopped) return
        reportRetry(`WeCom socket failed: ${reasonOf(error)}`)
      })
      pingTimer = setInterval(() => {
        if (next.readyState !== SOCKET_OPEN) return
        next.send(JSON.stringify({ cmd: 'ping', headers: { req_id: nextReqId() } }))
      }, PING_MS)
      pingTimer.unref()
    }

    const socketOrFail = (): WebSocket => {
      const current = socket
      if (current === undefined || current.readyState !== SOCKET_OPEN) throw new Error('WeCom is not connected')
      return current
    }

    const targetChat = (): WecomChat => {
      const chat = activeChat
      if (chat === undefined) throw new Error('WeCom has no chat to answer yet')
      return chat
    }

    const request = (target: WebSocket, body: Readonly<Record<string, unknown>>): Promise<unknown> => {
      const reqId = nextReqId()
      target.send(JSON.stringify({ cmd: 'aibot_send_msg', headers: { req_id: reqId }, body } satisfies WecomRequest))
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId)
          reject(new Error('WeCom did not answer the send'))
        }, SEND_TIMEOUT_MS)
        timer.unref()
        pending.set(reqId, { resolve, reject, timer })
      })
    }

    const send = async (text: string): Promise<ImSendResult> => {
      if (stopped) throw new Error('wecom transport stopped')
      const chat = targetChat()
      const target = socketOrFail()
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) {
        const content = { msgtype: 'markdown', markdown: { content: chunk } }
        const reqId = lastReqId.get(chat.key)
        if (reqId === undefined) {
          const recipient = chat.kind === 'direct' ? { userid: chat.key } : { chatid: chat.key }
          messageId = messageIdOf(await request(target, { ...content, ...recipient })) ?? messageId
          continue
        }
        target.send(JSON.stringify({ cmd: 'aibot_respond_msg', headers: { req_id: reqId }, body: content }))
        messageId = undefined
      }
      return messageId === undefined ? {} : { messageId }
    }

    const stop = (): Promise<void> => {
      if (stopped) return Promise.resolve()
      stopped = true
      env.signal.removeEventListener('abort', onAbort)
      clearTimeout(reconnectTimer)
      clearInterval(pingTimer)
      const closing = socket
      socket = undefined
      closing?.close(CLOSE_CODE)
      for (const held of pending.values()) {
        clearTimeout(held.timer)
        held.reject(new Error('wecom transport stopped'))
      }
      pending.clear()
      return Promise.resolve()
    }

    const onAbort = (): void => { void stop() }

    env.signal.addEventListener('abort', onAbort, { once: true })
    if (env.signal.aborted) onAbort()
    else open()

    return Promise.resolve({ send, stop })
  },
}
