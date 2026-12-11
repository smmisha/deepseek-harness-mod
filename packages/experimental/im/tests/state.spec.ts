/**
 * `@deepseek-ai/dsh-im` durable state: record keys, the storage domain spec,
 * sender decisions, and adapter cursors over in-memory domain handles.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  adapterStateOf,
  approvedSenders,
  chatRecordKey,
  connectionRecordKey,
  decideSender,
  imDomain,
  openImStore,
  pendingSenders,
  requestSender,
  senderApproved,
  senderRecordKey,
} from '../src/state.ts'
import type {
  ImChatRecord,
  ImConnectionRecord,
  ImCursors,
  ImSenderRecord,
  ImSettings,
  ImStore,
} from '../src/state.ts'

/** In-memory `KvTable` covering every operation the domain table handle declares. */
class MemoryTable<K extends string, V> implements KvTable<K, V> {
  private readonly records = new Map<K, V>()
  /** Keys written through `put`, in call order, so a repeated write stays observable. */
  readonly putKeys: K[] = []

  get(key: K): V | undefined {
    return this.records.get(key)
  }

  entries(): IterableIterator<[K, V]> {
    return [...this.records.entries()][Symbol.iterator]()
  }

  keys(): IterableIterator<K> {
    return [...this.records.keys()][Symbol.iterator]()
  }

  get size(): number {
    return this.records.size
  }

  async put(key: K, value: V): Promise<void> {
    this.putKeys.push(key)
    this.records.set(key, value)
  }

  async delete(key: K): Promise<boolean> {
    return this.records.delete(key)
  }

  async deleteMany(keys: readonly K[]): Promise<number> {
    let removed = 0
    for (const key of new Set(keys)) {
      if (this.records.delete(key)) removed += 1
    }
    return removed
  }

  async update(key: K, fn: (current: V) => V): Promise<V> {
    const current = this.records.get(key)
    if (current === undefined) throw new Error(`no record '${key}'`)
    const next = fn(current)
    this.records.set(key, next)
    return next
  }
}

/** In-memory `DomainGlobal` holding the settings value the store writes. */
class MemoryGlobal<G> implements DomainGlobal<G> {
  constructor(private current: G) {}

  get(): G {
    return this.current
  }

  async set(value: G): Promise<void> {
    this.current = value
  }
}

/** The `im` domain one `openImStore` call receives, with the handles and calls it observed. */
class FakeImDomain {
  readonly tables = {
    connections: new MemoryTable<string, ImConnectionRecord>(),
    senders: new MemoryTable<string, ImSenderRecord>(),
    chats: new MemoryTable<string, ImChatRecord>(),
    cursors: new MemoryTable<string, ImCursors>(),
  }
  readonly global = new MemoryGlobal<ImSettings>({})
  /** Table names the store asked for, in call order. */
  readonly requestedTables: string[] = []
  closeCalls = 0

  table<N extends keyof FakeImDomain['tables']>(name: N): FakeImDomain['tables'][N] {
    this.requestedTables.push(name)
    return this.tables[name]
  }

  async close(): Promise<void> {
    this.closeCalls += 1
  }
}

/** A store opened over the fake domain, plus what the fake observed. */
interface Harness {
  readonly store: ImStore
  readonly domain: FakeImDomain
  readonly openedSpecs: (typeof imDomain)[]
  readonly close: () => Promise<void>
}

/**
 * Open a bridge store over a fake storage-domain facility.
 * @returns the store, the fake domain it is wired to, and the closing disposer.
 */
async function harness(): Promise<Harness> {
  const domain = new FakeImDomain()
  const openedSpecs: (typeof imDomain)[] = []
  const ctx = new Context()
  // The fake stands in for the mounted facility; only `open` is reached here.
  ctx.provide('storageDomain', {
    open: (spec: typeof imDomain) => {
      openedSpecs.push(spec)
      return Promise.resolve(domain)
    },
  } as never)
  const { store, close } = await openImStore(ctx)
  return { store, domain, openedSpecs, close }
}

describe('record keys', () => {
  it('addresses one connection, sender, and chat', () => {
    expect(connectionRecordKey('telegram')).toBe('telegram')
    expect(senderRecordKey('discord', 'user-1')).toBe('discord:user-1')
    expect(chatRecordKey('slack', 'account-1', 'chat-1')).toBe('slack:account-1:chat-1')
  })
})

