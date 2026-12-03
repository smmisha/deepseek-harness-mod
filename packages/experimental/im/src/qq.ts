/**
 * QQ open-platform adapter: an app access token from the app id and client
 * secret, then a Discord-like gateway (hello, heartbeat, identify, resume,
 * reconnect, invalid session) for C2C and group `@` messages. Outbound text is
 * converted to QQ Markdown, chunked to the platform limit, and sent as a passive
 * reply that reuses the inbound `msg_id` with a climbing `msg_seq`. A refusal
 * outside the reply window or over quota is permanent.
 *
 * The access token is fetched once per connection: QQ answers with a refusal
 * when it is no longer accepted, which ends the connection instead of resuming
 * it. Token refresh is deferred.
 * @module @deepseek-ai/dsh-im/qq
 */

import { chunkMarkdown, toPlain } from './format.ts'
import { gatewayLifetime, openGatewayClient, type GatewayClient, type GatewayPayload } from './gateway-client.ts'
import { toQqMarkdown } from './qq-markdown.ts'
import { PermanentSendError, retryDelay, retryWait } from './retry.ts'
import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImSendResult, ImTransport } from './types.ts'

/** QQ OpenAPI origin. */
const API = 'https://api.sgroup.qq.com'
/** QQ token origin. */
const TOKEN_API = 'https://bots.qq.com'
/** QQ's per-message text limit, in characters. */
const TEXT_LIMIT = 2000
/** Gateway intents: group and C2C messages. */
const INTENTS = 1 << 25
/** Business code QQ answers when it refuses a Markdown message body. */
const NO_MARKDOWN = 40034090
/** Refusal reasons that retrying the same request cannot fix. */
const PERMANENT_REASON = /reply.*window|quota|frequency|超过|逾期/i
/** Identify properties QQ logs with the connection. */
const PROPERTIES = { os: process.platform, browser: 'unknown', device: 'unknown' } as const

/** One QQ user in a dispatch payload. */
interface QqAuthor {
  /** C2C user identity. */
  readonly user_openid?: string
  /** Group member identity. */
  readonly member_openid?: string
}

/** Fields the adapter reads out of one dispatch payload. */
interface QqPayload extends GatewayPayload {
  /** Message identity. */
  readonly id?: string
  /** Message text. */
  readonly content?: string
  /** Message author. */
  readonly author?: QqAuthor
  /** Group identity. */
  readonly group_openid?: string
}

/** One access-token answer. */
interface TokenAnswer {
  /** Bearer token; absent on a refusal. */
  readonly access_token?: string
  /** Alternate refusal text. */
  readonly error?: string
  /** Human refusal reason. */
  readonly error_reason?: string
}

/** One QQ OpenAPI answer: a result, or a refusal carrying a business code. */
interface ApiAnswer {
  /** Sent message identity. */
  readonly id?: string
  /** Gateway address on a gateway answer. */
  readonly url?: string
  /** Business code, present on a refusal that answers HTTP 200. */
  readonly code?: number
  /** Alternate business code field. */
  readonly err_code?: number
  /** Refusal text. */
  readonly message?: string
  /** Alternate refusal text. */
  readonly error?: string
}

/** One bot-profile answer. */
interface ProfileAnswer {
  /** Bot username, when QQ reports one. */
  readonly username?: string
}

/** Target of the next reply: the chat and the inbound message it answers. */
interface QqChat {
  /** Chat identity: a user openid for a direct chat, a group openid for a group. */
  readonly key: string
  /** Direct chat or group. */
  readonly kind: 'direct' | 'group'
  /** Inbound message identity used as the passive reply's `msg_id`. */
  readonly msgId: string
}

/** One QQ OpenAPI refusal with the fields the send path classifies. */
class QqApiError extends Error {
  /**
   * @param message - QQ's failure text.
   * @param status - HTTP status of the refusal.
   * @param bizCode - QQ business code, when the answer carried one.
   * @param retryAfterMs - advertised rate-limit wait, when the answer carried one.
   */
  constructor(
    message: string,
    readonly status: number,
    readonly bizCode: number | undefined,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message)
    this.name = 'QqApiError'
  }

  /** Whether retrying the same request cannot succeed. */
  get permanent(): boolean {
    return permanentStatus(this.status) || PERMANENT_REASON.test(this.message)
  }
}

/**
 * Read the connection's app id.
 * @param fields - connection field values.
 * @returns the trimmed app id, or an empty string when the owner pasted none.
 */
function appIdOf(fields: Readonly<Record<string, string>>): string {
  return (fields.appId ?? '').trim()
}

/**
 * Read the connection's client secret.
 * @param fields - connection field values.
 * @returns the trimmed secret, or an empty string when the owner pasted none.
 */
