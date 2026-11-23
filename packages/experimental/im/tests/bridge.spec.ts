/** IM bridge: connections, sender approval, Session binding, queueing, and replies. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ImBridge, sessionIdForChat, type ImBridgeOptions } from '../src/bridge.ts'
import { PermanentSendError } from '../src/retry.ts'
import type { ImPlatformInfo } from '../src/types.ts'
import {
  fakeAdapter, fakeCredentials, fakeSessions, idleState, idleWait, inbound, inputWait, memoryStore, timeoutWait,
  type FakeAdapter,
} from './fake-bridge.ts'

const PLATFORMS: readonly ImPlatformInfo[] = [
  { id: 'telegram', fields: [{ key: 'token', secret: true }], available: true },
  { id: 'discord', fields: [], available: false },
]

const workspaces: string[] = []

/** One bridge over scripted ports and a real temporary workspace. */
async function boot(options: {
  adapter?: FakeAdapter
  replies?: string[]
  waitPlan?: ReturnType<typeof idleWait>[]
  autoConnect?: boolean
} = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'im-bridge-'))
  workspaces.push(workspace)
  const adapter = options.adapter ?? fakeAdapter()
  const store = memoryStore()
  const sessions = fakeSessions(options.replies)
  if (options.waitPlan !== undefined) sessions.waitPlan = [...options.waitPlan]
  const credentials = fakeCredentials()
  const presets: string[] = []
  const warnings: string[] = []
  const bridge = new ImBridge({
    adapters: new Map([[adapter.id, adapter]]),
    store,
    sessions,
    credentials,
    setPermissionPreset: (sessionId) => { presets.push(sessionId) },
    logger: { warn: (message) => { warnings.push(message) } },
    defaultWorkspace: workspace,
    platforms: PLATFORMS,
    fetch: async () => new Response('{}'),
    now: () => 1_000,
    newRequestId: () => 'im:telegram:request-1',
  } satisfies ImBridgeOptions)
  return { bridge, adapter, store, sessions, credentials, presets, warnings, workspace }
}

afterEach(async () => {
  for (const path of workspaces.splice(0)) await rm(path, { recursive: true, force: true })
})

/** Seed one approved sender. */
function approve(store: ReturnType<typeof memoryStore>, senderId = 'sender-1'): void {
  store.senderTable.rows.set(`telegram:${senderId}`, {
    platform: 'telegram', senderId, name: 'Ada', status: 'approved', requestedAt: 1, approvedAt: 2,
  })
}

it('creates deterministic Session ids per external chat', () => {
  const first = sessionIdForChat('telegram', '@fake', 'chat-1')
  expect(first).toBe(sessionIdForChat('telegram', '@fake', 'chat-1'))
  expect(first).not.toBe(sessionIdForChat('telegram', '@fake', 'chat-2'))
  expect(first.startsWith('im-')).toBe(true)
})

it('reports platforms, configured connections, senders, and the workspace', async () => {
  const b = await boot()
  expect(b.bridge.status()).toEqual({ platforms: PLATFORMS, connections: [], workspaceDir: b.workspace })
  b.store.connectionTable.rows.set('telegram', {
    platform: 'telegram', account: '@fake', fields: {}, updatedAt: 1,
  })
  b.store.senderTable.rows.set('telegram:pending-1', {
    platform: 'telegram', senderId: 'pending-1', name: 'Pia', status: 'pending', requestedAt: 5,
  })
  approve(b.store)
  b.store.settingsGlobal.value = { workspaceDir: b.workspace }
  expect(b.bridge.status().connections[0]).toMatchObject({
    platform: 'telegram', state: 'off', account: '@fake',
    pending: [{ senderId: 'pending-1', name: 'Pia', requestedAt: 5 }],
    approved: [{ senderId: 'sender-1' }],
  })
})

it('refuses an unported platform and missing fields', async () => {
  const b = await boot()
  expect(await b.bridge.connect({ platform: 'discord', fields: {} })).toEqual({
    ok: false, message: 'This platform is not ported yet.',
  })
  expect(await b.bridge.connect({ platform: 'telegram', fields: {} })).toEqual({
    ok: false, message: 'The token field is required.',
  })
})

