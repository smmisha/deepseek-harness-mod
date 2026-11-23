/**
 * Slack adapter: Socket Mode over a WebSocket for inbound (an app-level token
 * opens the connection URL and every envelope is acknowledged) and the Web API
 * for outbound sends. A message in an `im` channel is direct; `app_mention` is
 * the group trigger. Broken links, dropped sockets, and refused calls follow the
 * shared IM retry policy.
 * @module @deepseek-ai/dsh-im/slack
 */

import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImTransport } from './types.ts'
import { chunkMarkdown } from './format.ts'
import { PermanentSendError, retryDelay, retryWait, withRetry } from './retry.ts'

/** Slack Web API origin; every call appends `/<method>`. */
const API = 'https://slack.com/api'
/** Slack's per-message text limit, in characters. */
const TEXT_LIMIT = 4000
/** `readyState` of an established socket. */
const OPEN = 1
/** Longest rate-limit wait the adapter honors, in seconds. */
const MAX_RETRY_AFTER_S = 30
/** A fenced code block is one part and keeps its contents verbatim. */
const FENCE = /(```[\s\S]*?```)/g
/** Slack italics are underscores; the group keeps a list bullet intact. */
const ITALIC = /(^|\s)\*([^*\n]+)\*/g
/** Slack link syntax, which renders as `<url|label>`. */
const LINK = /\[([^\]]+)\]\(([^)]+)\)/g
/** Slack bold syntax, which renders as `*bold*`. */
const BOLD = /\*\*([^*]+)\*\*/g
/** Refusal reasons Slack documents as temporary. */
const TRANSIENT_REASONS: ReadonlySet<string> = new Set(['rate_limited', 'fatal_error', 'internal_error'])

/** One Slack Web API response; only the fields this adapter reads are named. */
interface SlackApiBody {
  /** Whether the call succeeded. */
  readonly ok?: boolean
  /** Slack's refusal code. */
  readonly error?: string
  /** Socket Mode connection URL. */
  readonly url?: string
  /** Bot display name, which `auth.test` reports for workspace apps. */
  readonly user?: string
  /** Bot user identity. */
  readonly user_id?: string
  /** Message timestamp, which is also the message identity. */
  readonly ts?: string
}

/** The payload one Socket Mode envelope carries. */
interface SlackPayload {
  /** Event category. */
  readonly type?: string
  /** The event itself, for `event_callback` payloads. */
  readonly event?: SlackEvent
}

/** One Socket Mode frame. */
interface SlackFrame {
  /** Frame category, such as `hello`, `disconnect`, or `events_api`. */
  readonly type?: string
  /** Envelope identity every acknowledged frame echoes. */
  readonly envelope_id?: string
  /** Frame payload. */
  readonly payload?: SlackPayload
}

/** One Slack message event. */
interface SlackEvent {
  /** Event type, such as `message` or `app_mention`. */
  readonly type?: string
  /** Message subtype; `file_share` still carries a user message. */
  readonly subtype?: string
  /** Present on messages another app posted. */
  readonly bot_id?: string
  /** Channel identity, which is also the chat identity. */
  readonly channel?: string
  /** Channel kind; `im` marks a direct chat. */
  readonly channel_type?: string
  /** Sender identity. */
  readonly user?: string
  /** Message body with Slack's own mention markup. */
  readonly text?: string
  /** Message timestamp, which is also the message identity. */
  readonly ts?: string
}

/**
 * Read one required connection field.
 * @param fields - submitted connection fields.
 * @param key - field key.
 * @param label - field name for the failure text.
 * @returns the trimmed field value.
 */
function fieldOf(fields: Readonly<Record<string, string>>, key: string, label: string): string {
  const value = (fields[key] ?? '').trim()
  if (value === '') throw new Error(`Paste the ${label} first`)
  return value
}

/**
 * Read the failure text of one thrown value.
 * @param error - the thrown value.
 * @returns its message, or the string form.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render one Markdown run, outside fenced code, as Slack mrkdwn.
 * @param markdown - the run to render.
 * @returns the run with Slack's link and emphasis syntax.
 */
function inlineMrkdwn(markdown: string): string {
  return markdown
    .replace(ITALIC, '$1_$2_')
    .replace(LINK, '<$2|$1>')
    .replace(BOLD, '*$1*')
}

