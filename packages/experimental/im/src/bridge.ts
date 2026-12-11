/**
 * The IM bridge runtime: one live transport per platform, sender approval,
 * one harness Session per external chat, a strict per-chat message queue, and
 * bounded Markdown replies through each adapter.
 * @module @deepseek-ai/dsh-im/bridge
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {
  SessionCancelRequest, SessionCreateRequest, SessionCreateValue, SessionPromptRequest, SessionRequestId,
  SessionWaitRequest, SessionWaitValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PermanentSendError } from './retry.ts'
import {
  adapterStateOf, approvedSenders, chatRecordKey, connectionRecordKey, decideSender as decideSenderRecord,
  pendingSenders, requestSender, senderApproved,
  type ImConnectionRecord, type ImStore, type ImChatRecord,
} from './state.ts'
import type { ImAdapter, ImAdapterEnv, ImInboundMessage, ImTransport } from './types.ts'
import type {
  ImConnectOutcome, ImConnectRequest, ImConnectionState, ImDecideSenderRequest, ImPlatformId, ImPlatformInfo, ImQrCode, ImStatus,
} from './types.ts'

/** Session prompts a bridge admits carry this request-id prefix. */
const REQUEST_PREFIX = 'im'

/** Permission preset every IM Session receives, independent of the user's default. */
export const IM_PERMISSION_PRESET = 'workspace-write'

/** Reply copy sent into external chats. Product copy stays here because a Host bridge has no locale dictionary. */
const COPY = {
  requestSent: 'Request sent. The owner has to approve this chat first.',
  waiting: 'Waiting for the owner to approve this chat.',
  approvalNeeded: 'Approval needed in the app. The turn stopped before completing.',
  stopped: 'Stopped.',
  started: 'Connected. Send a message to start.',
  failed: 'The turn failed',
} as const

/** Session calls the bridge makes; the Host service supplies the Session controller, tests supply fakes. */
export interface ImSessionPort {
  /**
   * Create or reuse one Session.
   * @param request - session identity, workspace, and preset.
   * @returns the created Session identity.
   */
  create(request: SessionCreateRequest): Promise<SessionCreateValue>
  /**
   * Admit one prompt.
   * @param request - prompt content and delivery mode.
   * @param signal - connection lifetime.
   * @returns after admission.
   */
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<unknown>
  /**
   * Wait for quiescence or pending input.
   * @param request - session and output window.
   * @param signal - connection lifetime.
   * @returns the wait outcome.
   */
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue>
  /**
   * Cancel the active turn.
   * @param request - session and stop mode.
   * @returns after cancellation admission.
   */
  cancel(request: SessionCancelRequest): unknown
}

/** Credential storage the bridge reads and writes for secret fields. */
export interface ImCredentialPort {
  /**
   * Store one secret field.
   * @param ref - credential reference name.
   * @param value - non-empty value.
   */
  set(ref: string, value: string): Promise<void>
  /**
   * Resolve one secret field for a reconnect.
   * @param ref - credential reference name.
   * @returns the value, or undefined.
   */
  resolve(ref: string): Promise<{ readonly value: string } | undefined>
}

/** Everything the bridge runtime needs from its Host service. */
export interface ImBridgeOptions {
  /** Adapters keyed by platform. */
  readonly adapters: ReadonlyMap<ImPlatformId, ImAdapter>
  /** Open durable store. */
  readonly store: ImStore
  /** Session controller port. */
  readonly sessions: ImSessionPort
  /** Credential port for secret fields. */
  readonly credentials: ImCredentialPort
  /**
   * Apply the IM permission preset to one created Session before its first prompt.
   * @param sessionId - created Session.
   */
  readonly setPermissionPreset: (sessionId: string) => void
  /** Diagnostic sink. */
  readonly logger: { warn(message: string): void }
  /** Default Session workspace when the card did not set one. */
  readonly defaultWorkspace: string
  /** Every platform the card lists, whether or not this build ports it. */
  readonly platforms: readonly ImPlatformInfo[]
  /** Fetch used by adapters. */
  readonly fetch: typeof fetch
  /** Clock, injectable for deterministic tests. */
  readonly now?: () => number
  /** Id factory, injectable for deterministic tests. */
  readonly newRequestId?: () => string
}

