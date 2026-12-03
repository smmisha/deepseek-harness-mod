/**
 * WeChat iLink adapter: the first connection signs in with a QR code, then one
 * `getupdates` long poll delivers direct messages and chunked `sendmessage`
 * replies carry the per-user `context_token` that keeps them in the reply
 * window. A stored token reconnects without a QR code.
 *
 * The port is text only: image (`type 2`) and file (`type 4`) items are dropped
 * without being downloaded or decrypted, and a message whose items carry no
 * text is not delivered. A QR login whose codes keep expiring gives up after
 * three codes so the owner can start over from the connection card. No
 * rate-limit header is honored: iLink reports refusals in the reply body.
 * @module @deepseek-ai/dsh-im/weixin
 */

import { randomBytes } from 'node:crypto'
import { chunkMarkdown } from './format.ts'
import { PermanentSendError } from './retry.ts'
import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImSendResult, ImTransport } from './types.ts'

/** iLink origin the QR login starts from; a confirmed login supplies its own base URL. */
const QR_ORIGIN = 'https://ilinkai.weixin.qq.com/'
/** Path segment every iLink API call shares below its base URL. */
const API_PATH = 'ilink/bot/'
/** Bot type the QR login asks for; 3 is the desktop iLink client. */
const BOT_TYPE = '3'
/** WeChat's per-message text limit, in characters. */
const TEXT_LIMIT = 1800
/** How long one iLink long poll is held open, in milliseconds. */
const POLL_TIMEOUT_MS = 50_000
/** Request timeout for every call that is not a long poll, in milliseconds. */
const CALL_TIMEOUT_MS = 10_000
/** How long one QR code stays valid, in milliseconds. */
const QR_TTL_MS = 5 * 60_000
/** Wait before retrying one failed QR status poll, in milliseconds. */
const QR_POLL_INTERVAL_MS = 2_000
/** Fresh QR codes one login sequence shows before the owner has to start over. */
const QR_LOGIN_ATTEMPTS = 3
/** Wait after one retryable poll refusal or network failure, in milliseconds. */
const POLL_RETRY_WAIT_MS = 3_000
/** iLink app identity every request sends. */
const ILINK_APP_ID = 'bot'
/** iLink client version packed as `MMNNPP` in the low 24 bits: 2.4.6. */
const ILINK_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6
/** Channel marker every request carries in `base_info`. */
const CHANNEL_VERSION = 'dsh-im'
/** Refusal that means the bot session has to be re-authorized by a new QR login. */
const SESSION_EXPIRED = -14
/** Refusals that a retry can never fix: iLink rejected the stored token. */
const SESSION_REFUSED: readonly number[] = [401, 403]

/** One iLink reply body: unvalidated JSON read field by field where used. */
type WeixinReply = Record<string, unknown>

/** One QR ticket iLink issued for the owner to scan. */
interface WeixinQrTicket {
  /** Opaque code the status poll asks about. */
  readonly qrcode: string
  /** Image the card shows, as iLink returned it. */
  readonly image: string
  /** When the card stops showing the code, in epoch milliseconds. */
  readonly expiresAt: number
}

/** The account one confirmed QR login signed in. */
interface WeixinLogin {
  /** Bot token every later call sends as a bearer token. */
  readonly token: string
  /** Base URL the signed-in bot answers on. */
  readonly baseUrl: string
  /** Account the card displays. */
  readonly account: string
  /** iLink user id of the owner who scanned the code. */
  readonly owner: string
}

/** One normalized inbound message with the reply handle iLink attached to it. */
interface WeixinInbound {
  /** Message for the bridge. */
  readonly message: ImInboundMessage
  /** Token that keeps a reply in this user's reply window; empty when absent. */
  readonly contextToken: string
}

/** Outcome of waiting for the owner to scan one QR code. */
type WeixinScan = WeixinLogin | 'expired' | 'stopped'

/** One iLink call that its own timeout ended; a long poll that timed out is simply asked again. */
class WeixinTimeoutError extends Error {
  /**
   * @param message - failure text.
   */
  constructor(message: string) {
    super(message)
    this.name = 'WeixinTimeoutError'
  }
}

/**
 * Text of one thrown value.
 * @param error - the thrown value.
 * @returns its message, or its string form.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read one unvalidated reply field as text.
 * @param value - the field value.
 * @returns the string, or an empty string for any other value.
 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Read one unvalidated reply field as an object.
 * @param value - the field value.
 * @returns the object, or undefined for a value that is not a plain record.
 */
function recordOf(value: unknown): WeixinReply | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as WeixinReply
}

