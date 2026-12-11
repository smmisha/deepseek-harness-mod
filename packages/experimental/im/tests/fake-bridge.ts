/** In-memory IM store and scripted bridge ports for the Host specs. */
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type {
  SessionCancelRequest, SessionCreateRequest, SessionCreateValue, SessionPromptRequest, SessionWaitRequest, SessionWaitValue,
} from '@deepseek-ai/dsh-api-session-controller/types'
import type { ImAdapter, ImAdapterEnv, ImAdapterHandlers, ImInboundMessage, ImTransport } from '../src/types.ts'
import type { ImSessionPort, ImCredentialPort } from '../src/bridge.ts'
import type {
  ImChatRecord, ImConnectionRecord, ImCursors, ImSenderRecord, ImSettings, ImStore,
} from '../src/state.ts'
import type { ImFieldSpec, ImPlatformId, ImQrCode } from '../src/types.ts'

/** One in-memory table. */
class MemoryTable<K extends string, V> implements KvTable<K, V> {
  readonly rows = new Map<K, V>()
  get(key: K): V | undefined { return this.rows.get(key) }
  entries(): IterableIterator<[K, V]> { return this.rows.entries() }
  keys(): IterableIterator<K> { return this.rows.keys() }
  get size(): number { return this.rows.size }
  async put(key: K, value: V): Promise<void> { this.rows.set(key, value) }
  async delete(key: K): Promise<boolean> { return this.rows.delete(key) }
  async deleteMany(keys: readonly K[]): Promise<number> {
    let removed = 0
    for (const key of keys) if (this.rows.delete(key)) removed += 1
    return removed
  }
  async update(key: K, fn: (current: V) => V): Promise<V> {
    const current = this.rows.get(key)
    if (current === undefined) throw new Error(`missing-key: ${key}`)
    const next = fn(current)
    this.rows.set(key, next)
    return next
  }
}

/** One in-memory global. */
class MemoryGlobal<G> implements DomainGlobal<G> {
  constructor(public value: G) {}
  get(): G { return this.value }
  async set(value: G): Promise<void> { this.value = value }
}

/** Build one empty store. */
export function memoryStore(settings: ImSettings = {}): ImStore & {
  readonly connectionTable: MemoryTable<string, ImConnectionRecord>
  readonly senderTable: MemoryTable<string, ImSenderRecord>
  readonly chatTable: MemoryTable<string, ImChatRecord>
  readonly cursorTable: MemoryTable<string, ImCursors>
  readonly settingsGlobal: MemoryGlobal<ImSettings>
} {
  const connectionTable = new MemoryTable<string, ImConnectionRecord>()
  const senderTable = new MemoryTable<string, ImSenderRecord>()
  const chatTable = new MemoryTable<string, ImChatRecord>()
  const cursorTable = new MemoryTable<string, ImCursors>()
  const settingsGlobal = new MemoryGlobal<ImSettings>(settings)
  return {
    connections: connectionTable, senders: senderTable, chats: chatTable, cursors: cursorTable, settings: settingsGlobal,
    connectionTable, senderTable, chatTable, cursorTable, settingsGlobal,
  }
}

/** One scripted adapter with captured callbacks. */
export interface FakeAdapter extends ImAdapter {
  readonly checks: Array<Readonly<Record<string, string>>>
  readonly connects: Array<Readonly<Record<string, string>>>
  handlers?: ImAdapterHandlers
  env?: ImAdapterEnv
  readonly transport: ImTransport & { readonly sends: string[]; readonly stopped: number }
  checkError?: Error | undefined
  connectError?: Error | undefined
}

/**
 * Build one fake adapter.
 * @param options - platform, fields, and a send failure.
 * @returns the adapter.
 */
export function fakeAdapter(options: {
  id?: ImPlatformId
  fields?: readonly ImFieldSpec[]
  sendError?: Error
  useState?: boolean
  messageDuringConnect?: ImInboundMessage
  connectGate?: Promise<void>
  account?: string
  qr?: ImQrCode
} = {}): FakeAdapter {
  const checks: Array<Readonly<Record<string, string>>> = []
  const connects: Array<Readonly<Record<string, string>>> = []
  const sends: string[] = []
  const transport = {
    sends,
    stopped: 0,
    async send(text: string) { if (options.sendError !== undefined) throw options.sendError; sends.push(text); return { messageId: 'm1' } },
    async stop() { transport.stopped += 1 },
    async typing() {},
  }
  const adapter: FakeAdapter = {
    id: options.id ?? 'telegram',
    fields: options.fields ?? [{ key: 'token', secret: true }],
    checks, connects, transport,
    async check(fields, env) {
      checks.push(fields)
      if (options.useState === true) {
        await env.state.set('checked', '1')
        env.state.get('checked')
      }
      if (adapter.checkError !== undefined) throw adapter.checkError
      return { account: options.account ?? '@fake' }
    },
    async connect(fields, env, handlers) {
      connects.push(fields)
      adapter.env = env
      adapter.handlers = handlers
      if (options.connectGate !== undefined) await options.connectGate
      if (adapter.connectError !== undefined) throw adapter.connectError
      if (options.qr !== undefined) handlers.onQr?.(options.qr)
      if (options.account !== undefined) handlers.onAccount?.(options.account)
      if (options.messageDuringConnect !== undefined) await handlers.onMessage(options.messageDuringConnect)
      return transport
    },
  }
  return adapter
}