function secretOf(fields: Readonly<Record<string, string>>): string {
  return (fields.appSecret ?? '').trim()
}

/**
 * Whether one HTTP status makes a refusal permanent: any 4xx except a rate limit.
 * @param status - HTTP status of the refusal.
 * @returns true when retrying the same request cannot succeed.
 */
function permanentStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429
}

/**
 * Diagnostic text of one thrown value.
 * @param error - the thrown value.
 * @returns its message, or the value rendered as text.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Turn one QQ OpenAPI refusal into the error the caller classifies.
 * @param response - the HTTP response.
 * @param answer - the parsed refusal body.
 * @returns the refusal, with its business code and advertised rate-limit wait.
 */
function refusalOf(response: Response, answer: ApiAnswer): QqApiError {
  const message = answer.message || answer.error || `QQ answered ${response.status}`
  const retryAfterSeconds = Number(response.headers.get('retry-after'))
  const retryAfterMs = retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : undefined
  return new QqApiError(message, response.status, answer.code ?? answer.err_code, retryAfterMs)
}

/**
 * Turn one send failure into the error the bridge classifies.
 * @param error - the thrown value.
 * @returns a permanent error for a refusal retrying cannot fix, the original error otherwise.
 */
function sendErrorOf(error: unknown): Error {
  if (!(error instanceof QqApiError)) return error instanceof Error ? error : new Error(String(error))
  return error.permanent ? new PermanentSendError(error.message) : error
}

/**
 * Run one QQ OpenAPI call.
 * @param env - adapter environment.
 * @param token - app access token.
 * @param path - path under the OpenAPI origin.
 * @param method - HTTP method of the call.
 * @param body - JSON request body, when the call carries one.
 * @returns the parsed answer.
 */