/** One live platform connection. */
interface ConnectionRuntime {
  readonly platform: ImPlatformId
  account: string
  readonly fields: Readonly<Record<string, string>>
  readonly abort: AbortController
  state: ImConnectionState
  error?: string
  qr?: ImQrCode
  transport?: ImTransport
}

/** One pending per-chat prompt job. */

/** Diagnostic text of a thrown value. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.slice(0, 300) || 'error'
}

/** Narrow one JSON value to a plain record. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Read one text block list out of a persisted assistant message. */
function assistantText(
  entry: { readonly type: string; readonly seq: number; readonly data: unknown },
): { seq: number; text: string } | undefined {
  if (entry.type !== 'assistant/message') return undefined
  const data = recordOf(entry.data)
  const message = recordOf(data?.['message'])
  const content = message?.['content']
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    const item = recordOf(block)
    if (item?.['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text'])
  }
  const text = parts.join('\n').trim()
  return text === '' ? undefined : { seq: entry.seq, text }
}

/**
 * Deterministic Session identity of one external chat.
 * @param platform - platform identity.
 * @param account - account identity.
 * @param chatId - platform chat id.
 * @returns the harness Session id.
 */
export function sessionIdForChat(platform: ImPlatformId, account: string, chatId: string): SessionId {
  const hash = createHash('sha256').update(`${platform}:${account}:${chatId}`).digest('hex').slice(0, 16)
  return brandString<SessionId>(`im-${hash}`)
}

/**
 * Per-chat serial queue: each job starts after the previous one in the same
 * chat settled, while different chats run independently.
 */
class ChatQueues {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Append one job.
   * @param key - chat key.
   * @param job - work to run.
   * @param logger - diagnostic sink for contained failures.
   */
  add(key: string, job: () => Promise<void>, logger: { warn(message: string): void }): void {
    const tail = this.tails.get(key) ?? Promise.resolve()
    /* v8 ignore next -- every runTurn failure is contained inside its chat job. */
    const next = tail.then(job, job).catch((error: unknown) => { logger.warn(`im: chat job failed: ${reasonOf(error)}`) })
    this.tails.set(key, next)
    void next.then(() => { if (this.tails.get(key) === next) this.tails.delete(key) })
  }

  /** Wait for every queued job, including jobs queued while waiting. */
  async idle(): Promise<void> {
    while (this.tails.size > 0) await Promise.all([...this.tails.values()])
  }
}

/** The bridge runtime behind the `im` Remote service. */
export class ImBridge {
  private readonly connections = new Map<ImPlatformId, ConnectionRuntime>()
  private readonly queues = new ChatQueues()
  private readonly stopGenerations = new Map<string, number>()

  /**
   * @param options - adapters, durable store, session and credential ports.
   */
  constructor(private readonly options: ImBridgeOptions) {}

  /**
   * Current card snapshot.
   * @returns platforms, connections with sender decisions, and the workspace.
   */
  status(): ImStatus {
    const connections = [...this.options.store.connections.entries()]
      .map(([, record]) => record)
      .filter(record => this.options.adapters.has(record.platform))
      .map(record => this.connectionView(record))
    return {
      platforms: this.options.platforms,
      connections,
      workspaceDir: this.workspaceDir(),
    }
  }

  /**
   * Session workspace currently in force.
   * @returns the stored workspace, or the configured default when none is stored.
   */
  workspaceDir(): string {
    const configured = this.options.store.settings.get().workspaceDir
    return configured === undefined || configured === '' ? this.options.defaultWorkspace : configured
  }