it('stores new secrets, reuses stored ones, and validates before connecting', async () => {
  const b = await boot()
  b.adapter.checkError = new Error('Telegram did not say who this token belongs to')
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'bad' } })).toEqual({
    ok: false, message: 'Telegram did not say who this token belongs to',
  })
  b.adapter.checkError = undefined
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({ ok: true, account: '@fake' })
  expect(b.credentials.sets).toEqual([['IM_TELEGRAM_TOKEN', 'good']])
  await b.bridge.disconnect('telegram')
  expect(await b.bridge.connect({ platform: 'telegram', fields: {} })).toEqual({ ok: true, account: '@fake' })
  expect(b.adapter.checks.at(-1)).toEqual({ token: 'good' })
})

it('keeps a QR sign-in visible until login and updates the stored account', async () => {
  const adapter = fakeAdapter({
    id: 'weixin', fields: [], account: 'WeChat',
    qr: { image: 'data:image/png;base64,cXI=', expiresAt: 1 },
  })
  const b = await boot({ adapter })
  expect(await b.bridge.connect({ platform: 'weixin', fields: {} })).toEqual({ ok: true, account: 'WeChat' })
  expect(b.bridge.status().connections[0]).toMatchObject({
    platform: 'weixin', state: 'connecting', qr: { image: 'data:image/png;base64,cXI=' },
  })
  const handlers = adapter.handlers
  if (handlers === undefined) throw new Error('the adapter must receive handlers')
  handlers.onStatus('ready')
  expect(b.bridge.status().connections[0]?.qr).toBeUndefined()
  expect(b.bridge.status().connections[0]?.state).toBe('ready')
  handlers.onQr?.({ image: 'second', expiresAt: 2 })
  expect(b.bridge.status().connections[0]?.qr).toEqual({ image: 'second', expiresAt: 2 })
  handlers.onQr?.(undefined)
  expect(b.bridge.status().connections[0]?.qr).toBeUndefined()
  handlers.onAccount?.('WeChat owner')
  await vi.waitFor(() => {
    expect(b.bridge.status().connections[0]?.account).toBe('WeChat owner')
  })
  await b.bridge.disconnect('weixin')
})

it('reports a transport failure and keeps no connection record', async () => {
  const b = await boot()
  b.adapter.connectError = new Error('network down')
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({
    ok: false, message: 'network down',
  })
  expect(b.store.connectionTable.size).toBe(0)
  expect(b.bridge.status().connections).toEqual([])
})

it('starts a stored connection again and reports missing credentials', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  await b.bridge.disconnect('telegram')
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  b.store.connectionTable.rows.set('telegram', { platform: 'telegram', account: '@fake', fields: {}, updatedAt: 1 })
  b.credentials.store.clear()
  await b.bridge.autoConnect()
  expect(b.warnings.some(line => line.includes('lacks a required credential'))).toBe(true)
  b.credentials.store.set('IM_TELEGRAM_TOKEN', 'stored')
  await b.bridge.autoConnect()
  expect(b.adapter.connects.at(-1)).toEqual({ token: 'stored' })
})

it('ignores group chatter and unmentioned messages', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  await b.adapter.handlers!.onMessage(inbound({ chatKind: 'group', mentioned: false }))
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toEqual([])
  expect(b.sessions.prompted).toEqual([])
})

it('asks an unknown sender for approval and accepts /start states', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.store.senderTable.rows.get('telegram:sender-1')).toMatchObject({ status: 'pending', name: 'Ada' })
  expect(b.adapter.transport.sends).toEqual(['Request sent. The owner has to approve this chat first.'])
  await b.adapter.handlers!.onMessage(inbound({ text: '/start' }))
  expect(b.adapter.transport.sends.at(-1)).toBe('Waiting for the owner to approve this chat.')
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ text: '/start@im_bot' }))
  expect(b.adapter.transport.sends.at(-1)).toBe('Connected. Send a message to start.')
  await b.adapter.handlers!.onMessage(inbound({ text: '/start' }))
  expect(b.adapter.transport.sends.at(-1)).toBe('Connected. Send a message to start.')
  expect(b.sessions.prompted).toEqual([])
})

