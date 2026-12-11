/**
 * DingTalk adapter: stream mode over a ticketed WebSocket. Every frame is
 * acknowledged by echoing its `messageId`; a robot callback carries the
 * `sessionWebhook` used for a passive reply, and outside that window the robot
 * OpenAPI send path answers instead.
 * @module @deepseek-ai/dsh-im/dingtalk
 */

import type { ImAdapter, ImAdapterEnv, ImTransport } from './types.ts'
import { chunkMarkdown } from './format.ts'
import { PermanentSendError, retryDelay, retryWait, withRetry } from './retry.ts'

/** OpenAPI origin; the gateway handshake and the robot send paths live here. */
const GATEWAY = 'https://api.dingtalk.com'
/** Legacy OpenAPI origin; the app access token comes from here. */
const OAPI = 'https://oapi.dingtalk.com'
/** DingTalk's per-message text limit, in characters. */
const TEXT_LIMIT = 5000
/** Length of the title a markdown message shows, in characters. */
const TITLE_LIMIT = 30
/** Robot callback topic this adapter subscribes to. */
const MESSAGE_TOPIC = '/v1.0/im/bot/messages/get'
/** Markdown message key every robot send carries. */
const MARKDOWN_MSG_KEY = 'sampleMarkdown'
/** How long one passive reply webhook stays usable, in milliseconds. */
const WEBHOOK_TTL_MS = 20 * 60_000
/** A socket that received no frames for this long is replaced, in milliseconds. */
const IDLE_TIMEOUT_MS = 10 * 60_000
/** A cached app token is refreshed this long before it expires, in milliseconds. */
const TOKEN_MARGIN_MS = 30_000
/** `readyState` of an established socket. */
const OPEN = 1

/** One stream frame header set. */
interface DingTalkHeaders {
  /** Frame identity every acknowledgement echoes. */
  readonly messageId?: string
  /** Frame topic; `disconnect` asks the client to reconnect. */
  readonly topic?: string
  /** Frame event type. */
  readonly eventType?: string
  /** Payload content type. */
  readonly contentType?: string
}

/** One stream frame. */
interface DingTalkFrame {
  /** Frame category, such as `SYSTEM` or `CALLBACK`. */
  readonly type?: string
  /** Frame headers. */
  readonly headers?: DingTalkHeaders
  /** Frame body as a JSON string. */
  readonly data?: string
}

/** The gateway's answer to one connection request. */
interface DingTalkEndpoint {
  /** WebSocket endpoint to open. */
  readonly endpoint?: string
  /** Ticket the endpoint URL carries. */
  readonly ticket?: string
  /** Refusal text. */
  readonly message?: string
}

/** The app access token answer from the legacy OpenAPI. */
interface DingTalkToken {
  /** Legacy refusal code; zero on success. */
  readonly errcode?: number
  /** Refusal text. */
  readonly errmsg?: string
  /** Bearer token for the robot OpenAPI. */
  readonly access_token?: string
  /** Token lifetime in seconds. */
  readonly expires_in?: number
}

/** One robot callback payload. */
interface DingTalkCallback {
  /** Conversation kind; `1` is a direct chat. */
  readonly conversationType?: string
  /** Group conversation identity. */
  readonly conversationId?: string
  /** Sender's staff identity. */
  readonly senderStaffId?: string
  /** Sender identity for accounts outside the organization. */
  readonly senderId?: string
  /** Sender display name. */
  readonly senderNick?: string
  /** Message identity. */
  readonly msgId?: string
  /** Message kind. */
  readonly msgtype?: string
  /** Whether the message addressed the bot in a group. */
  readonly isInAtList?: boolean
  /** Passive reply URL for this conversation. */
  readonly sessionWebhook?: string
  /** Message body. */
  readonly text?: { readonly content?: string }
}

/** One robot or webhook answer. */
interface DingTalkReply {
  /** Identity of the accepted reply. */
  readonly processQueryKey?: string
  /** Legacy refusal code; zero on success. */
  readonly errcode?: number
  /** Refusal text. */
  readonly errmsg?: string
  /** Refusal text of the versioned OpenAPI. */
  readonly message?: string
}