  /**
   * Validate, store, and start one platform connection.
   * @param request - platform and submitted field values.
   * @returns the account the credentials belong to, or the failure text.
   */
  async connect(request: ImConnectRequest): Promise<ImConnectOutcome> {
    const adapter = this.options.adapters.get(request.platform)
    if (adapter === undefined) return { ok: false, message: 'This platform is not ported yet.' }
    await this.stop(request.platform)
    let resolved: { fields: Record<string, string>; newSecrets: Array<[string, string]> }
    try {
      resolved = await this.resolveFields(adapter, request.fields)
    } catch (error) {
      return { ok: false, message: reasonOf(error) }
    }
    const fields: Readonly<Record<string, string>> = resolved.fields
    const env: ImAdapterEnv = {
      fetch: this.options.fetch,
      logger: this.options.logger,
      state: {
        get: key => adapterStateOf(this.options.store, request.platform, 'pending').get(key),
        set: async (key, value) => { await adapterStateOf(this.options.store, request.platform, 'pending').set(key, value) },
      },
      signal: new AbortController().signal,
    }
    let account: string
    try {
      ({ account } = await adapter.check(fields, env))
    } catch (error) {
      return { ok: false, message: reasonOf(error) }
    }
    for (const [ref, value] of resolved.newSecrets) await this.options.credentials.set(ref, value)
    const runtime: ConnectionRuntime = {
      platform: request.platform,
      account,
      fields,
      abort: new AbortController(),
      state: 'connecting',
    }
    this.connections.set(request.platform, runtime)
    const started = await this.start(runtime)
    if (!started) {
      this.connections.delete(request.platform)
      return { ok: false, message: runtime.error ?? 'The connection did not start.' }
    }
    const record: ImConnectionRecord = {
      platform: request.platform,
      account,
      fields: nonSecretFields(adapter, fields),
      updatedAt: this.now(),
    }
    await this.options.store.connections.put(connectionRecordKey(request.platform), record)
    return { ok: true, account }
  }

  /**
   * Stop and forget one platform connection.
   * @param platform - platform identity.
   */
  async disconnect(platform: ImPlatformId): Promise<void> {
    await this.stop(platform)
    await this.options.store.connections.delete(connectionRecordKey(platform))
  }

  /**
   * Apply the owner's decision to one sender.
   * @param request - platform, sender, and decision.
   */
  async decideSender(request: ImDecideSenderRequest): Promise<void> {
    await decideSenderRecord(this.options.store, request.platform, request.senderId, request.approved, this.now())
  }

  /**
   * Persist the card's workspace choice.
   * @param workspaceDir - absolute directory, or '' to use the default.
   * @returns when the durable write landed; '' restores the default.
   */
  async setWorkspaceDir(workspaceDir: string): Promise<void> {
    const trimmed = workspaceDir.trim()
    await this.options.store.settings.set(trimmed === '' ? {} : { workspaceDir: trimmed })
  }

  /** Reconnect every stored connection after a Host restart. */
  async autoConnect(): Promise<void> {
    for (const [, record] of this.options.store.connections.entries()) {
      const adapter = this.options.adapters.get(record.platform)
      if (adapter === undefined) continue
      let fields: Readonly<Record<string, string>>
      try {
        fields = (await this.resolveFields(adapter, record.fields)).fields
      } catch (error) {
        this.options.logger.warn(`im: stored ${record.platform} connection lacks a required credential: ${reasonOf(error)}`)
        continue
      }
      const runtime: ConnectionRuntime = {
        platform: record.platform,
        account: record.account,
        fields,
        abort: new AbortController(),
        state: 'connecting',
      }
      this.connections.set(record.platform, runtime)
      void this.start(runtime)
    }
  }

  /** Stop every transport and wait for queued chat jobs. */
  async dispose(): Promise<void> {
    for (const platform of [...this.connections.keys()]) await this.stop(platform)
    await this.queues.idle()
  }

  /** Wait for every queued chat job; the service and specs use this after deliveries. */
  async drain(): Promise<void> {
    await this.queues.idle()
  }