async function request(
  env: ImAdapterEnv,
  token: string,
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
): Promise<ApiAnswer> {
  const response = await env.fetch(`${API}${path}`, {
    method,
    headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  const answer: ApiAnswer = text === '' ? {} : JSON.parse(text) as ApiAnswer
  if (!response.ok || answer.code !== undefined) throw refusalOf(response, answer)
  return answer
}

/**
 * Fetch one app access token.
 * @param appId - QQ app id.
 * @param appSecret - QQ client secret.
 * @param env - adapter environment.
 * @returns the bearer token.
 */
async function appToken(appId: string, appSecret: string, env: ImAdapterEnv): Promise<string> {
  const response = await env.fetch(`${TOKEN_API}/app/getAppAccessToken`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
  })
  const text = await response.text()
  const answer: TokenAnswer = text === '' ? {} : JSON.parse(text) as TokenAnswer
  const token = answer.access_token
  if (token !== undefined) return token
  const message = answer.error_reason || answer.error || `QQ answered ${response.status}`
  if (permanentStatus(response.status)) throw new PermanentSendError(message)
  throw new Error(message)
}

/**
 * Read the bot profile behind one token; QQ does not require the call, so a
 * failure only means the account name is unknown.
 * @param env - adapter environment.
 * @param token - app access token.
 * @returns the profile, or undefined when QQ did not answer.
 */
async function profileOf(env: ImAdapterEnv, token: string): Promise<ProfileAnswer | undefined> {
  try {
    const response = await env.fetch(`${API}/users/@me`, {
      method: 'GET',
      headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
    })
    return JSON.parse(await response.text()) as ProfileAnswer
  } catch (_unavailable) {
    return undefined
  }
}

/**
 * Normalize one C2C or group `@` message for the bridge.
 * @param payload - the dispatch payload.
 * @param direct - whether the dispatch was a C2C message.
 * @returns the normalized message, or undefined for a message without an identifiable sender and chat.
 */
function normalizeMessage(payload: QqPayload, direct: boolean): ImInboundMessage | undefined {
  const author = payload.author
  if (author === undefined) return undefined
  const chatId = direct ? author.user_openid : payload.group_openid
  const senderId = direct ? author.user_openid : author.member_openid
  const messageId = payload.id
  if (chatId === undefined || senderId === undefined || messageId === undefined) return undefined
  return {
    chatId,
    chatKind: direct ? 'direct' : 'group',
    senderId,
    senderName: senderId,
    messageId,
    text: (payload.content ?? '').trim(),
    mentioned: !direct,
  }
}

/** QQ open-platform adapter: gateway inbound, passive replies outbound. */
export const qqAdapter: ImAdapter = {
  id: 'qq',
  fields: [{ key: 'appId', secret: false }, { key: 'appSecret', secret: true }],

  async check(fields, env) {
    const appId = appIdOf(fields)
    const appSecret = secretOf(fields)
    if (appId === '' || appSecret === '') throw new Error('Paste the app id and client secret first')
    const token = await appToken(appId, appSecret, env)
    const profile = await profileOf(env, token)
    const username = profile?.username
    return { account: username === undefined ? appId : `@${username}` }
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const appId = appIdOf(fields)
    const appSecret = secretOf(fields)
    if (appId === '' || appSecret === '') return Promise.reject(new Error('Paste the app id and client secret first'))
    let token = ''
    let activeChat: QqChat | undefined
    let client: GatewayClient | undefined
    const sequences = new Map<string, number>()

    const refuse = (error: Error): void => {
      env.logger.warn(`qq connection stopped: ${error.message}`)
      handlers.onStatus('reconnecting', error.message)
    }

    const dispatch = async (name: string, payload: QqPayload): Promise<void> => {
      const direct = name === 'C2C_MESSAGE_CREATE'
      if (!direct && name !== 'GROUP_AT_MESSAGE_CREATE') return
      const message = normalizeMessage(payload, direct)
      if (message === undefined) return
      activeChat = { key: message.chatId, kind: message.chatKind, msgId: message.messageId }
      await handlers.onMessage(message)
    }

    const start = (signal: AbortSignal): void => {
      void (async (): Promise<void> => {
        let attempt = 0
        while (!signal.aborted) {
          try {
            token = await appToken(appId, appSecret, env)
            const url = (await request(env, token, '/gateway', 'GET')).url ?? ''
            if (url === '') throw new PermanentSendError('QQ refused the gateway')
            client = openGatewayClient({
              url, token, tokenPrefix: 'QQBot ', intents: INTENTS, properties: PROPERTIES,
              identifyExtra: { shard: [0, 1] },
              signal, logger: env.logger, subject: 'QQ',
              onReady: () => { handlers.onStatus('ready') },
              onResumed: () => { handlers.onStatus('ready') },
              onDispatch: (name, payload) => {
                void dispatch(name, payload as QqPayload).catch((error: unknown) => {
                  env.logger.warn(`QQ event was not delivered: ${reasonOf(error)}`)
                })
              },
              onReconnect: (reason) => { handlers.onStatus('reconnecting', reason) },
            })
            return
          } catch (error: unknown) {
            if (error instanceof PermanentSendError || (error instanceof QqApiError && error.permanent)) {
              refuse(error)
              return
            }
            handlers.onStatus('reconnecting', reasonOf(error))
            await retryWait(retryDelay(attempt))
            attempt += 1
          }
        }
      })()
    }

    const lifetime = gatewayLifetime({
      env, start, onStop: () => { client?.stop() }, reason: 'qq transport stopped',
    })

    const targetChat = (): QqChat => {
      const chat = activeChat
      if (chat === undefined) throw new Error('QQ has no chat to answer yet')
      return chat
    }

    const nextSeq = (msgId: string): number => {
      const seq = (sequences.get(msgId) ?? 0) + 1
      sequences.set(msgId, seq)
      return seq
    }

    const post = async (path: string, body: Record<string, unknown>): Promise<ApiAnswer> => {
      for (;;) {
        lifetime.signal.throwIfAborted()
        try {
          return await request(env, token, path, 'POST', body)
        } catch (error: unknown) {
          if (!(error instanceof QqApiError) || error.retryAfterMs === undefined) throw error
          await retryWait(error.retryAfterMs)
        }
      }
    }

    const sendPart = async (chat: QqChat, chunk: string): Promise<ApiAnswer> => {
      const path = chat.kind === 'direct' ? `/v2/users/${chat.key}/messages` : `/v2/groups/${chat.key}/messages`
      const reply = { msg_id: chat.msgId, msg_seq: nextSeq(chat.msgId) }
      try {
        return await post(path, { markdown: { content: chunk }, msg_type: 2, ...reply })
      } catch (error: unknown) {
        if (!(error instanceof QqApiError) || error.bizCode !== NO_MARKDOWN) throw sendErrorOf(error)
        try {
          return await post(path, { content: toPlain(chunk), msg_type: 0, ...reply })
        } catch (plainError: unknown) {
          throw sendErrorOf(plainError)
        }
      }
    }

    const send = async (text: string): Promise<ImSendResult> => {
      lifetime.signal.throwIfAborted()
      const chat = targetChat()
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(toQqMarkdown(text), TEXT_LIMIT)) {
        const answer = await sendPart(chat, chunk)
        if (answer.id !== undefined) messageId = answer.id
      }
      return messageId === undefined ? {} : { messageId }
    }

    return Promise.resolve({ send, stop: () => lifetime.stop() })
  },
}