describe('imDomain', () => {
  it('declares the four tables and the settings global', () => {
    expect(imDomain.name).toBe('im')
    expect(imDomain.version).toBe(1)
    expect(Object.keys(imDomain.tables)).toEqual(['connections', 'senders', 'chats', 'cursors'])
    expect(imDomain.global.initial).toEqual({})
    expect(imDomain.global.schema.safeParse({}).success).toBe(true)
    expect(imDomain.global.schema.safeParse({ workspaceDir: 'workspace' }).success).toBe(true)
  })

  it('parses one valid sample per table schema', () => {
    const connection: ImConnectionRecord = {
      platform: 'telegram',
      account: 'owner',
      fields: { token: 'secret' },
      updatedAt: 10,
    }
    expect(imDomain.tables.connections.valueSchema.safeParse(connection).success).toBe(true)
    const sender: ImSenderRecord = {
      platform: 'telegram',
      senderId: 'sender-1',
      name: 'Ada',
      status: 'approved',
      requestedAt: 20,
      approvedAt: 30,
    }
    expect(imDomain.tables.senders.valueSchema.safeParse(sender).success).toBe(true)
    const chat: ImChatRecord = {
      platform: 'telegram',
      account: 'owner',
      chatId: 'chat-1',
      chatKind: 'group',
      sessionId: 'session-1',
      lastSeq: 40,
    }
    expect(imDomain.tables.chats.valueSchema.safeParse(chat).success).toBe(true)
    const cursors: ImCursors = { values: { offset: '50' } }
    expect(imDomain.tables.cursors.valueSchema.safeParse(cursors).success).toBe(true)
  })

  it('rejects a sender status and a chat kind outside the declared unions', () => {
    const sender: ImSenderRecord = {
      platform: 'telegram', senderId: 'sender-1', name: 'Ada', status: 'pending', requestedAt: 20,
    }
    expect(imDomain.tables.senders.valueSchema.safeParse({ ...sender, status: 'blocked' }).success).toBe(false)
    const chat: ImChatRecord = {
      platform: 'telegram', account: 'owner', chatId: 'chat-1', chatKind: 'direct', sessionId: 'session-1',
    }
    expect(imDomain.tables.chats.valueSchema.safeParse({ ...chat, chatKind: 'channel' }).success).toBe(false)
  })
})

describe('openImStore', () => {
  it('opens the im domain over the facility and closes it once', async () => {
    const { store, domain, openedSpecs, close } = await harness()
    expect(openedSpecs).toHaveLength(1)
    expect(openedSpecs[0]).toBe(imDomain)
    expect(domain.requestedTables).toEqual(['connections', 'senders', 'chats', 'cursors'])
    expect(store.connections).toBe(domain.tables.connections)
    expect(store.senders).toBe(domain.tables.senders)
    expect(store.chats).toBe(domain.tables.chats)
    expect(store.cursors).toBe(domain.tables.cursors)
    expect(store.settings).toBe(domain.global)
    const connection: ImConnectionRecord = {
      platform: 'telegram', account: 'owner', fields: { token: 'secret' }, updatedAt: 10,
    }
    await store.connections.put(connectionRecordKey('telegram'), connection)
    expect(domain.tables.connections.get('telegram')).toEqual(connection)
    expect(store.settings.get()).toEqual({})
    await store.settings.set({ workspaceDir: 'workspace' })
    expect(domain.global.get()).toEqual({ workspaceDir: 'workspace' })
    await close()
    expect(domain.closeCalls).toBe(1)
  })
})

describe('adapterStateOf', () => {
  it('reads and writes one connection’s cursors and merges with the stored values', async () => {
    const { store } = await harness()
    const state = adapterStateOf(store, 'telegram', 'owner')
    expect(state.get('offset')).toBeUndefined()
    await state.set('offset', '41')
    expect(state.get('offset')).toBe('41')
    await state.set('token', 'abc')
    expect(store.cursors.get('telegram:owner')).toEqual({ values: { offset: '41', token: 'abc' } })
    expect(state.get('token')).toBe('abc')
    expect(state.get('missing')).toBeUndefined()
  })
})