  /** One connection's card view. */
  private connectionView(record: ImConnectionRecord): ImStatus['connections'][number] {
    const runtime = this.connections.get(record.platform)
    const pending = pendingSenders(this.options.store, record.platform)
      .map(sender => ({ senderId: sender.senderId, name: sender.name, requestedAt: sender.requestedAt }))
    const approved = approvedSenders(this.options.store, record.platform)
      .map(sender => ({ senderId: sender.senderId, name: sender.name, requestedAt: sender.requestedAt }))
    return {
      platform: record.platform,
      state: runtime?.state ?? 'off',
      account: record.account,
      ...runtime?.error === undefined ? {} : { error: runtime.error },
      ...runtime?.qr === undefined ? {} : { qr: runtime.qr },
      pending,
      approved,
    }
  }

  /** Resolve field values, collecting newly submitted secrets and reading stored ones. */
  private async resolveFields(
    adapter: ImAdapter,
    submitted: Readonly<Record<string, string>>,
  ): Promise<{ fields: Record<string, string>; newSecrets: Array<[string, string]> }> {
    const values: Record<string, string> = {}
    const newSecrets: Array<[string, string]> = []
    for (const field of adapter.fields) {
      const provided = submitted[field.key]?.trim() ?? ''
      if (!field.secret) {
        const value = provided !== '' ? provided : this.storedField(adapter, field.key)
        if (value === undefined || value === '') throw new Error(`The ${field.key} field is required.`)
        values[field.key] = value
        continue
      }
      if (provided !== '') {
        newSecrets.push([credentialName(adapter.id, field.key), provided])
        values[field.key] = provided
        continue
      }
      const stored = await this.options.credentials.resolve(credentialName(adapter.id, field.key))
      if (stored === undefined) throw new Error(`The ${field.key} field is required.`)
      values[field.key] = stored.value
    }
    return { fields: values, newSecrets }
  }

  /** Read one non-secret field from the stored connection. */
  private storedField(adapter: ImAdapter, key: string): string | undefined {
    return this.options.store.connections.get(connectionRecordKey(adapter.id))?.fields[key]
  }

  /** Start one runtime's transport and report whether it came up. */
  private async start(runtime: ConnectionRuntime): Promise<boolean> {
    const adapter = this.options.adapters.get(runtime.platform)
    /* v8 ignore next -- connect and autoConnect skip platforms without an adapter. */
    if (adapter === undefined) return false
    const env: ImAdapterEnv = {
      fetch: this.options.fetch,
      logger: this.options.logger,
      state: adapterStateOf(this.options.store, runtime.platform, runtime.account),
      signal: runtime.abort.signal,
    }
    try {
      const transport = await adapter.connect(runtime.fields, env, {
        onMessage: async (message) => { await this.receive(runtime, message) },
        onStatus: (state, error) => {
          runtime.state = state
          if (state === 'ready') delete runtime.qr
          if (error === undefined) delete runtime.error
          else runtime.error = error
        },
        onQr: (qr) => {
          if (qr === undefined) delete runtime.qr
          else runtime.qr = qr
        },
        onAccount: (account) => {
          runtime.account = account
          const key = connectionRecordKey(runtime.platform)
          const record = this.options.store.connections.get(key)
          if (record !== undefined) void this.options.store.connections.put(key, { ...record, account })
        },
      })
      if (runtime.abort.signal.aborted) {
        await transport.stop()
        return false
      }
      runtime.transport = transport
      if (runtime.state === 'connecting' && runtime.qr === undefined) runtime.state = 'ready'
      return true
    } catch (error) {
      runtime.state = 'error'
      runtime.error = reasonOf(error)
      return false
    }
  }