/** One chat the adapter answers. */
interface DingTalkChat {
  /** Direct-chat sender identity, or group conversation identity. */
  readonly key: string
  /** Direct chat or group. */
  readonly kind: 'direct' | 'group'
}

/** One cached passive reply webhook. */
interface DingTalkWebhook {
  /** Webhook URL. */
  readonly url: string
  /** Epoch milliseconds after which the webhook stops working. */
  readonly until: number
}

/** One app access token and the moment it expires. */
interface DingTalkAccessToken {
  /** Bearer token value. */
  readonly value: string
  /** Epoch milliseconds after which the token expires. */
  readonly until: number
}

/** One app key and app secret pair read from the connection fields. */
interface DingTalkCredentials {
  /** App key. */
  readonly clientId: string
  /** App secret. */
  readonly clientSecret: string
}

/**
 * Read the two connection fields a DingTalk app needs.
 * @param fields - submitted connection fields.
 * @returns the trimmed app key and app secret.
 */
function credentialsOf(fields: Readonly<Record<string, string>>): DingTalkCredentials {
  const clientId = (fields.clientId ?? '').trim()
  const clientSecret = (fields.clientSecret ?? '').trim()
  if (clientId === '') throw new Error('Paste the client id first')
  if (clientSecret === '') throw new Error('Paste the client secret first')
  return { clientId, clientSecret }
}

/**
 * Describe one thrown value in text one log line can carry.
 * @param error - the thrown value.
 * @returns the thrown message, or the value as text.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read one optional text field.
 * @param value - the field value.
 * @returns the text, or an empty string when the field is absent.
 */
function textOf(value: string | undefined): string {
  return value ?? ''
}

/**
 * Read one DingTalk response body.
 * @param response - the HTTP response.
 * @returns the parsed body, or an empty body when DingTalk sent none.
 */
async function readBody<T>(response: Response): Promise<Partial<T>> {
  try {
    return await response.json() as Partial<T>
  } catch (_empty) {
    return {}
  }
}

/**
 * Build the error for one refused HTTP answer.
 * @param message - failure text.
 * @param status - HTTP status of the response.
 * @returns a transient failure for a server or rate-limit status, a permanent refusal otherwise.
 */
function failureOf(message: string, status: number): Error {
  if (status >= 500 || status === 429) return new Error(message)
  return new PermanentSendError(message)
}

/**
 * Fetch one app access token from the legacy OpenAPI.
 * @param env - adapter environment.
 * @param clientId - app key.
 * @param clientSecret - app secret.
 * @param signal - connection lifetime, when a connection exists.
 * @returns the token and the moment it expires.
 */
async function appToken(
  env: ImAdapterEnv,
  clientId: string,
  clientSecret: string,
  signal?: AbortSignal,
): Promise<DingTalkAccessToken> {
  const query = `appkey=${encodeURIComponent(clientId)}&appsecret=${encodeURIComponent(clientSecret)}`
  const response = await env.fetch(`${OAPI}/gettoken?${query}`, signal === undefined ? {} : { signal })
  const body = await readBody<DingTalkToken>(response)
  if (body.errcode !== 0 || body.access_token === undefined) {
    throw failureOf(textOf(body.errmsg) || 'DingTalk refused these credentials', response.status)
  }
  const expiresIn = body.expires_in ?? 7200
  return { value: body.access_token, until: Date.now() + Math.max(60, expiresIn - 300) * 1000 }
}