/**
 * Render one Markdown document as Slack mrkdwn.
 * @param markdown - the Markdown document.
 * @returns the document with fenced code left verbatim.
 */
function toMrkdwn(markdown: string): string {
  return markdown.split(FENCE).map((part, index) => index % 2 === 1 ? part : inlineMrkdwn(part)).join('')
}

/**
 * Read one Slack Web API response body.
 * @param response - the HTTP response.
 * @returns the parsed body, or an empty body when Slack sent none.
 */
async function readBody(response: Response): Promise<SlackApiBody> {
  try {
    return await response.json() as SlackApiBody
  } catch (_empty) {
    return {}
  }
}

/**
 * Build the error for one Slack refusal.
 * @param reason - Slack's refusal code, or the HTTP status.
 * @param status - HTTP status of the response.
 * @returns a permanent refusal when retrying cannot fix it, a transient failure otherwise.
 */
function refusalOf(reason: string, status: number): Error {
  const message = `Slack answered ${reason.replaceAll('_', ' ')}`
  if (TRANSIENT_REASONS.has(reason) || status >= 500) return new Error(message)
  return new PermanentSendError(message)
}

/**
 * Read the wait one rate-limit response asks for.
 * @param response - the rate-limit response.
 * @returns the wait in seconds, at least one.
 */
function retryAfterSeconds(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 1
}

/**
 * Run one Slack Web API call, waiting out rate limits and stopping when the connection ends.
 * @param env - adapter environment.
 * @param method - Web API method name.
 * @param token - bearer token for the call.
 * @param params - JSON request body.
 * @param signal - connection lifetime, when a connection exists.
 * @returns the successful response body.
 */
async function call(
  env: ImAdapterEnv,
  method: string,
  token: string,
  params: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<SlackApiBody> {
  for (;;) {
    signal?.throwIfAborted()
    const response = await env.fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(params),
      ...(signal === undefined ? {} : { signal }),
    })
    if (response.status === 429) {
      await retryWait(Math.min(retryAfterSeconds(response), MAX_RETRY_AFTER_S) * 1000)
      continue
    }
    const body = await readBody(response)
    if (body.ok !== true) throw refusalOf(body.error ?? `HTTP ${response.status}`, response.status)
    return body
  }
}

/**
 * Normalize one Slack message event for the bridge.
 * @param event - the event Slack delivered.
 * @param selfId - the bot's own user id, empty when Slack never named it.
 * @returns the normalized message, or undefined for an event that is not a user message.
 */
function normalizeEvent(event: SlackEvent, selfId: string): ImInboundMessage | undefined {
  if (event.bot_id !== undefined) return undefined
  if (event.subtype !== undefined && event.subtype !== 'file_share') return undefined
  const direct = event.type === 'message' && event.channel_type === 'im'
  const mentioned = event.type === 'app_mention'
  if (!direct && !mentioned) return undefined
  const user = event.user ?? ''
  return {
    chatId: event.channel ?? '',
    chatKind: direct ? 'direct' : 'group',
    senderId: user,
    senderName: user,
    messageId: event.ts ?? '',
    text: stripMention(event.text ?? '', selfId),
    mentioned,
  }
}

/**
 * Remove the bot's own mention from one message body.
 * @param text - the message body with Slack's mention markup.
 * @param selfId - the bot's user id, empty when Slack never named it.
 * @returns the body without the mention and with collapsed whitespace.
 */
function stripMention(text: string, selfId: string): string {
  return text.replaceAll(`<@${selfId}>`, ' ').replace(/\s+/g, ' ').trim()
}

