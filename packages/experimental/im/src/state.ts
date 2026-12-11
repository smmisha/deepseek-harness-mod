/**
 * Durable IM state: configured connections, sender decisions, chat-to-Session
 * bindings, the bridge workspace, and adapter cursors, over one storage domain.
 * @module @deepseek-ai/dsh-im/state
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable, type Domain, type DomainGlobal, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import z from 'zod'
import type { ImPlatformId } from './types.ts'

/** One configured platform connection; secrets stay in the credential vault. */
export interface ImConnectionRecord {
  readonly platform: ImPlatformId
  /** Account the credentials belong to, as the platform reported it. */
  readonly account: string
  /** Non-secret field values; secret fields are referenced by credential name. */
  readonly fields: Readonly<Record<string, string>>
  /** When the connection was last saved, in epoch milliseconds. */
  readonly updatedAt: number
}

/** One sender and the owner's decision about them. */
export interface ImSenderRecord {
  readonly platform: ImPlatformId
  readonly senderId: string
  /** Display name the platform reported at request time. */
  readonly name: string
  readonly status: 'pending' | 'approved'
  /** When the sender first asked, in epoch milliseconds. */
  readonly requestedAt: number
  /** When the owner approved, in epoch milliseconds. */
  readonly approvedAt?: number | undefined
}

/** One external chat bound to one harness Session. */
export interface ImChatRecord {
  readonly platform: ImPlatformId
  readonly account: string
  readonly chatId: string
  readonly chatKind: 'direct' | 'group'
  /** Harness Session the chat talks to. */
  readonly sessionId: string
  /** Exclusive assistant output cursor used by the wait loop. */
  readonly lastSeq?: number | undefined
}

/** Bridge settings the card edits. */
export interface ImSettings {
  /** Session workspace; absent uses the default under the harness home. */
  readonly workspaceDir?: string | undefined
}

/** Per-connection adapter cursors. */
export interface ImCursors {
  readonly values: Readonly<Record<string, string>>
}

const connectionSchema = z.object({
  platform: z.enum(['telegram', 'discord', 'slack', 'qq', 'dingtalk', 'feishu', 'wecom', 'weixin']),
  account: z.string(),
  fields: z.record(z.string(), z.string()),
  updatedAt: z.number(),
})

const senderSchema = z.object({
  platform: z.enum(['telegram', 'discord', 'slack', 'qq', 'dingtalk', 'feishu', 'wecom', 'weixin']),
  senderId: z.string(),
  name: z.string(),
  status: z.enum(['pending', 'approved']),
  requestedAt: z.number(),
  approvedAt: z.number().optional(),
})

const chatSchema = z.object({
  platform: z.enum(['telegram', 'discord', 'slack', 'qq', 'dingtalk', 'feishu', 'wecom', 'weixin']),
  account: z.string(),
  chatId: z.string(),
  chatKind: z.enum(['direct', 'group']),
  sessionId: z.string(),
  lastSeq: z.number().optional(),
})

const cursorsSchema = z.object({ values: z.record(z.string(), z.string()) })

const settingsSchema = z.object({ workspaceDir: z.string().optional() })

/** Storage domain the bridge owns. */
export const imDomain = defineDomain({
  name: 'im',
  version: 1,
  tables: {
    connections: domainTable<string, ImConnectionRecord>(connectionSchema),
    senders: domainTable<string, ImSenderRecord>(senderSchema),
    chats: domainTable<string, ImChatRecord>(chatSchema),
    cursors: domainTable<string, ImCursors>(cursorsSchema),
  },
  global: { schema: settingsSchema, initial: {} },
})

/** The tables and global one open bridge keeps. */
export interface ImStore {
  readonly connections: KvTable<string, ImConnectionRecord>
  readonly senders: KvTable<string, ImSenderRecord>
  readonly chats: KvTable<string, ImChatRecord>
  readonly cursors: KvTable<string, ImCursors>
  readonly settings: DomainGlobal<ImSettings>
}

/**
 * Address one connection record.
 * @param platform - platform identity.
 * @returns the record key.
 */
export function connectionRecordKey(platform: ImPlatformId): string {
  return platform
}