/**
 * Read one unvalidated reply field as a list.
 * @param value - the field value.
 * @returns the items, or an empty list for any other value.
 */
function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

/**
 * Parse one iLink reply body.
 * @param text - response body text.
 * @returns the reply object, or undefined when the body was not a JSON object.
 */
function parseReply(text: string): WeixinReply | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_notJson) {
    // iLink answers some proxy failures with an HTML page instead of JSON.
    return undefined
  }
  return recordOf(parsed)
}

/**
 * Mint the per-request `X-WECHAT-UIN` header iLink expects.
 * @returns base64 of a random uint32 written as a decimal string.
 */
function randomUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
}

/**
 * Build the headers every iLink request sends.
 * @param token - bot token; empty on the QR endpoints, which take no token.
 * @returns the header record.
 */
function headersOf(token: string): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_CLIENT_VERSION),
    'content-type': 'application/json',
    'X-WECHAT-UIN': randomUin(),
    ...token === '' ? {} : { Authorization: `Bearer ${token}`, AuthorizationType: 'ilink_bot_token' },
  }
}

/**
 * Build one iLink API URL.
 * @param origin - signed-in base URL, or the QR origin before a login.
 * @param endpoint - API path below `ilink/bot/`, query string included.
 * @returns the complete URL with exactly one slash between origin and path.
 */
function urlOf(origin: string, endpoint: string): string {
  return `${origin.replace(/\/+$/, '')}/${API_PATH}${endpoint}`
}

/**
 * Read the refusal code of one iLink reply.
 * @param reply - the parsed reply.
 * @returns `ret` or `errcode`, or undefined when the reply carries neither.
 */
function refusalCode(reply: WeixinReply): number | undefined {
  const code = reply['ret'] ?? reply['errcode']
  return typeof code === 'number' ? code : undefined
}

/**
 * Whether one reply looks like a `getupdates` answer.
 * @param reply - the parsed reply.
 * @returns true when it carries a message list or an update cursor.
 */
function isUpdatesAnswer(reply: WeixinReply): boolean {
  return Array.isArray(reply['msgs'])
    || typeof reply['get_updates_buf'] === 'string'
    || typeof reply['sync_buf'] === 'string'
}

/**
 * Join the text parts of one inbound iLink message.
 * @param message - one inbound message.
 * @returns text items and voice transcripts joined by newlines, trimmed.
 */
function textOfItems(message: WeixinReply): string {
  const parts: string[] = []
  for (const value of listOf(message['item_list'])) {
    const item = recordOf(value)
    if (item === undefined) continue
    const type = item['type']
    if (type === 1) parts.push(textOf(recordOf(item['text_item'])?.['text']))
    else if (type === 3) parts.push(textOf(recordOf(item['voice_item'])?.['text']))
    // Images (2) and files (4) carry no text; this adapter is text only.
  }
  return parts.join('\n').trim()
}

/**
 * Normalize one entry of an updates answer's `msgs` list.
 * @param value - one unvalidated `msgs` entry.
 * @returns the message and its context token, or undefined when the entry is not a text message.
 */
function normalizeInbound(value: unknown): WeixinInbound | undefined {
  const message = recordOf(value)
  if (message === undefined) return undefined
  const userId = textOf(message['from_user_id'])
  if (userId === '') return undefined
  const text = textOfItems(message)
  if (text === '') return undefined
  const clientId = textOf(message['client_id'])
  return {
    message: {
      chatId: userId,
      chatKind: 'direct',
      senderId: userId,
      senderName: userId,
      messageId: clientId !== '' ? clientId : textOf(message['message_id']),
      text,
      mentioned: false,
    },
    contextToken: textOf(message['context_token']),
  }
}

/**
 * Read the signed-in account out of one confirmed QR answer.
 * @param reply - the confirmed `get_qrcode_status` answer.
 * @returns the token, base URL, account, and owner.
 */
function loginOf(reply: WeixinReply): WeixinLogin {
  return {
    token: textOf(reply['bot_token']),
    baseUrl: textOf(reply['baseurl']) || QR_ORIGIN,
    account: textOf(reply['ilink_bot_id']) || 'WeChat',
    owner: textOf(reply['ilink_user_id']),
  }
}

/**
 * Wait before showing a fresh QR code after one expired.
 * @param attempt - zero-based number of QR codes that stopped being accepted.
 * @returns the wait in milliseconds: 2 s for the first, 5 s afterwards.
 */
function qrRetryWait(attempt: number): number {
  return attempt === 0 ? 2_000 : 5_000
}