describe('requestSender', () => {
  it('records a pending sender once and leaves a known sender untouched', async () => {
    const { store, domain } = await harness()
    await requestSender(store, 'telegram', 'sender-1', 'Ada', 100)
    const key = senderRecordKey('telegram', 'sender-1')
    expect(store.senders.get(key)).toEqual({
      platform: 'telegram', senderId: 'sender-1', name: 'Ada', status: 'pending', requestedAt: 100,
    })
    await requestSender(store, 'telegram', 'sender-1', 'Eve', 200)
    expect(domain.tables.senders.putKeys).toEqual([key])
    expect(store.senders.get(key)).toEqual({
      platform: 'telegram', senderId: 'sender-1', name: 'Ada', status: 'pending', requestedAt: 100,
    })
  })
})

describe('decideSender', () => {
  it('approves in place, deletes on rejection, and ignores an unknown sender', async () => {
    const { store } = await harness()
    await requestSender(store, 'telegram', 'sender-1', 'Ada', 100)
    await requestSender(store, 'telegram', 'sender-2', 'Bob', 110)
    await decideSender(store, 'telegram', 'sender-1', true, 500)
    expect(store.senders.get(senderRecordKey('telegram', 'sender-1'))).toEqual({
      platform: 'telegram', senderId: 'sender-1', name: 'Ada', status: 'approved', requestedAt: 100, approvedAt: 500,
    })
    await decideSender(store, 'telegram', 'sender-2', false, 600)
    expect(store.senders.get(senderRecordKey('telegram', 'sender-2'))).toBeUndefined()
    await decideSender(store, 'telegram', 'unknown', true, 700)
    expect(store.senders.size).toBe(1)
  })
})

describe('pendingSenders', () => {
  it('lists one platform’s pending senders oldest first', async () => {
    const { store } = await harness()
    await requestSender(store, 'telegram', 'late', 'Late', 300)
    await requestSender(store, 'telegram', 'early', 'Early', 100)
    await requestSender(store, 'discord', 'elsewhere', 'Elsewhere', 50)
    await requestSender(store, 'telegram', 'decided', 'Decided', 200)
    await decideSender(store, 'telegram', 'decided', true, 400)
    expect(pendingSenders(store, 'telegram').map(record => record.senderId)).toEqual(['early', 'late'])
    expect(pendingSenders(store, 'slack')).toEqual([])
  })
})

describe('approvedSenders', () => {
  it('lists one platform’s approved senders oldest decision first, falling back to the request time', async () => {
    const { store } = await harness()
    await requestSender(store, 'telegram', 'late-approval', 'Late', 100)
    await requestSender(store, 'telegram', 'early-approval', 'Early', 200)
    await requestSender(store, 'telegram', 'pending', 'Pending', 70)
    await requestSender(store, 'discord', 'elsewhere', 'Elsewhere', 10)
    await decideSender(store, 'telegram', 'late-approval', true, 900)
    await decideSender(store, 'telegram', 'early-approval', true, 300)
    await decideSender(store, 'discord', 'elsewhere', true, 20)
    // An approved record with no approval time falls back to its request time for ordering.
    await store.senders.put(senderRecordKey('telegram', 'fallback'), {
      platform: 'telegram', senderId: 'fallback', name: 'Fallback', status: 'approved', requestedAt: 50,
    })
    expect(approvedSenders(store, 'telegram').map(record => record.senderId))
      .toEqual(['fallback', 'early-approval', 'late-approval'])
    expect(approvedSenders(store, 'slack')).toEqual([])
    // Two approval-less records compare their request times on both sides of the comparator.
    const { store: fallbackStore } = await harness()
    await fallbackStore.senders.put(senderRecordKey('telegram', 'first'), {
      platform: 'telegram', senderId: 'first', name: 'First', status: 'approved', requestedAt: 50,
    })
    await fallbackStore.senders.put(senderRecordKey('telegram', 'second'), {
      platform: 'telegram', senderId: 'second', name: 'Second', status: 'approved', requestedAt: 60,
    })
    expect(approvedSenders(fallbackStore, 'telegram').map(record => record.senderId)).toEqual(['first', 'second'])
  })
})

describe('senderApproved', () => {
  it('reports approved senders only', async () => {
    const { store } = await harness()
    await requestSender(store, 'telegram', 'pending', 'Pending', 100)
    await requestSender(store, 'telegram', 'approved', 'Approved', 110)
    await decideSender(store, 'telegram', 'approved', true, 500)
    expect(senderApproved(store, 'telegram', 'pending')).toBe(false)
    expect(senderApproved(store, 'telegram', 'approved')).toBe(true)
    expect(senderApproved(store, 'telegram', 'absent')).toBe(false)
  })
})