  /** Stop one runtime. */
  private async stop(platform: ImPlatformId): Promise<void> {
    const runtime = this.connections.get(platform)
    if (runtime === undefined) return
    this.connections.delete(platform)
    runtime.abort.abort()
    if (runtime.transport !== undefined) {
      try {
        await runtime.transport.stop()
      } catch (error) {
        this.options.logger.warn(`im: ${platform} transport stop failed: ${reasonOf(error)}`)
      }
    }
  }

  /** Authorize and enqueue one inbound message. */
  private async receive(runtime: ConnectionRuntime, message: ImInboundMessage): Promise<void> {
    if (message.chatKind === 'group' && !message.mentioned) return
    const command = commandOf(message.text)
    if (command === '/start') {
      await this.reply(runtime, message, this.senderStateText(runtime, message))
      return
    }
    if (!senderApproved(this.options.store, runtime.platform, message.senderId)) {
      await requestSender(this.options.store, runtime.platform, message.senderId, message.senderName, this.now())
      await this.reply(runtime, message, COPY.requestSent)
      return
    }
    if (command === '/stop') {
      await this.stopTurn(runtime, message)
      return
    }
    if (command === undefined && message.text.trim().startsWith('/')) return
    const text = message.text.trim()
    if (text === '') return
    const key = chatRecordKey(runtime.platform, runtime.account, message.chatId)
    this.queues.add(key, async () => { await this.runTurn(runtime, message, text) }, this.options.logger)
  }

  /** Reply for /start depending on the sender's state. */
  private senderStateText(runtime: ConnectionRuntime, message: ImInboundMessage): string {
    if (senderApproved(this.options.store, runtime.platform, message.senderId)) return COPY.started
    const existing = [...this.options.store.senders.entries()].find(([, record]) =>
      record.platform === runtime.platform && record.senderId === message.senderId)
    return existing === undefined ? COPY.requestSent : COPY.waiting
  }

  /** Cancel the bound Session's active turn immediately. */
  private async stopTurn(runtime: ConnectionRuntime, message: ImInboundMessage): Promise<void> {
    const key = chatRecordKey(runtime.platform, runtime.account, message.chatId)
    const record = this.options.store.chats.get(key)
    this.stopGenerations.set(key, (this.stopGenerations.get(key) ?? 0) + 1)
    if (record !== undefined) this.options.sessions.cancel({ sessionId: brandString<SessionId>(record.sessionId), mode: 'immediate' })
    await this.reply(runtime, message, COPY.stopped)
  }