/**
 * Wait after one failed session start.
 * @param attempt - zero-based failure number.
 * @returns the wait in milliseconds: 250, then 1000, then 3000 while the network stays down.
 */
function startRetryWait(attempt: number): number {
  if (attempt === 0) return 250
  if (attempt === 1) return 1_000
  return 3_000
}

/**
 * Send one iLink request and parse its JSON reply.
 * @param env - adapter environment.
 * @param signal - connection lifetime.
 * @param url - complete request URL.
 * @param token - bot token; empty for the QR endpoints, which take no token.
 * @param payload - JSON body without `base_info`.
 * @param timeoutMs - how long the call may take, in milliseconds.
 * @returns the parsed reply object.
 * @throws WeixinTimeoutError when the call's own timeout ended it.
 * @throws Error when the request failed or the body was not a JSON object.
 */
async function request(
  env: ImAdapterEnv,
  signal: AbortSignal,
  url: string,
  token: string,
  payload: WeixinReply,
  timeoutMs: number,
): Promise<WeixinReply> {
  const timeout = new AbortController()
  const timer = setTimeout(() => { timeout.abort(new Error('WeChat did not answer in time')) }, timeoutMs)
  timer.unref()
  try {
    signal.throwIfAborted()
    const response = await env.fetch(url, {
      method: 'POST',
      headers: headersOf(token),
      body: JSON.stringify({ ...payload, base_info: { channel_version: CHANNEL_VERSION } }),
      signal: AbortSignal.any([signal, timeout.signal]),
    })
    signal.throwIfAborted()
    const reply = parseReply(await response.text())
    if (reply === undefined) throw new Error('WeChat answered an unreadable response')
    return reply
  } catch (error: unknown) {
    if (timeout.signal.aborted) throw new WeixinTimeoutError('WeChat did not answer in time')
    throw new Error(reasonOf(error))
  } finally {
    clearTimeout(timer)
  }
}