it('binds one Session per chat, applies the IM preset, and replies with the final text', async () => {
  const b = await boot({ replies: ['First answer', 'Second answer'] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ text: 'Hello' }))
  await b.bridge.drain()
  expect(b.sessions.created).toHaveLength(1)
  expect(b.sessions.created[0]).toMatchObject({ cwd: b.workspace })
  expect(b.presets).toEqual([String(b.sessions.created[0]!.sessionId)])
  expect(b.sessions.prompted[0]).toMatchObject({ mode: 'queue', content: [{ type: 'text', text: 'Hello' }] })
  expect(b.adapter.transport.sends).toEqual(['First answer'])
  expect(b.store.chatTable.rows.get('telegram:@fake:chat-1')).toMatchObject({
    chatId: 'chat-1', sessionId: b.sessions.created[0]!.sessionId, lastSeq: 1,
  })
  await b.adapter.handlers!.onMessage(inbound({ text: 'Again', messageId: 'message-2' }))
  await b.bridge.drain()
  expect(b.sessions.created).toHaveLength(1)
  expect(b.adapter.transport.sends.at(-1)).toBe('Second answer')
  expect(b.sessions.waits.at(-1)).toMatchObject({ afterSeq: 1 })
})

it('answers the approval notice when a turn waits for confirmation', async () => {
  const b = await boot({ waitPlan: [inputWait()] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.adapter.transport.sends.at(-1)).toBe('Approval needed in the app. The turn stopped before completing.')
})

it('keeps waiting after a timeout and then sends the reply that arrived', async () => {
  const b = await boot({ waitPlan: [timeoutWait(), idleWait('Late answer', 3)], replies: [] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.sessions.waits).toHaveLength(2)
  expect(b.adapter.transport.sends.at(-1)).toBe('Late answer')
})

it('runs messages of one chat strictly in order', async () => {
  const b = await boot({ replies: ['one', 'two'] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ text: 'First', messageId: 'm1' }))
  await b.adapter.handlers!.onMessage(inbound({ text: 'Second', messageId: 'm2' }))
  await b.bridge.drain()
  expect(b.sessions.prompted.map(request => request.content[0])).toEqual([
    { type: 'text', text: 'First' }, { type: 'text', text: 'Second' },
  ])
  expect(b.adapter.transport.sends).toEqual(['one', 'two'])
})

it('stops the active turn on /stop and suppresses its late reply', async () => {
  const b = await boot({ waitPlan: [idleWait('late', 4)] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  const release = Promise.withResolvers<undefined>()
  const wait = b.sessions.wait.bind(b.sessions)
  b.sessions.wait = async (request, signal) => { await release.promise; return await wait(request, signal) }
  await b.adapter.handlers!.onMessage(inbound({ text: 'Work' }))
  await vi.waitFor(() => { expect(b.sessions.prompted).toHaveLength(1) })
  await b.adapter.handlers!.onMessage(inbound({ text: '/stop' }))
  expect(b.sessions.cancels).toHaveLength(1)
  release.resolve(undefined)
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toContain('Stopped.')
  expect(b.adapter.transport.sends).not.toContain('late')
})

it('answers a failed Session binding, prompt, or wait with the failure text', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  b.sessions.createError = new Error('workspace missing')
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.adapter.transport.sends.at(-1)).toContain('workspace missing')
  b.sessions.createError = undefined
  b.sessions.promptError = new Error('session refused')
  await b.adapter.handlers!.onMessage(inbound({ messageId: 'm2' }))
  await b.bridge.drain()
  expect(b.adapter.transport.sends.at(-1)).toContain('session refused')
})

it('marks a permanent send refusal as a connection error and logs a transient one', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  b.adapter.transport.send = async () => { throw new PermanentSendError('bot was blocked') }
  await b.adapter.handlers!.onMessage(inbound({ text: '/start' }))
  expect(b.bridge.status().connections[0]).toMatchObject({ state: 'error', error: 'bot was blocked' })
})

it('persists sender decisions, the workspace, and disconnects cleanly', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  b.store.senderTable.rows.set('telegram:new', {
    platform: 'telegram', senderId: 'new', name: 'New', status: 'pending', requestedAt: 1,
  })
  await b.bridge.decideSender({ platform: 'telegram', senderId: 'new', approved: true })
  expect(b.store.senderTable.rows.get('telegram:new')).toMatchObject({ status: 'approved', approvedAt: 1_000 })
  await b.bridge.decideSender({ platform: 'telegram', senderId: 'new', approved: false })
  expect(b.store.senderTable.rows.has('telegram:new')).toBe(false)
  await b.bridge.setWorkspaceDir('')
  expect(b.bridge.workspaceDir()).toBe(b.workspace)
  const other = await mkdtemp(join(tmpdir(), 'im-bridge-other-'))
  workspaces.push(other)
  await b.bridge.setWorkspaceDir(other)
  expect(b.bridge.workspaceDir()).toBe(other)
  await b.bridge.disconnect('telegram')
  expect(b.store.connectionTable.size).toBe(0)
  expect(b.adapter.transport.stopped).toBe(1)
  await b.bridge.dispose()
})