/**
 * Address one sender record.
 * @param platform - platform identity.
 * @param senderId - platform sender id.
 * @returns the record key.
 */
export function senderRecordKey(platform: ImPlatformId, senderId: string): string {
  return `${platform}:${senderId}`
}

/**
 * Address one chat binding.
 * @param platform - platform identity.
 * @param account - account identity.
 * @param chatId - platform chat id.
 * @returns the record key.
 */
export function chatRecordKey(platform: ImPlatformId, account: string, chatId: string): string {
  return `${platform}:${account}:${chatId}`
}

/**
 * Open the IM domain for one bridge lifetime.
 * @param ctx - Host context whose storage domain facility serves the bridge.
 * @returns the store handles and their closing disposer.
 */
export async function openImStore(ctx: Context): Promise<{ readonly store: ImStore; readonly close: () => Promise<void> }> {
  const domain: Domain<typeof imDomain> = await ctx.storageDomain.open(imDomain)
  const store: ImStore = {
    connections: domain.table('connections'),
    senders: domain.table('senders'),
    chats: domain.table('chats'),
    cursors: domain.table('cursors'),
    settings: domain.global,
  }
  return { store, close: async () => { await domain.close() } }
}

/**
 * Adapter state view over one connection's durable cursor record.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @param account - account identity.
 * @returns the view the adapter receives.
 */
export function adapterStateOf(store: ImStore, platform: ImPlatformId, account: string): {
  get(key: string): string | undefined
  set(key: string, value: string): Promise<void>
} {
  const recordKey = `${platform}:${account}`
  return {
    get(key) { return store.cursors.get(recordKey)?.values[key] },
    async set(key, value) {
      const current = store.cursors.get(recordKey)?.values ?? {}
      await store.cursors.put(recordKey, { values: { ...current, [key]: value } })
    },
  }
}

/**
 * Record a pending sender request unless the sender is already known.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @param senderId - platform sender id.
 * @param name - display name.
 * @param now - current epoch milliseconds.
 * @returns after the durable write, or immediately for a known sender.
 */
export async function requestSender(
  store: ImStore,
  platform: ImPlatformId,
  senderId: string,
  name: string,
  now: number,
): Promise<void> {
  if (store.senders.get(senderRecordKey(platform, senderId)) !== undefined) return
  await store.senders.put(senderRecordKey(platform, senderId), {
    platform, senderId, name, status: 'pending', requestedAt: now,
  })
}

/**
 * Apply the owner's decision to one sender.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @param senderId - platform sender id.
 * @param approved - whether the sender may talk to the bridge.
 * @param now - current epoch milliseconds.
 */
export async function decideSender(
  store: ImStore,
  platform: ImPlatformId,
  senderId: string,
  approved: boolean,
  now: number,
): Promise<void> {
  const key = senderRecordKey(platform, senderId)
  const current = store.senders.get(key)
  if (current === undefined) return
  if (!approved) {
    await store.senders.delete(key)
    return
  }
  await store.senders.put(key, { ...current, status: 'approved', approvedAt: now })
}

/**
 * Pending senders of one platform, oldest first.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @returns the pending sender records.
 */
export function pendingSenders(store: ImStore, platform: ImPlatformId): ImSenderRecord[] {
  return [...store.senders.entries()]
    .map(([, record]) => record)
    .filter(record => record.platform === platform && record.status === 'pending')
    .sort((left, right) => left.requestedAt - right.requestedAt)
}

/**
 * Approved senders of one platform, oldest approval first.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @returns the approved sender records.
 */
export function approvedSenders(store: ImStore, platform: ImPlatformId): ImSenderRecord[] {
  return [...store.senders.entries()]
    .map(([, record]) => record)
    .filter(record => record.platform === platform && record.status === 'approved')
    .sort((left, right) => (left.approvedAt ?? left.requestedAt) - (right.approvedAt ?? right.requestedAt))
}

/**
 * Whether one sender may talk to the bridge.
 * @param store - open bridge store.
 * @param platform - platform identity.
 * @param senderId - platform sender id.
 * @returns true for an approved sender.
 */
export function senderApproved(store: ImStore, platform: ImPlatformId, senderId: string): boolean {
  return store.senders.get(senderRecordKey(platform, senderId))?.status === 'approved'
}
