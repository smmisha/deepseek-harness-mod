/**
 * Telegram Bot API adapter: `getUpdates` long polling inbound, chunked
 * `sendMessage` outbound. Every HTTP call is owned by one AbortController, so
 * stopping the transport cancels a pending long poll instead of leaving it to
 * collide with the next start.
 * @module @deepseek-ai/dsh-im/telegram
 */

import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImTransport } from './types.ts'
import { chunkTelegram } from './format.ts'
import { PermanentSendError, retryDelay, retryWait, withRetry } from './retry.ts'

/** Cloud Bot API origin; every call appends `/bot<token>/<method>`. */
const API = 'https://api.telegram.org'
/** Telegram's per-message text limit, in characters. */
const TEXT_LIMIT = 4096
/** Seconds one `getUpdates` long poll is held open by the Bot API. */
const POLL_TIMEOUT = 50
/** Updates the adapter asks for; callback queries are requested but not handled. */
const UPDATES = ['message', 'callback_query']
/** Longest rate-limit wait the adapter honors, in seconds. */
const MAX_RETRY_AFTER_S = 30
/** JSON request headers every Bot API call sends. */
const JSON_HEADERS = { 'content-type': 'application/json' }
/** A `bot_command` addressed to another bot must not look like a command to this one. */
const COMMAND_ADDRESSED = /^\/\w+@/
/** Telegram rejects unparseable entities with this description; the chunk is resent as plain text. */
const PARSE_ENTITIES = /parse entities/i

/** One Bot API chat. */
interface TelegramChat {
  readonly id: number
  readonly type: string
  readonly title?: string
}

/** One Bot API user. */
interface TelegramUser {
  readonly id: number
  readonly first_name?: string
  readonly last_name?: string
  readonly username?: string
  readonly is_bot?: boolean
}

/** One message entity the adapter inspects for a bot mention. */
interface TelegramEntity {
  readonly type: string
  readonly offset: number
  readonly length: number
}

/** One inbound Bot API message. */
interface TelegramMessage {
  readonly message_id: number
  readonly chat: TelegramChat
  readonly from?: TelegramUser
  readonly text?: string
  readonly entities?: readonly TelegramEntity[]
  readonly reply_to_message?: { readonly from?: TelegramUser }
}

/** One Bot API update; only message updates are handled. */
interface TelegramUpdate {
  readonly update_id: number
  readonly message?: TelegramMessage
}

/** One accepted `sendMessage` result. */
interface TelegramSentMessage {
  readonly message_id: number
}

/** A Bot API response that carried a result. */
interface TelegramSuccessBody {
  readonly ok: true
  readonly result: unknown
}

/** A Bot API refusal; `error_code` is always present on one. */
interface TelegramErrorBody {
  readonly ok: false
  readonly error_code: number
  readonly description: string
  /** Present on rate-limit refusals. */
  readonly parameters: { readonly retry_after: number }
}

/** One Bot API response body. */
type TelegramBody = TelegramSuccessBody | TelegramErrorBody

/**
 * Read the connection's bot token.
 * @param fields - connection field values.
 * @returns the trimmed token, or an empty string when the owner pasted none.
 */
function tokenOf(fields: Readonly<Record<string, string>>): string {
  return (fields.token ?? '').trim()
}

/**
 * Read the account a `getMe` result names.
 * @param result - the `getMe` result.
 * @returns the account as `@username`.
 */
function accountOf(result: unknown): string {
  const me = result as Partial<TelegramUser>
  if (typeof me.id !== 'number' || typeof me.username !== 'string') {
    throw new Error('Telegram did not say who this token belongs to')
  }
  return `@${me.username}`
}

/**
 * Resolve one sender's display name.
 * @param sender - the message sender, when Telegram reported one.
 * @returns the full name, the `@username`, or the numeric id.
 */
function senderNameOf(sender: TelegramUser | undefined): string {
  if (sender === undefined) return ''
  const fullName = [sender.first_name, sender.last_name].filter(Boolean).join(' ').trim()
  if (fullName !== '') return fullName
  if (sender.username !== undefined) return `@${sender.username}`
  return String(sender.id)
}

/**
 * Read the stored poll offset.
 * @param cursor - the durable adapter value, when a previous start stored one.
 * @returns the offset to ask `getUpdates` from.
 */
function offsetOf(cursor: string | undefined): number {
  return cursor === undefined ? 0 : Number(cursor)
}

/**
 * Remove the bot's mention from a group message.
 * @param text - the message text.
 * @param selfName - the bot's account, as `@username`.
 * @returns the text without the mention and with collapsed whitespace.
 */