  /** Bind the chat's Session (when absent) and run one prompt to completion. */
  private async runTurn(runtime: ConnectionRuntime, message: ImInboundMessage, text: string): Promise<void> {
    const key = chatRecordKey(runtime.platform, runtime.account, message.chatId)
    const generation = this.stopGenerations.get(key) ?? 0
    let record: ImChatRecord
    try {
      record = await this.ensureChat(runtime, message)
    } catch (error) {
      await this.reply(runtime, message, `${COPY.failed}: ${reasonOf(error)}`)
      return
    }
    if (generation !== (this.stopGenerations.get(key) ?? 0)) return
    const signal = runtime.abort.signal
    const requestId = (this.options.newRequestId ?? (() => `${REQUEST_PREFIX}:${runtime.platform}:${randomUUID()}`))()
    try {
      await this.options.sessions.prompt({
        requestId: imRequestId(requestId),
        sessionId: brandString<SessionId>(record.sessionId),
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, signal)
      await this.awaitReply(runtime, message, key, record, generation)
    } catch (error) {
      if (signal.aborted) return
      await this.reply(runtime, message, `${COPY.failed}: ${reasonOf(error)}`)
    }
  }

  /** Wait for the turn and send its final assistant output once. */
  private async awaitReply(
    runtime: ConnectionRuntime,
    message: ImInboundMessage,
    key: string,
    record: ImChatRecord,
    generation: number,
  ): Promise<void> {
    const signal = runtime.abort.signal
    let afterSeq = record.lastSeq
    for (;;) {
      const wait = await this.options.sessions.wait({
        sessionId: brandString<SessionId>(record.sessionId),
        ...afterSeq === undefined ? {} : { afterSeq },
        maxMessages: 4,
        timeoutMs: 30_000,
      }, signal)
      const reply = newestAssistantReply(wait.output.records)
      if (wait.reason === 'timeout') {
        if (reply !== undefined && reply.seq !== afterSeq) {
          afterSeq = reply.seq
          await this.options.store.chats.put(key, { ...record, lastSeq: afterSeq })
        }
        continue
      }
      if (wait.reason === 'input-required') {
        await this.reply(runtime, message, COPY.approvalNeeded)
        return
      }
      if (reply !== undefined && reply.seq !== record.lastSeq && generation === (this.stopGenerations.get(key) ?? 0)) {
        afterSeq = reply.seq
        await this.reply(runtime, message, reply.text)
      }
      if (afterSeq !== record.lastSeq && afterSeq !== undefined) {
        await this.options.store.chats.put(key, { ...record, lastSeq: afterSeq })
      }
      return
    }
  }

  /** Create or reuse the Session bound to one chat. */
  private async ensureChat(runtime: ConnectionRuntime, message: ImInboundMessage): Promise<ImChatRecord> {
    const key = chatRecordKey(runtime.platform, runtime.account, message.chatId)
    const existing = this.options.store.chats.get(key)
    if (existing !== undefined) return existing
    const workspace = this.workspaceDir()
    await mkdir(workspace, { recursive: true })
    const created = await this.options.sessions.create({
      sessionId: sessionIdForChat(runtime.platform, runtime.account, message.chatId),
      cwd: workspace,
    })
    this.options.setPermissionPreset(created.sessionId)
    const record: ImChatRecord = {
      platform: runtime.platform,
      account: runtime.account,
      chatId: message.chatId,
      chatKind: message.chatKind,
      sessionId: created.sessionId,
    }
    await this.options.store.chats.put(key, record)
    return record
  }

  /** Send one reply, turning a permanent refusal into a visible connection error. */
  private async reply(runtime: ConnectionRuntime, _message: ImInboundMessage, text: string): Promise<void> {
    const transport = runtime.transport
    if (transport === undefined) return
    try {
      await transport.send(text)
    } catch (error) {
      if (error instanceof PermanentSendError) {
        runtime.state = 'error'
        runtime.error = reasonOf(error)
        return
      }
      this.options.logger.warn(`im: ${runtime.platform} reply failed: ${reasonOf(error)}`)
    }
  }

  /** Current epoch milliseconds. */
  private now(): number {
    return (this.options.now ?? Date.now)()
  }
}

/** Credential reference one platform secret field is stored under. */
function credentialName(platform: ImPlatformId, field: string): string {
  return `IM_${platform.toUpperCase()}_${field.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`
}

/** Non-secret fields a connection record keeps. */
function nonSecretFields(adapter: ImAdapter, values: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const field of adapter.fields) {
    const value = values[field.key]
    if (!field.secret && value !== undefined) kept[field.key] = value
  }
  return kept
}

/** Normalize one command token, ignoring a `@botname` suffix. */
function commandOf(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return undefined
  const [word] = trimmed.split(/\s+/u)
  /* v8 ignore next -- a string starting with '/' always splits into one word. */
  if (word === undefined) return undefined
  const name = word.slice(1).split('@')[0]?.toLowerCase()
  if (name === 'start' || name === 'stop') return `/${name}`
  return undefined
}

/** Newest assistant reply in one wait window, if any. */
function newestAssistantReply(
  records: readonly { readonly event: { readonly type: string; readonly seq: number; readonly data: unknown } }[],
): { seq: number; text: string } | undefined {
  for (const record of records) {
    const reply = assistantText({ type: record.event.type, seq: record.event.seq, data: record.event.data })
    if (reply !== undefined) return reply
  }
  return undefined
}

/** Brand one prompt request id. */
function imRequestId(value: string): SessionRequestId {
  return brandString<SessionRequestId>(value)
}
