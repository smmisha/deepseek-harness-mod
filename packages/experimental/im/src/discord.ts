/**
 * Discord adapter: one Gateway WebSocket for inbound messages and the REST API
 * for `check` and outbound sends. Outbound text answers the chat of the last
 * delivered message, chunked to Discord's per-message limit. A 4xx refusal other
 * than a rate limit is permanent, so the bridge surfaces it as a connection
 * error instead of retrying it.
 * @module @deepseek-ai/dsh-im/discord
 */

import { chunkMarkdown } from './format.ts'
import { gatewayLifetime, openGatewayClient, type GatewayClient, type GatewayPayload } from './gateway-client.ts'
import { PermanentSendError, withRetry } from './retry.ts'
import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImSendResult, ImTransport } from './types.ts'

/** Discord REST origin; every request appends its path. */
const API = 'https://discord.com/api/v10'
/** Gateway used when `/gateway/bot` names no usable URL. */
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json'
/** Gateway intents: guilds, guild messages, direct messages, and message content. */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)
/** Discord's per-message text limit, in characters. */
const TEXT_LIMIT = 2000
/** Identify properties Discord logs with the connection. */
const PROPERTIES = { os: process.platform, browser: 'unknown', device: 'unknown' } as const

/** One Discord user: a message author, a mention, or the bot account. */
interface DiscordUser {
  /** User identity. */
  readonly id?: string
  /** Display handle. */
  readonly username?: string
  /** Whether the user is a bot. */
  readonly bot?: boolean
}

/** Fields the adapter reads out of one dispatch payload. */
interface DiscordPayload extends GatewayPayload {
  /** Bot account from READY. */
  readonly user?: DiscordUser
  /** Message identity on MESSAGE_CREATE. */
  readonly id?: string
  /** Channel identity on MESSAGE_CREATE. */
  readonly channel_id?: string
  /** Guild identity; absent in a direct message. */
  readonly guild_id?: string
  /** Channel the message was sent in, when Discord reports one. */
  readonly channel?: { readonly name?: string }
  /** Message text. */
  readonly content?: string
  /** Message author. */
  readonly author?: DiscordUser
  /** Users the message mentions. */
  readonly mentions?: readonly DiscordUser[]
}

/** One REST answer the adapter reads. */
interface DiscordAnswer {
  /** Resource identity: the sent message, or the bot user the token belongs to. */
  readonly id?: string
  /** Bot handle on `/users/@me`. */
  readonly username?: string
  /** Whether the token belongs to a bot account. */
  readonly bot?: boolean
  /** Refusal text. */
  readonly message?: string
  /** Gateway address on `/gateway/bot`. */
  readonly url?: string
}

/**
 * Read the connection's bot token.
 * @param fields - connection field values.
 * @returns the trimmed token, or an empty string when the owner pasted none.
 */
function tokenOf(fields: Readonly<Record<string, string>>): string {
  return (fields.token ?? '').trim()
}

/**
 * Turn one REST refusal into the error its caller reports.
 * @param status - HTTP status of the refusal.
 * @param body - parsed refusal body.
 * @returns a permanent error for a 4xx refusal other than a rate limit, a transient error otherwise.
 */
function failureOf(status: number, body: DiscordAnswer): Error {
  const message = body.message || `Discord answered ${status}`
  return status >= 400 && status < 500 && status !== 429 ? new PermanentSendError(message) : new Error(message)
}

/**
 * Run one REST call.
 * @param env - adapter environment.
 * @param token - bot token.
 * @param path - path under the REST origin.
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
): Promise<DiscordAnswer> {
  const response = await env.fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  const answer: DiscordAnswer = text === '' ? {} : JSON.parse(text) as DiscordAnswer
  if (!response.ok) throw failureOf(response.status, answer)
  return answer
}

/**
 * Add the gateway protocol version and JSON encoding Discord's answer may omit.
 * @param url - gateway address Discord named.
 * @returns the address a socket opens, or the public gateway when the answer is not a URL.
 */
function gatewayAddressOf(url: string): string {
  try {
    const address = new URL(url)
    address.searchParams.set('v', '10')
    address.searchParams.set('encoding', 'json')
    return address.href
  } catch (_invalid) {
    return GATEWAY
  }
}

/**
 * Resolve the gateway URL, falling back to the public gateway when Discord does
 * not name one or the call fails.
 * @param env - adapter environment.
 * @param token - bot token.
 * @returns the gateway address to open.
 */
async function gatewayOf(env: ImAdapterEnv, token: string): Promise<string> {
  try {
    const url = (await request(env, token, '/gateway/bot', 'GET')).url
    return url === undefined || url === '' ? GATEWAY : gatewayAddressOf(url)
  } catch (_unavailable) {
    return GATEWAY
  }
}