function stripBotMention(text: string, selfName: string): string {
  return text.replaceAll(selfName, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * Whether one message entity addresses the bot.
 * @param entities - the message's entities, when it has any.
 * @param raw - the message text.
 * @param selfName - the bot's account, as `@username`.
 * @returns true for an exact bot-mention entity.
 */
function entitiesMention(entities: readonly TelegramEntity[] | undefined, raw: string, selfName: string): boolean {
  if (entities === undefined) return false
  return entities.some(entity =>
    entity.type === 'mention' && raw.slice(entity.offset, entity.offset + entity.length) === selfName)
}

/**
 * Whether one message replies to a message the bot sent.
 * @param reply - the replied-to message, when there is one.
 * @param selfName - the bot's account, as `@username`.
 * @returns true for a reply to this bot.
 */
function repliesToBot(reply: { readonly from?: TelegramUser } | undefined, selfName: string): boolean {
  if (reply === undefined) return false
  const sender = reply.from
  if (sender === undefined) return false
  return sender.is_bot === true && sender.username === selfName.slice(1)
}

/**
 * Whether one group message is a command addressed to the bot.
 * @param raw - the message text.
 * @param selfName - the bot's account, as `@username`.
 * @returns true for `/command@bot` regardless of the mention's case.
 */
function commandsBot(raw: string, selfName: string): boolean {
  return COMMAND_ADDRESSED.test(raw) && raw.toLowerCase().includes(selfName.toLowerCase())
}

/**
 * Whether one group message addressed the bot through any supported form.
 * @param message - the inbound message.
 * @param raw - the message text.
 * @param selfName - the bot's account, as `@username`.
 * @returns true when the message mentions the bot.
 */
function mentionedInGroup(message: TelegramMessage, raw: string, selfName: string): boolean {
  if (entitiesMention(message.entities, raw, selfName)) return true
  if (raw.includes(selfName)) return true
  if (repliesToBot(message.reply_to_message, selfName)) return true
  return commandsBot(raw, selfName)
}

/**
 * Normalize one Bot API message for the bridge.
 * @param message - the inbound message.
 * @param selfName - the bot's account, as `@username`.
 * @returns the normalized message, or undefined when it carries no text.
 */
function normalizeMessage(message: TelegramMessage, selfName: string): ImInboundMessage | undefined {
  const raw = message.text
  if (raw === undefined) return undefined
  const chatKind = message.chat.type === 'private' ? 'direct' : 'group'
  const sender = message.from
  const title = message.chat.title
  return {
    chatId: String(message.chat.id),
    chatKind,
    ...(title === undefined ? {} : { chatTitle: title }),
    senderId: sender === undefined ? '' : String(sender.id),
    senderName: senderNameOf(sender),
    messageId: String(message.message_id),
    text: chatKind === 'group' ? stripBotMention(raw, selfName) : raw,
    mentioned: chatKind === 'group' && mentionedInGroup(message, raw, selfName),
  }
}

/**
 * Wait out one Bot API rate-limit refusal, ending early when the transport stops.
 * @param seconds - the refusal's `retry_after` value.
 * @param signal - the call's abort signal.
 */
async function waitForRetryAfter(seconds: number, signal: AbortSignal): Promise<void> {
  let abort: (reason: unknown) => void
  const refused = new Promise<never>((_resolve, reject) => {
    abort = reject
  })
  /**
   * Settle the wait with the abort reason.
   */
  function onAbort(): void {
    abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await Promise.race([refused, retryWait(Math.min(seconds, MAX_RETRY_AFTER_S) * 1000)])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Read one Bot API response body.
 * @param response - the HTTP response.
 * @returns the parsed body.
 */
async function readBody(response: Response): Promise<TelegramBody> {
  const body = await response.json() as TelegramBody
  return body
}

/**
 * Run one one-shot Bot API call, used by `check` before a connection exists.
 * @param env - adapter environment.
 * @param url - complete call URL.
 * @param params - JSON request body.
 * @returns the parsed response body.
 */
async function request(env: ImAdapterEnv, url: string, params: Record<string, unknown>): Promise<TelegramBody> {
  const response = await env.fetch(url, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(params),
  })
  return await readBody(response)
}

/**
 * Read the message identity out of one accepted send.
 * @param result - the `sendMessage` result.
 * @returns the platform message id.
 */
function sentMessageId(result: unknown): number {
  return (result as TelegramSentMessage).message_id
}

/** Telegram Bot API adapter; long-polls while connected and answers the last chat that wrote. */
export const telegramAdapter: ImAdapter = {
  id: 'telegram',
  fields: [{ key: 'token', secret: true }],

  async check(fields, env) {
    const token = tokenOf(fields)
    if (token === '') throw new Error('Paste the bot token first')
    const body = await request(env, `${API}/bot${token}/getMe`, {})
    if (!body.ok) throw new Error(body.description)
    return { account: accountOf(body.result) }
  },

  async connect(fields, env, handlers): Promise<ImTransport> {
    const token = tokenOf(fields)
    const base = `${API}/bot${token}`
    const lifetime = new AbortController()
    const inFlight = new Set<AbortController>()
    let selfName = ''
    let activeChatId: string | undefined

    const stopReason = (): Error => new Error('telegram transport stopped')

    const halted = (): boolean => lifetime.signal.aborted

    const halt = (): void => {
      lifetime.abort(stopReason())
      for (const controller of inFlight) controller.abort(stopReason())
      env.signal.removeEventListener('abort', halt)
    }
    env.signal.addEventListener('abort', halt, { once: true })
    if (env.signal.aborted) halt()

    const call = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const controller = new AbortController()
      inFlight.add(controller)
      if (halted()) controller.abort(stopReason())
      try {
        for (;;) {
          controller.signal.throwIfAborted()
          const response = await env.fetch(`${base}/${method}`, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify(params),
            signal: controller.signal,
          })
          const body = await readBody(response)
          if (body.ok) return body.result
          if (body.error_code === 429) {
            controller.signal.throwIfAborted()
            await waitForRetryAfter(body.parameters.retry_after, controller.signal)
            continue
          }
          if (body.error_code >= 400 && body.error_code < 500) throw new PermanentSendError(body.description)
          throw new Error(body.description)
        }
      } finally {
        inFlight.delete(controller)
      }
    }

    const handleUpdate = async (update: TelegramUpdate): Promise<void> => {
      const message = update.message
      if (message !== undefined) {
        const inbound = normalizeMessage(message, selfName)
        if (inbound !== undefined) {
          activeChatId = inbound.chatId
          try {
            await handlers.onMessage(inbound)
          } catch (error: unknown) {
            env.logger.warn(`telegram update ${update.update_id} was not delivered: ${String(error)}`)
          }
        }
      }
      await env.state.set('offset', String(update.update_id + 1))
    }

    const poll = async (): Promise<void> => {
      let attempt = 0
      while (!halted()) {
        try {
          const updates = await call('getUpdates', {
            offset: offsetOf(env.state.get('offset')),
            timeout: POLL_TIMEOUT,
            allowed_updates: UPDATES,
          }) as TelegramUpdate[]
          for (const update of updates) await handleUpdate(update)
          attempt = 0
          handlers.onStatus('ready')
        } catch (error: unknown) {
          if (halted()) return
          if (error instanceof PermanentSendError) {
            env.logger.warn(`telegram polling stopped: ${error.message}`)
            return
          }
          handlers.onStatus('reconnecting', String(error))
          await retryWait(retryDelay(attempt))
          attempt += 1
        }
      }
    }

    const targetChat = (): string => {
      const chatId = activeChatId
      if (chatId === undefined) throw new Error('Telegram has no chat to answer yet')
      return chatId
    }

    const sendChunk = async (chunk: { readonly html: string; readonly text: string }): Promise<number> => {
      const chatId = targetChat()
      try {
        return sentMessageId(await withRetry(
          () => call('sendMessage', { chat_id: chatId, text: chunk.html, parse_mode: 'HTML' }),
          lifetime.signal,
        ))
      } catch (error: unknown) {
        if (error instanceof PermanentSendError && PARSE_ENTITIES.test(error.message)) {
          return sentMessageId(await withRetry(
            () => call('sendMessage', { chat_id: chatId, text: chunk.text }),
            lifetime.signal,
          ))
        }
        throw error
      }
    }

    const send = async (text: string): Promise<{ messageId?: string }> => {
      let messageId: string | undefined
      for (const chunk of chunkTelegram(text, TEXT_LIMIT)) messageId = String(await sendChunk(chunk))
      return messageId === undefined ? {} : { messageId }
    }

    const typing = async (): Promise<void> => {
      try {
        await call('sendChatAction', { chat_id: targetChat(), action: 'typing' })
      } catch (_refused) {
        // A refused typing indicator must not fail the turn.
      }
    }

    selfName = accountOf(await call('getMe', {}))
    handlers.onStatus('ready')
    void poll()

    return {
      send,
      typing,
      stop: () => {
        halt()
        return Promise.resolve()
      },
    }
  },
}