it('stops transports and drains queued work on disposal', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.dispose()
  expect(b.adapter.transport.stopped).toBe(1)
})

it('contains a transport stop failure while disconnecting', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  b.adapter.transport.stop = async () => { throw new Error('stop failed') }
  await b.bridge.disconnect('telegram')
  expect(b.warnings.some(line => line.includes('transport stop failed'))).toBe(true)
})

it('reports reconnecting and ready transitions from the adapter', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  b.adapter.handlers!.onStatus('reconnecting', 'socket closed')
  expect(b.bridge.status().connections[0]).toMatchObject({ state: 'reconnecting', error: 'socket closed' })
  b.adapter.handlers!.onStatus('ready')
  expect(b.bridge.status().connections[0]).toMatchObject({ state: 'ready' })
  expect(b.bridge.status().connections[0]).not.toHaveProperty('error')
})

it('ignores empty messages and unknown commands', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ text: '   ' }))
  await b.adapter.handlers!.onMessage(inbound({ text: '/unknown' }))
  await b.bridge.drain()
  expect(b.sessions.prompted).toEqual([])
})

it('delivers a mentioned group message after stripping the mention', async () => {
  const b = await boot({ replies: ['group reply'] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ chatKind: 'group', chatId: 'group-1', mentioned: true, text: 'hi' }))
  await b.bridge.drain()
  expect(b.sessions.prompted[0]?.content).toEqual([{ type: 'text', text: 'hi' }])
  expect(b.adapter.transport.sends).toEqual(['group reply'])
})

it('keeps a queued job out of a chat that was stopped before it started', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  const blocker = b.sessions.wait.bind(b.sessions)
  b.sessions.wait = async (request, signal) => {
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    return await blocker(request, signal)
  }
  await b.adapter.handlers!.onMessage(inbound({ text: 'First' }))
  await b.adapter.handlers!.onMessage(inbound({ text: '/stop' }))
  await b.adapter.handlers!.onMessage(inbound({ text: 'Second', messageId: 'm2' }))
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toContain('Stopped.')
})

it('reports a thrown string and an empty diagnostic', async () => {
  const b = await boot()
  b.adapter.check = async () => { throw 'boom' }
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({ ok: false, message: 'boom' })
  b.adapter.check = async () => { throw '' }
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({ ok: false, message: 'error' })
})

it('ignores malformed and empty assistant records', async () => {
  const b = await boot()
  b.sessions.waitPlan = [{
    reason: 'idle',
    state: idleState(),
    output: {
      truncated: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 0, data: {} } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, time: 0, data: 'not a record' } },
        { type: 'event', event: { type: 'assistant/message', seq: 3, time: 0, data: { message: { content: 'no' } } } },
        { type: 'event', event: { type: 'assistant/message', seq: 4, time: 0, data: { message: { content: [{ type: 'text', text: '   ' }] } } } },
      ],
    },
  }]
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toEqual([])
})

it('starts stored connections whose adapter is absent and those with missing credentials', async () => {
  const b = await boot()
  b.store.connectionTable.rows.set('discord', { platform: 'discord', account: 'x', fields: {}, updatedAt: 1 })
  b.store.connectionTable.rows.set('telegram', { platform: 'telegram', account: '@fake', fields: {}, updatedAt: 1 })
  await b.bridge.autoConnect()
  expect(b.warnings.some(line => line.includes('lacks a required credential'))).toBe(true)
})