/**
 * Remove the bot's mention markup from one message.
 * @param text - message text.
 * @param selfId - the bot's user id, learned from READY.
 * @returns the text without `<@id>` or `<@!id>`, with surrounding whitespace removed.
 */
function stripMention(text: string, selfId: string): string {
  return text.replaceAll(`<@${selfId}>`, '').replaceAll(`<@!${selfId}>`, '').trim()
}

/**
 * Normalize one MESSAGE_CREATE payload for the bridge.
 * @param payload - the dispatch payload.
 * @param selfId - the bot's user id, learned from READY.
 * @returns the normalized message, or undefined for a message the adapter must not deliver.
 */
function normalizeMessage(payload: DiscordPayload, selfId: string): ImInboundMessage | undefined {
  const author = payload.author
  const channelId = payload.channel_id
  const messageId = payload.id
  if (author === undefined || author.bot === true || channelId === undefined || messageId === undefined) return undefined
  const direct = payload.guild_id === undefined
  const mentioned = !direct && (payload.mentions ?? []).some(user => user.id === selfId)
  const senderId = author.id ?? ''
  const text = payload.content ?? ''
  const title = payload.channel?.name
  return {
    chatId: channelId,
    chatKind: direct ? 'direct' : 'group',
    ...(title === undefined ? {} : { chatTitle: title }),
    senderId,
    senderName: author.username ?? senderId,
    messageId,
    text: mentioned ? stripMention(text, selfId) : text,
    mentioned,
  }
}

/** Discord adapter: Gateway inbound, chunked REST outbound. */
export const discordAdapter: ImAdapter = {
  id: 'discord',
  fields: [{ key: 'token', secret: true }],

  async check(fields, env) {
    const token = tokenOf(fields)
    if (token === '') throw new Error('Paste the bot token first')
    const me = await request(env, token, '/users/@me', 'GET')
    const id = me.id
    const username = me.username
    if (me.bot !== true) throw new Error('This token does not belong to a Discord bot')
    if (id === undefined) throw new Error('Discord did not say who this token belongs to')
    return { account: username === undefined ? id : `@${username}` }
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const token = tokenOf(fields)
    if (token === '') return Promise.reject(new Error('Paste the bot token first'))
    let selfId = ''
    let activeChat: string | undefined
    let resumeUrl: string | undefined
    let client: GatewayClient | undefined

    const deliver = async (payload: DiscordPayload): Promise<void> => {
      const message = normalizeMessage(payload, selfId)
      if (message === undefined) return
      activeChat = message.chatId
      await handlers.onMessage(message)
    }

    const start = (signal: AbortSignal): void => {
      void (async (): Promise<void> => {
        const url = await gatewayOf(env, token)
        if (signal.aborted) return
        client = openGatewayClient({
          url, token, tokenPrefix: '', intents: INTENTS, properties: PROPERTIES,
          reconnectUrl: () => resumeUrl,
          signal, logger: env.logger, subject: 'Discord',
          onReady: (payload) => {
            const ready = payload as DiscordPayload
            selfId = ready.user?.id ?? ''
            resumeUrl = typeof ready.resume_gateway_url === 'string' ? ready.resume_gateway_url : undefined
            handlers.onStatus('ready')
          },
          onResumed: () => { handlers.onStatus('ready') },
          onDispatch: (name, payload) => {
            if (name !== 'MESSAGE_CREATE') return
            void deliver(payload as DiscordPayload).catch((error: unknown) => {
              env.logger.warn(`Discord message was not delivered: ${error instanceof Error ? error.message : String(error)}`)
            })
          },
          onReconnect: (reason) => { handlers.onStatus('reconnecting', reason) },
        })
      })()
    }

    const lifetime = gatewayLifetime({
      env, start, onStop: () => { client?.stop() }, reason: 'discord transport stopped',
    })

    const targetChat = (): string => {
      if (activeChat === undefined) throw new Error('Discord has no chat to answer yet')
      return activeChat
    }

    const send = async (text: string): Promise<ImSendResult> => {
      lifetime.signal.throwIfAborted()
      const chatId = targetChat()
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) {
        const answer = await withRetry(
          () => request(env, token, `/channels/${chatId}/messages`, 'POST', { content: chunk }),
          lifetime.signal,
        )
        if (answer.id !== undefined) messageId = answer.id
      }
      return messageId === undefined ? {} : { messageId }
    }

    const typing = async (): Promise<void> => {
      try {
        await request(env, token, `/channels/${targetChat()}/typing`, 'POST')
      } catch (_refused) {
        // A refused typing indicator must not fail the turn.
      }
    }

    return Promise.resolve({ send, typing, stop: () => lifetime.stop() })
  },
}