/** DingTalk stream-mode adapter; keeps one socket open and answers the last chat that wrote. */
export const dingtalkAdapter: ImAdapter = {
  id: 'dingtalk',
  fields: [{ key: 'clientId', secret: false }, { key: 'clientSecret', secret: true }],

  async check(fields, env) {
    const credentials = credentialsOf(fields)
    await appToken(env, credentials.clientId, credentials.clientSecret)
    return { account: credentials.clientId }
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const clientId = (fields.clientId ?? '').trim()
    const clientSecret = (fields.clientSecret ?? '').trim()
    if (env.signal.aborted) return Promise.reject(new Error('dingtalk transport stopped'))

    const lifetime = new AbortController()
    const stopReason = (): Error => new Error('dingtalk transport stopped')
    let socket: WebSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let openAttempt = 0
    let activeChat: DingTalkChat | undefined
    let accessToken: DingTalkAccessToken | undefined
    const webhooks = new Map<string, DingTalkWebhook>()

    const reportRetry = (error: unknown): void => {
      handlers.onStatus('reconnecting', reasonOf(error))
    }

    const scheduleReconnect = (): void => {
      clearTimeout(reconnectTimer)
      reconnectTimer = setTimeout(() => { void open() }, retryDelay(openAttempt))
      reconnectTimer.unref()
      openAttempt += 1
    }

    const closeSocket = (code: number, reason: string): void => {
      const previous = socket
      socket = undefined
      if (previous !== undefined) previous.close(code, reason)
    }

    const halt = (): void => {
      if (lifetime.signal.aborted) return
      lifetime.abort(stopReason())
      clearTimeout(reconnectTimer)
      clearTimeout(idleTimer)
      closeSocket(1000, 'stop')
      env.signal.removeEventListener('abort', halt)
    }
    env.signal.addEventListener('abort', halt, { once: true })

    const reply = (target: WebSocket, headers: DingTalkHeaders, data: unknown): void => {
      if (target.readyState !== OPEN) return
      target.send(JSON.stringify({
        specVersion: '1.0',
        code: 200,
        headers: { appType: 'STREAM', clientId, messageId: textOf(headers.messageId), time: String(Date.now()) },
        message: 'OK',
        data: JSON.stringify(data),
      }))
    }

    const deliver = async (target: WebSocket, headers: DingTalkHeaders, raw: string): Promise<void> => {
      let payload: DingTalkCallback
      try {
        payload = JSON.parse(raw) as DingTalkCallback
      } catch (_invalid) {
        return
      }
      const direct = payload.conversationType === '1'
      const mentioned = !direct && payload.isInAtList === true
      const sender = textOf(payload.senderStaffId) || textOf(payload.senderId)
      const key = direct ? sender : textOf(payload.conversationId)
      const webhook = payload.sessionWebhook
      if (webhook !== undefined) webhooks.set(key, { url: webhook, until: Date.now() + WEBHOOK_TTL_MS })
      const text = (payload.text?.content ?? '').trim()
      reply(target, headers, { ok: true })
      if (text === '') return
      const chat: DingTalkChat = { key, kind: direct ? 'direct' : 'group' }
      activeChat = chat
      try {
        await handlers.onMessage({
          chatId: chat.key,
          chatKind: chat.kind,
          senderId: sender,
          senderName: textOf(payload.senderNick) || sender,
          messageId: textOf(payload.msgId),
          text,
          mentioned,
        })
      } catch (error: unknown) {
        env.logger.warn(`dingtalk message ${textOf(payload.msgId)} was not delivered: ${reasonOf(error)}`)
      }
    }

    const reconnect = (closing: WebSocket, reason: string): void => {
      if (lifetime.signal.aborted || socket !== closing) return
      clearTimeout(idleTimer)
      closeSocket(1000, 'reconnect')
      reportRetry(new Error(reason))
      scheduleReconnect()
    }

    const locate = async (): Promise<string> => {
      const response = await env.fetch(`${GATEWAY}/v1.0/gateway/connections/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId,
          clientSecret,
          ua: 'dsh-im',
          subscriptions: [{ type: 'CALLBACK', topic: MESSAGE_TOPIC }],
        }),
        signal: lifetime.signal,
      })
      const body = await readBody<DingTalkEndpoint>(response)
      if (!response.ok) throw failureOf(textOf(body.message) || `DingTalk answered ${response.status}`, response.status)
      if (body.endpoint === undefined || body.ticket === undefined) {
        throw new PermanentSendError(textOf(body.message) || 'DingTalk did not say where to connect')
      }
      return `${body.endpoint}?ticket=${body.ticket}`
    }

    const open = async (): Promise<void> => {
      let url: string
      try {
        url = await locate()
      } catch (error: unknown) {
        if (lifetime.signal.aborted) return
        reportRetry(error)
        if (!(error instanceof PermanentSendError)) scheduleReconnect()
        return
      }
      if (lifetime.signal.aborted) return
      let next: WebSocket
      try {
        next = new WebSocket(url)
      } catch (error: unknown) {
        reportRetry(error)
        scheduleReconnect()
        return
      }
      socket = next
      const current = (): boolean => !lifetime.signal.aborted && socket === next
      const touch = (): void => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => { reconnect(next, 'DingTalk received no frames for 10 minutes') }, IDLE_TIMEOUT_MS)
        idleTimer.unref()
      }
      next.addEventListener('open', () => {
        if (!current()) return
        openAttempt = 0
        handlers.onStatus('ready')
        touch()
      })
      next.addEventListener('message', (event: MessageEvent<string>) => {
        if (!current()) return
        touch()
        let frame: DingTalkFrame
        try {
          frame = JSON.parse(event.data) as DingTalkFrame
        } catch (_invalid) {
          return
        }
        const headers = frame.headers ?? {}
        if (frame.type === 'SYSTEM') {
          reply(next, headers, textOf(frame.data))
          if (headers.topic === 'disconnect') reconnect(next, 'DingTalk requested a reconnect')
          return
        }
        if (frame.type === 'CALLBACK' || frame.type === 'EVENT') {
          void deliver(next, headers, frame.data ?? '{}')
        }
      })
      next.addEventListener('close', () => { reconnect(next, 'DingTalk closed the socket') })
      next.addEventListener('error', () => { reconnect(next, 'DingTalk reported a socket error') })
    }

    const obtainToken = async (): Promise<boolean> => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const fresh = await appToken(env, clientId, clientSecret, lifetime.signal)
          if (lifetime.signal.aborted) return false
          accessToken = fresh
          return true
        } catch (error: unknown) {
          if (lifetime.signal.aborted) return false
          reportRetry(error)
          if (error instanceof PermanentSendError) return false
          await retryWait(retryDelay(attempt))
        }
      }
    }

    const ensureToken = async (): Promise<string> => {
      if (accessToken !== undefined && accessToken.until > Date.now() + TOKEN_MARGIN_MS) return accessToken.value
      accessToken = await appToken(env, clientId, clientSecret, lifetime.signal)
      return accessToken.value
    }

    const sendChunk = async (chat: DingTalkChat, chunk: string): Promise<string | undefined> => {
      const title = chunk.slice(0, TITLE_LIMIT)
      const hook = webhooks.get(chat.key)
      if (hook !== undefined && hook.until > Date.now()) {
        return await withRetry(async () => {
          const response = await env.fetch(hook.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: chunk } }),
            signal: lifetime.signal,
          })
          const body = await readBody<DingTalkReply>(response)
          if (body.errcode !== 0) throw new PermanentSendError(textOf(body.errmsg) || 'DingTalk refused the reply')
          return body.processQueryKey
        }, lifetime.signal)
      }
      const token = await withRetry(ensureToken, lifetime.signal)
      const target = chat.kind === 'direct' ? { userIds: [chat.key] } : { openConversationId: chat.key }
      const path = chat.kind === 'direct' ? '/v1.0/robot/oToMessages/batchSend' : '/v1.0/robot/groupMessages/send'
      const body = { robotCode: clientId, ...target, msgKey: MARKDOWN_MSG_KEY, msgParam: JSON.stringify({ title, text: chunk }) }
      return await withRetry(async () => {
        const response = await env.fetch(`${GATEWAY}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
          body: JSON.stringify(body),
          signal: lifetime.signal,
        })
        const answer = await readBody<DingTalkReply>(response)
        if (!response.ok) throw failureOf(textOf(answer.message) || `DingTalk answered ${response.status}`, response.status)
        return answer.processQueryKey
      }, lifetime.signal)
    }

    const targetChat = (): DingTalkChat => {
      const chat = activeChat
      if (chat === undefined) throw new Error('DingTalk has no chat to answer yet')
      return chat
    }

    const send = async (text: string): Promise<{ messageId?: string }> => {
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) messageId = await sendChunk(targetChat(), chunk)
      return messageId === undefined ? {} : { messageId }
    }

    void (async () => {
      const obtained = await obtainToken()
      if (obtained) await open()
    })()

    return Promise.resolve({
      send,
      stop: () => {
        halt()
        return Promise.resolve()
      },
    })
  },
}