/** One scripted Session port. */
export interface FakeSessions extends ImSessionPort {
  readonly created: SessionCreateRequest[]
  readonly prompted: SessionPromptRequest[]
  readonly waits: SessionWaitRequest[]
  readonly cancels: SessionCancelRequest[]
  create: (request: SessionCreateRequest) => Promise<SessionCreateValue>
  prompt: (request: SessionPromptRequest, signal: AbortSignal) => Promise<unknown>
  wait: (request: SessionWaitRequest, signal: AbortSignal) => Promise<SessionWaitValue>
  cancel: (request: SessionCancelRequest) => unknown
  createResult?: SessionCreateValue
  createError?: Error | undefined
  waitPlan: SessionWaitValue[]
  promptError?: Error | undefined
}

/**
 * Build the Session port.
 * @param replies - assistant texts returned by successive waits.
 * @returns the port.
 */
export function fakeSessions(replies: string[] = []): FakeSessions {
  const created: SessionCreateRequest[] = []
  const prompted: SessionPromptRequest[] = []
  const waits: SessionWaitRequest[] = []
  const cancels: SessionCancelRequest[] = []
  const port: FakeSessions = {
    created, prompted, waits, cancels, waitPlan: replies.map((text, index) => idleWait(text, index + 1)),
    async create(request) {
      created.push(request)
      if (port.createError !== undefined) throw port.createError
      return port.createResult ?? { sessionId: request.sessionId ?? ('im-created' as never) }
    },
    async prompt(request) {
      prompted.push(request)
      if (port.promptError !== undefined) throw port.promptError
      return { accepted: true }
    },
    async wait(request: SessionWaitRequest, _signal: AbortSignal) {
      waits.push(request)
      const next = port.waitPlan.shift()
      return next ?? { reason: 'idle', state: idleState(), output: { records: [], truncated: false } }
    },
    cancel(request) { cancels.push(request); return { accepted: true } },
  }
  return port
}

/** One passive Session state fixture. */
export function idleState(active = false, running = false): SessionWaitValue['state'] {
  return { cursor: 1, active, running, queue: null, pendingInput: [] }
}

/** Build one idle wait answer carrying one assistant reply at the given seq. */
export function idleWait(text: string, seq: number): SessionWaitValue {
  return {
    reason: 'idle',
    state: idleState(),
    output: {
      truncated: false,
      records: [{
        type: 'event',
        event: {
          type: 'assistant/message', seq, time: 0,
          data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
        },
      }],
    },
  }
}

/** Build one input-required wait answer. */
export function inputWait(): SessionWaitValue {
  return {
    reason: 'input-required',
    state: idleState(false, false),
    output: { records: [], truncated: false },
  }
}

/** Build one timeout wait answer. */
export function timeoutWait(text?: string, seq = 2): SessionWaitValue {
  const value: SessionWaitValue = {
    reason: 'timeout',
    state: idleState(true, true),
    output: { records: [], truncated: false },
  }
  return text === undefined ? value : { ...value, output: idleWait(text, seq).output }
}

/** One scripted credential port. */
export interface FakeCredentials extends ImCredentialPort {
  readonly store: Map<string, string>
  readonly sets: Array<[string, string]>
}

/** Build the credential port over one map. */
export function fakeCredentials(initial: Record<string, string> = {}): FakeCredentials {
  const store = new Map(Object.entries(initial))
  const sets: Array<[string, string]> = []
  return {
    store, sets,
    async set(ref, value) { sets.push([ref, value]); store.set(ref, value) },
    async resolve(ref) { const value = store.get(ref); return value === undefined ? undefined : { value } },
  }
}

/** One inbound message fixture. */
export function inbound(patch: Partial<ImInboundMessage> = {}): ImInboundMessage {
  return {
    chatId: 'chat-1', chatKind: 'direct', senderId: 'sender-1', senderName: 'Ada',
    messageId: 'message-1', text: 'Hello', mentioned: false,
    ...patch,
  }
}