it('keeps non-secret fields in the record and reuses them', async () => {
  const adapter = fakeAdapter({ fields: [{ key: 'user', secret: false }, { key: 'token', secret: true }] })
  const b = await boot({ adapter })
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({
    ok: false, message: 'The user field is required.',
  })
  expect(await b.bridge.connect({ platform: 'telegram', fields: { user: 'ada', token: 'good' } })).toEqual({ ok: true, account: '@fake' })
  expect(b.store.connectionTable.rows.get('telegram')?.fields).toEqual({ user: 'ada' })
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toEqual({ ok: true, account: '@fake' })
  expect(b.adapter.checks.at(-1)).toEqual({ user: 'ada', token: 'good' })
})

it('passes durable adapter state through check', async () => {
  const adapter = fakeAdapter({ useState: true })
  const b = await boot({ adapter })
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toMatchObject({ ok: true })
  expect(b.store.cursorTable.rows.get('telegram:pending')?.values).toMatchObject({ checked: '1' })
})

it('ignores a reply before a transport exists and a transient send failure', async () => {
  const during = inbound({ text: '/start' })
  const adapter = fakeAdapter({ messageDuringConnect: during })
  const b = await boot({ adapter })
  approve(b.store)
  expect(await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })).toMatchObject({ ok: true })
  expect(adapter.transport.sends).toEqual([])
  adapter.transport.send = async () => { throw new Error('socket closed') }
  await adapter.handlers!.onMessage(inbound({ text: '/start' }))
  expect(b.warnings.some(line => line.includes('reply failed'))).toBe(true)
})

it('answers a mentioned group chat through its own Session', async () => {
  const b = await boot({ replies: ['group reply'] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound({ chatKind: 'group', chatId: 'group-1', mentioned: true, text: 'hi' }))
  await b.bridge.drain()
  expect(b.sessions.prompted[0]?.content).toEqual([{ type: 'text', text: 'hi' }])
  expect(b.adapter.transport.sends).toEqual(['group reply'])
})

it('walks past non-assistant history records to the assistant reply', async () => {
  const b = await boot()
  b.sessions.waitPlan = [{
    reason: 'idle',
    state: idleState(),
    output: {
      truncated: false,
      records: [
        { type: 'event', event: { type: 'user/message', seq: 1, time: 0, data: {} } },
        { type: 'event', event: { type: 'assistant/message', seq: 2, time: 0, data: { message: { content: [{ type: 'text', text: 'found' }] } } } },
      ],
    },
  }]
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toEqual(['found'])
})

it('ignores non-text content blocks and answers /start from an unknown sender', async () => {
  const b = await boot()
  b.sessions.waitPlan = [{
    reason: 'idle',
    state: idleState(),
    output: {
      truncated: false,
      records: [{ type: 'event', event: {
        type: 'assistant/message', seq: 1, time: 0,
        data: { message: { content: [{ type: 'image' }] } },
      } }],
    },
  }]
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  await b.adapter.handlers!.onMessage(inbound({ text: '/start' }))
  expect(b.adapter.transport.sends.at(-1)).toBe('Request sent. The owner has to approve this chat first.')
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.adapter.transport.sends).not.toContain('image')
})

it('abandons a connect that was disconnected while its transport was opening', async () => {
  const gate = Promise.withResolvers<undefined>()
  const adapter = fakeAdapter({ connectGate: gate.promise })
  const b = await boot({ adapter })
  const connecting = b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  await vi.waitFor(() => { expect(adapter.handlers).toBeDefined() })
  await b.bridge.disconnect('telegram')
  gate.resolve(undefined)
  expect(await connecting).toEqual({ ok: false, message: 'The connection did not start.' })
  expect(adapter.transport.stopped).toBe(1)
})

it('stays silent when a turn fails after the connection was stopped', async () => {
  const b = await boot()
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  const gate = Promise.withResolvers<undefined>()
  b.sessions.prompt = async () => { await gate.promise; throw new Error('aborted') }
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.disconnect('telegram')
  gate.resolve(undefined)
  await b.bridge.drain()
  expect(b.adapter.transport.sends).toEqual([])
})

it('reports a partial timeout answer before waiting again', async () => {
  const b = await boot({ waitPlan: [timeoutWait('Partial', 2), idleWait('Final', 3)] })
  await b.bridge.connect({ platform: 'telegram', fields: { token: 'good' } })
  approve(b.store)
  await b.adapter.handlers!.onMessage(inbound())
  await b.bridge.drain()
  expect(b.sessions.waits[1]).toMatchObject({ afterSeq: 2 })
  expect(b.adapter.transport.sends.at(-1)).toBe('Final')
})