/** WeChat iLink adapter; the first connection signs in by QR code, later starts reuse the stored token. */
export const weixinAdapter: ImAdapter = {
  id: 'weixin',
  fields: [],

  check(_fields, _env) {
    // The card saves the connection after `connect` resolves and then polls the
    // status while a QR code is present, so checking must not start a login.
    return Promise.resolve({ account: 'WeChat' })
  },

  connect(_fields, env, handlers): Promise<ImTransport> {
    const lifetime = new AbortController()
    // A context token identifies the reply window of the running session, so it
    // lives with the transport rather than in durable state.
    const contextTokens = new Map<string, string>()
    let token = env.state.get('token') ?? ''
    let baseUrl = env.state.get('baseUrl') ?? QR_ORIGIN
    let activeUserId: string | undefined
    let stopped = false

    /** Reason every operation refused after the stop reports. */
    const stopReason = (): Error => new Error('weixin transport stopped')

    /** Whether the connection has stopped. */
    const halted = (): boolean => lifetime.signal.aborted

    /** Abort every call and wait this connection owns. */
    const halt = (): void => {
      if (stopped) return
      stopped = true
      env.signal.removeEventListener('abort', halt)
      lifetime.abort(stopReason())
    }
    env.signal.addEventListener('abort', halt, { once: true })
    if (env.signal.aborted) halt()

    /**
     * Wait one retry delay, ending at once when the connection stops.
     * @param ms - how long to wait, in milliseconds.
     */
    const pause = (ms: number): Promise<void> => new Promise<void>((resolve) => {
      const timer = setTimeout(finish, ms)
      timer.unref()
      /** Settle the wait and drop its timer. */
      function finish(): void {
        clearTimeout(timer)
        lifetime.signal.removeEventListener('abort', finish)
        resolve()
      }
      lifetime.signal.addEventListener('abort', finish, { once: true })
    })

    /**
     * Send one authenticated call to the signed-in base URL.
     * @param endpoint - API path below `ilink/bot/`.
     * @param payload - JSON body.
     * @param timeoutMs - how long the call may take, in milliseconds.
     */
    const call = (
      endpoint: string,
      payload: WeixinReply,
      timeoutMs = CALL_TIMEOUT_MS,
    ): Promise<WeixinReply> => request(env, lifetime.signal, urlOf(baseUrl, endpoint), token, payload, timeoutMs)

    /**
     * Send one unauthenticated call to the QR origin.
     * @param endpoint - API path below `ilink/bot/`, query string included.
     * @param payload - JSON body.
     * @param timeoutMs - how long the call may take, in milliseconds.
     */
    const qrCall = (
      endpoint: string,
      payload: WeixinReply,
      timeoutMs = CALL_TIMEOUT_MS,
    ): Promise<WeixinReply> => request(env, lifetime.signal, urlOf(QR_ORIGIN, endpoint), '', payload, timeoutMs)

    /** Ask iLink for one QR code the owner can scan. */
    const startQr = async (): Promise<WeixinQrTicket> => {
      const reply = await qrCall(`get_bot_qrcode?bot_type=${BOT_TYPE}`, { local_token_list: [] })
      const qrcode = textOf(reply['qrcode'])
      if (qrcode === '') throw new Error('WeChat did not return a QR code')
      return { qrcode, image: textOf(reply['qrcode_img_content']) || qrcode, expiresAt: Date.now() + QR_TTL_MS }
    }

    /**
     * Wait for the owner to scan one QR code.
     * @param qrcode - the code to ask iLink about.
     * @returns the confirmed login, `'expired'` when iLink stopped accepting the code, or `'stopped'`.
     */
    const awaitScan = async (qrcode: string): Promise<WeixinScan> => {
      for (;;) {
        let reply: WeixinReply
        try {
          reply = await qrCall(`get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, {}, POLL_TIMEOUT_MS)
        } catch (error: unknown) {
          if (halted()) return 'stopped'
          env.logger.warn(`weixin QR status poll failed: ${reasonOf(error)}`)
          await pause(QR_POLL_INTERVAL_MS)
          continue
        }
        const status = textOf(reply['status'])
        if (status === 'confirmed') return loginOf(reply)
        if (status === 'expired' || status === 'invalid') return 'expired'
        // `scaned`, `scaned_but_redirect`, `wait` and unknown statuses keep the code on screen.
      }
    }

    /**
     * Store the account one QR login confirmed.
     * @param login - the confirmed login.
     */
    const persistLogin = async (login: WeixinLogin): Promise<void> => {
      token = login.token
      baseUrl = login.baseUrl
      await env.state.set('token', login.token)
      await env.state.set('baseUrl', login.baseUrl)
      await env.state.set('account', login.account)
      await env.state.set('owner', login.owner)
      handlers.onAccount?.(login.account)
      handlers.onQr?.(undefined)
    }

    /**
     * Sign in by QR code, showing a fresh code when one expires.
     * @returns whether a login was stored.
     */
    const loginByQr = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < QR_LOGIN_ATTEMPTS; attempt += 1) {
        if (halted()) return false
        if (attempt > 0) await pause(qrRetryWait(attempt - 1))
        let ticket: WeixinQrTicket
        try {
          ticket = await startQr()
        } catch (error: unknown) {
          if (halted()) return false
          env.logger.warn(`weixin QR login failed: ${reasonOf(error)}`)
          handlers.onStatus('reconnecting', `WeChat could not start the QR login: ${reasonOf(error)}`)
          continue
        }
        handlers.onQr?.({ image: ticket.image, expiresAt: ticket.expiresAt })
        const scan = await awaitScan(ticket.qrcode)
        if (scan === 'stopped') return false
        if (scan === 'expired') {
          handlers.onQr?.(undefined)
          handlers.onStatus('reconnecting', 'WeChat QR code expired; scan again')
          continue
        }
        await persistLogin(scan)
        return true
      }
      env.logger.warn(`weixin QR login gave up after ${QR_LOGIN_ATTEMPTS} codes; start the connection again`)
      return false
    }

    /** Report a session the owner has to re-authorize and forget its token. */
    const sessionExpired = async (): Promise<void> => {
      handlers.onStatus('reconnecting', 'WeChat session expired; scan the QR code again')
      token = ''
      await env.state.set('token', '')
    }

    /**
     * Open the message session `getupdates` requires.
     * @returns whether the session opened; a refused session stops the connection.
     */
    const startSession = async (): Promise<boolean> => {
      for (let attempt = 0; ; attempt += 1) {
        if (halted()) return false
        try {
          const reply = await call('msg/notifystart', {})
          const code = refusalCode(reply)
          if (code === undefined || code === 0) return true
          if (code === SESSION_EXPIRED) {
            await sessionExpired()
            return false
          }
          env.logger.warn(`weixin session start answered ${code}`)
          handlers.onStatus('reconnecting', `WeChat did not start the session (${code})`)
          return false
        } catch (error: unknown) {
          if (halted()) return false
          env.logger.warn(`weixin session start failed: ${reasonOf(error)}`)
          handlers.onStatus('reconnecting', `WeChat could not start the session: ${reasonOf(error)}`)
          await pause(startRetryWait(attempt))
        }
      }
    }

    /** Consume the `getupdates` long poll until the connection stops or iLink refuses it. */
    const poll = async (): Promise<void> => {
      for (;;) {
        if (halted()) return
        let reply: WeixinReply
        try {
          reply = await call('getupdates', { get_updates_buf: env.state.get('cursor') ?? '' }, POLL_TIMEOUT_MS)
        } catch (error: unknown) {
          if (halted()) return
          if (error instanceof WeixinTimeoutError) continue
          env.logger.warn(`weixin poll failed: ${reasonOf(error)}`)
          handlers.onStatus('reconnecting', `WeChat poll failed: ${reasonOf(error)}`)
          await pause(POLL_RETRY_WAIT_MS)
          continue
        }
        const code = refusalCode(reply)
        if (code !== undefined && code !== 0) {
          if (code === SESSION_EXPIRED) {
            await sessionExpired()
            return
          }
          if (SESSION_REFUSED.includes(code)) {
            env.logger.warn(`weixin poll stopped: WeChat answered ${code}`)
            handlers.onStatus('reconnecting', `WeChat answered ${code}`)
            return
          }
          env.logger.warn(`weixin getupdates answered ${code}`)
          await pause(POLL_RETRY_WAIT_MS)
          continue
        }
        if (!isUpdatesAnswer(reply)) {
          env.logger.warn('weixin getupdates answered an unreadable response')
          await pause(POLL_RETRY_WAIT_MS)
          continue
        }
        handlers.onStatus('ready')
        for (const value of listOf(reply['msgs'])) {
          const inbound = normalizeInbound(value)
          if (inbound === undefined) continue
          activeUserId = inbound.message.chatId
          if (inbound.contextToken !== '') contextTokens.set(activeUserId, inbound.contextToken)
          try {
            await handlers.onMessage(inbound.message)
          } catch (error: unknown) {
            env.logger.warn(`weixin message was not delivered: ${reasonOf(error)}`)
          }
        }
        if (halted()) return
        const cursor = textOf(reply['get_updates_buf'])
        if (cursor !== '') await env.state.set('cursor', cursor)
      }
    }

    /** Sign in when needed, open the session, and poll until the connection stops. */
    const run = async (): Promise<void> => {
      if (token === '' && !await loginByQr()) return
      if (!await startSession()) return
      await poll()
    }
    void run().catch((error: unknown) => { env.logger.warn(`weixin connection failed: ${reasonOf(error)}`) })

    /**
     * Send one text chunk to the chat that wrote last.
     * @param userId - user the reply goes to.
     * @param chunk - text of one message.
     * @returns the client id iLink was given for the message.
     */
    const sendChunk = async (userId: string, chunk: string): Promise<string> => {
      const clientId = `im-${randomBytes(8).toString('hex')}`
      const contextToken = contextTokens.get(userId)
      const reply = await call('sendmessage', {
        msg: {
          from_user_id: '',
          to_user_id: userId,
          client_id: clientId,
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text: chunk } }],
          ...contextToken === undefined ? {} : { context_token: contextToken },
        },
      })
      const code = refusalCode(reply)
      if (code !== undefined && code !== 0) {
        throw new PermanentSendError(`WeChat refused the reply (${textOf(reply['errmsg']) || code})`)
      }
      return clientId
    }

    /**
     * Send Markdown to the chat that wrote last.
     * @param text - Markdown output of the assistant.
     * @returns the platform message identity of the last chunk.
     */
    const send = async (text: string): Promise<ImSendResult> => {
      if (halted()) throw stopReason()
      if (token === '') throw new Error('WeChat has no session; scan the QR code again')
      const userId = activeUserId
      if (userId === undefined) throw new Error('WeChat has no chat to answer yet')
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) messageId = await sendChunk(userId, chunk)
      return messageId === undefined ? {} : { messageId }
    }

    /** Show a typing indicator to the chat that wrote last, ignoring any refusal. */
    const typing = async (): Promise<void> => {
      const userId = activeUserId
      if (userId === undefined) return
      try {
        const ticket = textOf((await call('getconfig', { ilink_user_id: userId }))['typing_ticket'])
        if (ticket !== '') await call('sendtyping', { ilink_user_id: userId, typing_ticket: ticket, status: 1 })
      } catch (_refused) {
        // A refused typing indicator must not fail the turn.
      }
    }

    return Promise.resolve({
      send,
      typing,
      stop: () => {
        halt()
        return Promise.resolve()
      },
    })
  },
}