/** Slack Socket Mode adapter; keeps one socket open and answers the last chat that wrote. */
export const slackAdapter: ImAdapter = {
  id: 'slack',
  fields: [{ key: 'appToken', secret: true }, { key: 'botToken', secret: true }],

  async check(fields, env) {
    // `auth.test` proves the bot token; Socket Mode also needs the app token, so refuse a missing one here.
    fieldOf(fields, 'appToken', 'app token')
    const botToken = fieldOf(fields, 'botToken', 'bot token')
    const body = await call(env, 'auth.test', botToken, {})
    if (body.user_id === undefined) throw new Error('Slack did not say which bot these credentials belong to')
    return { account: body.user === undefined ? body.user_id : `@${body.user}` }
  },

  connect(fields, env, handlers): Promise<ImTransport> {
    const appToken = (fields.appToken ?? '').trim()
    const botToken = (fields.botToken ?? '').trim()
    if (env.signal.aborted) return Promise.reject(new Error('slack transport stopped'))

    const lifetime = new AbortController()
    const stopReason = (): Error => new Error('slack transport stopped')
    let socket: WebSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let openAttempt = 0
    let selfId = ''
    let activeChat: string | undefined

    const reportRetry = (error: unknown): void => {
      handlers.onStatus('reconnecting', reasonOf(error))
    }

    const halt = (): void => {
      if (lifetime.signal.aborted) return
      lifetime.abort(stopReason())
      clearTimeout(reconnectTimer)
      const previous = socket
      socket = undefined
      if (previous !== undefined) previous.close(1000, 'stop')
      env.signal.removeEventListener('abort', halt)
    }
    env.signal.addEventListener('abort', halt, { once: true })

    const scheduleReconnect = (): void => {
      reconnectTimer = setTimeout(() => { void open() }, retryDelay(openAttempt))
      reconnectTimer.unref()
      openAttempt += 1
    }

    const deliver = async (event: SlackEvent): Promise<void> => {
      const inbound = normalizeEvent(event, selfId)
      if (inbound === undefined) return
      activeChat = inbound.chatId
      try {
        await handlers.onMessage(inbound)
      } catch (error: unknown) {
        env.logger.warn(`slack message ${inbound.messageId} was not delivered: ${reasonOf(error)}`)
      }
    }

    const openUrl = async (): Promise<string> => {
      const body = await call(env, 'apps.connections.open', appToken, {}, lifetime.signal)
      if (body.url === undefined) throw new PermanentSendError('Slack did not say where to connect')
      return body.url
    }

    const connectSocket = (url: string): WebSocket | undefined => {
      try {
        return new WebSocket(url)
      } catch (error: unknown) {
        reportRetry(error)
        scheduleReconnect()
        return undefined
      }
    }

    const open = async (): Promise<void> => {
      let url: string
      try {
        url = await openUrl()
      } catch (error: unknown) {
        if (lifetime.signal.aborted) return
        reportRetry(error)
        if (!(error instanceof PermanentSendError)) scheduleReconnect()
        return
      }
      if (lifetime.signal.aborted) return
      const next = connectSocket(url)
      if (next === undefined) return
      socket = next
      const current = (): boolean => !lifetime.signal.aborted && socket === next
      next.addEventListener('message', (event: MessageEvent<string>) => {
        if (!current()) return
        let frame: SlackFrame
        try {
          frame = JSON.parse(event.data) as SlackFrame
        } catch (_invalid) {
          return
        }
        if (frame.envelope_id !== undefined && next.readyState === OPEN) {
          next.send(JSON.stringify({ envelope_id: frame.envelope_id }))
        }
        if (frame.type === 'hello') {
          openAttempt = 0
          handlers.onStatus('ready')
          return
        }
        if (frame.type === 'disconnect') {
          next.close(4000, 'disconnect')
          return
        }
        const payload = frame.payload
        if (frame.type === 'events_api' && payload?.type === 'event_callback' && payload.event !== undefined) {
          void deliver(payload.event)
        }
      })
      next.addEventListener('close', () => {
        if (!current()) return
        socket = undefined
        reportRetry(new Error('Slack closed the socket'))
        scheduleReconnect()
      })
    }

    const start = async (): Promise<void> => {
      try {
        const me = await call(env, 'auth.test', botToken, {}, lifetime.signal)
        selfId = me.user_id ?? ''
      } catch (error: unknown) {
        if (!lifetime.signal.aborted) env.logger.warn(`slack could not read the bot identity: ${reasonOf(error)}`)
      }
      if (!lifetime.signal.aborted) await open()
    }

    const targetChat = (): string => {
      if (activeChat === undefined) throw new Error('Slack has no chat to answer yet')
      return activeChat
    }

    const send = async (text: string): Promise<{ messageId?: string }> => {
      let messageId: string | undefined
      for (const chunk of chunkMarkdown(text, TEXT_LIMIT)) {
        const chat = targetChat()
        const body = await withRetry(
          () => call(env, 'chat.postMessage', botToken, { channel: chat, text: toMrkdwn(chunk) }, lifetime.signal),
          lifetime.signal,
        )
        messageId = body.ts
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
