/** IM bridge service: Remote wiring, workspace choice, transport start, and message flow. */
import { Context } from '@deepseek-ai/cordis'
import type {
  SessionCancelRequest, SessionCreateRequest, SessionPromptRequest, SessionWaitRequest,
} from '@deepseek-ai/dsh-api-session-controller/types'
import { afterEach, expect, it, vi } from 'vitest'
import ImBridgeService, { type Config } from '../src/index.ts'
import { IM_PERMISSION_PRESET } from '../src/bridge.ts'
import { fakeStorageDomain, type MemoryTable } from './fake-domain.ts'
import { fakeCredentials, fakeSessions, idleWait } from './fake-bridge.ts'

/** One JSON answer. */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

/** Pending Bot API answer. */
function pending(): Promise<Response> {
  return new Promise<Response>(() => {})
}

/** One Telegram fetch script. */
function telegramFetch(options: {
  getMe?: () => Response | Promise<Response>
  updates?: Array<() => Response | Promise<Response>>
} = {}) {
  const queue = [...(options.updates ?? [])]
  const calls: string[] = []
  const bodies: string[] = []
  const mock = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push(url)
    if (typeof init?.body === 'string') bodies.push(init.body)
    if (url.includes('/getMe')) return options.getMe?.() ?? json({ ok: true, result: { id: 7, username: 'im_bot' } })
    if (url.includes('/getUpdates')) { console.log('GU', queue.length); const next = queue.shift(); return next?.() ?? pending() }
    if (url.includes('/sendMessage') || url.includes('/sendChatAction')) return json({ ok: true, result: { message_id: 1 } })
    throw new Error(`unexpected fetch ${url}`)
  })
  return { mock, calls, bodies }
}

/** Boot the service over scripted services. */
async function boot(options: {
  config?: Partial<Config>
  getMe?: () => Response | Promise<Response>
  updates?: Array<() => Response | Promise<Response>>
  autoConnect?: boolean
  prepopulate?: (tables: (name: string) => MemoryTable<string, unknown>) => void
  credentials?: Record<string, string>
  sessions?: ReturnType<typeof fakeSessions>
  missingAgent?: boolean
  gated?: boolean
} = {}) {
  const gate = options.gated === true ? Promise.withResolvers<undefined>() : undefined
  const domain = fakeStorageDomain({}, gate?.promise)
  const credentials = fakeCredentials(options.credentials ?? {})
  const sessions = options.sessions ?? fakeSessions([])
  const agents = { get: vi.fn(() => (options.missingAgent === true ? undefined : { session: {} })) }
  const permissionPresets = { set: vi.fn() }
  const fetchScript = telegramFetch({
    ...(options.getMe === undefined ? {} : { getMe: options.getMe }),
    ...(options.updates === undefined ? {} : { updates: options.updates }),
  })
  vi.stubGlobal('fetch', fetchScript.mock)
  const ctx = new Context()
  ctx.provide('storageDomain', domain.facility as never)
  ctx.provide('credentials', credentials as never)
  ctx.provide('sessionController', {
    create: (request: SessionCreateRequest) => sessions.create(request),
    prompt: (request: SessionPromptRequest, signal: AbortSignal) => sessions.prompt(request, signal),
    wait: (request: SessionWaitRequest, signal: AbortSignal) => sessions.wait(request, signal),
    cancel: (request: SessionCancelRequest) => sessions.cancel(request),
  } as never)
  ctx.provide('agents', agents as never)
  ctx.provide('permissionPresets', permissionPresets as never)
  options.prepopulate?.(domain.tables)
  const fiber = ctx.plugin(ImBridgeService, {
    workspaceDir: '', autoConnect: options.autoConnect ?? false, ...options.config,
  })
  await fiber
  return {
    ctx, fiber, domain, credentials, sessions, agents, permissionPresets, fetchScript,
    service: ctx.im,
    releaseOpen: () => { gate?.resolve(undefined) },
    stop: async (): Promise<void> => { gate?.resolve(undefined); await fiber.dispose(); vi.unstubAllGlobals() },
  }
}

afterEach(() => { vi.unstubAllGlobals() })

it('lists all eight platforms with the ported adapters connectable', async () => {
  const b = await boot()
  try {
    const status = await b.service.status()
    expect(status.platforms.map(platform => platform.id)).toEqual([
      'telegram', 'weixin', 'feishu', 'dingtalk', 'wecom', 'qq', 'discord', 'slack',
    ])
    expect(status.platforms.filter(platform => platform.available).map(platform => platform.id)).toEqual([
      'telegram', 'weixin', 'feishu', 'dingtalk', 'wecom', 'qq', 'discord', 'slack',
    ])
    expect(status.platforms.find(platform => platform.id === 'discord')?.fields).toEqual([{ key: 'token', secret: true }])
    expect(status.platforms.find(platform => platform.id === 'weixin')?.fields).toEqual([])
    expect(status.platforms.find(platform => platform.id === 'feishu')?.fields?.map(field => field.key)).toEqual([
      'domain', 'appId', 'appSecret',
    ])
    expect(status.platforms.find(platform => platform.id === 'wecom')?.fields?.map(field => field.key)).toEqual([
      'botId', 'secret',
    ])
    expect(status.connections).toEqual([])
    expect(status.workspaceDir).toContain('im')
  } finally { await b.stop() }
})

it('connects Telegram through the Remote and stores the secret', async () => {
  const b = await boot()
  try {
    expect(await b.service.connect({ platform: 'telegram', fields: { token: ' bot-token ' } })).toEqual({
      ok: true, account: '@im_bot',
    })
    expect(b.credentials.sets).toEqual([['IM_TELEGRAM_TOKEN', 'bot-token']])
    await vi.waitFor(async () => { expect((await b.service.status()).connections[0]).toMatchObject({ state: 'ready', account: '@im_bot' }) })
  } finally { await b.stop() }
})

it('reports a refused Telegram token', async () => {
  const b = await boot({ getMe: () => json({ ok: false, description: 'Unauthorized' }, 401) })
  try {
    expect(await b.service.connect({ platform: 'telegram', fields: { token: 'bad' } })).toEqual({
      ok: false, message: 'Unauthorized',
    })
  } finally { await b.stop() }
})

it('persists and validates the workspace choice', async () => {
  const b = await boot()
  const absoluteDir = process.platform === 'win32' ? 'C:\\im-work' : '/im-work'
  try {
    expect(await b.service.setWorkspace({ workspaceDir: 'relative/dir' })).toEqual({
      ok: false, message: 'The workspace must be an absolute directory.',
    })
    const dir = b.domain.tables('connections')
    expect(dir.size).toBe(0)
    expect(await b.service.setWorkspace({ workspaceDir: absoluteDir })).toEqual({ ok: true })
    expect((await b.service.status()).workspaceDir).toBe(absoluteDir)
    expect(await b.service.setWorkspace({ workspaceDir: '' })).toEqual({ ok: true })
    expect((await b.service.status()).workspaceDir).toContain('im')
  } finally { await b.stop() }
})

it('approves and rejects one sender', async () => {
  const b = await boot()
  try {
    b.domain.tables('senders').rows.set('telegram:new', {
      platform: 'telegram', senderId: 'new', name: 'New', status: 'pending', requestedAt: 1,
    })
    await b.service.decideSender({ platform: 'telegram', senderId: 'new', approved: true })
    expect(b.domain.tables('senders').rows.get('telegram:new')).toMatchObject({ status: 'approved' })
    await b.service.decideSender({ platform: 'telegram', senderId: 'new', approved: false })
    expect(b.domain.tables('senders').rows.has('telegram:new')).toBe(false)
  } finally { await b.stop() }
})

it('disconnects one connection and closes the store on disposal', async () => {
  const b = await boot()
  await b.service.connect({ platform: 'telegram', fields: { token: 'bot-token' } })
  await b.service.disconnect('telegram')
  expect((await b.service.status()).connections).toEqual([])
  await b.stop()
  expect(b.domain.domains[0]!.closes).toBe(1)
})

it('reconnects a stored connection from the credential vault', async () => {
  const b = await boot({
    autoConnect: true,
    credentials: { IM_TELEGRAM_TOKEN: 'stored-token' },
    prepopulate: (tables) => {
      tables('connections').rows.set('telegram', {
        platform: 'telegram', account: '@im_bot', fields: {}, updatedAt: 1,
      })
    },
  })
  try {
    await b.ctx.im.status()
    await vi.waitFor(async () => {
      expect((await b.service.status()).connections[0]).toMatchObject({ state: 'ready', account: '@im_bot' })
    })
    expect(b.fetchScript.calls.some(url => url.includes('/getMe'))).toBe(true)
  } finally { await b.stop() }
})

it('turns one approved Telegram message into a Session prompt and reply', async () => {
  const sessions = fakeSessions(['Answer'])
  sessions.waitPlan = [idleWait('Answer', 1)]
  const b = await boot({
    sessions,
    updates: [() => json({
      ok: true,
      result: [{
        update_id: 1,
        message: {
          message_id: 2,
          date: 1,
          text: 'Hello there',
          chat: { id: 1, type: 'private' },
          from: { id: 2, first_name: 'Ada' },
        },
      }],
    })],
    prepopulate: (tables) => {
      tables('senders').rows.set('telegram:2', {
        platform: 'telegram', senderId: '2', name: 'Ada', status: 'approved', requestedAt: 1, approvedAt: 2,
      })
    },
  })
  try {
    expect(await b.service.connect({ platform: 'telegram', fields: { token: 'bot-token' } })).toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(sessions.prompted).toHaveLength(1) })
    expect(sessions.prompted[0]).toMatchObject({ mode: 'queue', content: [{ type: 'text', text: 'Hello there' }] })
    await vi.waitFor(() => { expect(b.permissionPresets.set).toHaveBeenCalledWith({}, IM_PERMISSION_PRESET) })
    await vi.waitFor(() => { expect(b.fetchScript.calls.some(url => url.includes('/sendMessage'))).toBe(true) })
  } finally { await b.stop() }
})

it('answers an unknown Telegram sender with a request', async () => {
  const b = await boot({
    updates: [() => json({
      ok: true,
      result: [{
        update_id: 1,
        message: {
          message_id: 2,
          date: 1,
          text: 'Hello',
          chat: { id: 1, type: 'private' },
          from: { id: 9, first_name: 'Eve' },
        },
      }],
    })],
  })
  try {
    await b.service.connect({ platform: 'telegram', fields: { token: 'bot-token' } })
    await vi.waitFor(async () => {
      expect((await b.service.status()).connections[0]?.pending).toHaveLength(1)
    })
    await vi.waitFor(() => { expect(b.fetchScript.calls.some(url => url.includes('/sendMessage'))).toBe(true) })
  } finally { await b.stop() }
})

it('cancels the bound chat on a Telegram /stop', async () => {
  const sessions = fakeSessions([])
  sessions.waitPlan = [idleWait('Answer', 1)]
  const releaseStop = Promise.withResolvers<undefined>()
  const b = await boot({
    sessions,
    prepopulate: (tables) => {
      tables('senders').rows.set('telegram:2', {
        platform: 'telegram', senderId: '2', name: 'Ada', status: 'approved', requestedAt: 1, approvedAt: 2,
      })
    },
    updates: [
      () => json({
        ok: true,
        result: [{
          update_id: 1,
          message: { message_id: 2, date: 1, text: 'Work', chat: { id: 1, type: 'private' }, from: { id: 2, first_name: 'Ada' } },
        }],
      }),
      async () => {
        await releaseStop.promise
        return json({
          ok: true,
          result: [{
            update_id: 2,
            message: { message_id: 3, date: 2, text: '/stop', chat: { id: 1, type: 'private' }, from: { id: 2, first_name: 'Ada' } },
          }],
        })
      },
    ],
  })
  try {
    await b.service.connect({ platform: 'telegram', fields: { token: 'bot-token' } })
    await vi.waitFor(() => { expect(sessions.prompted).toHaveLength(1) })
    releaseStop.resolve(undefined)
    await vi.waitFor(() => { expect(sessions.cancels).toHaveLength(1) })
    expect(sessions.cancels[0]).toMatchObject({ mode: 'immediate' })
    await vi.waitFor(() => { expect(b.fetchScript.bodies.some(body => body.includes('Stopped.'))).toBe(true) })
  } finally { await b.stop() }
})

it('reports a Session that did not stay active for its permission preset', async () => {
  const sessions = fakeSessions([])
  sessions.waitPlan = [idleWait('Answer', 1)]
  const b = await boot({
    sessions,
    missingAgent: true,
    prepopulate: (tables) => {
      tables('senders').rows.set('telegram:2', {
        platform: 'telegram', senderId: '2', name: 'Ada', status: 'approved', requestedAt: 1, approvedAt: 2,
      })
    },
    updates: [() => json({
      ok: true,
      result: [{
        update_id: 1,
        message: { message_id: 2, date: 1, text: 'Hi', chat: { id: 1, type: 'private' }, from: { id: 2, first_name: 'Ada' } },
      }],
    })],
  })
  try {
    await b.service.connect({ platform: 'telegram', fields: { token: 'bot-token' } })
    await vi.waitFor(() => {
      expect(b.fetchScript.bodies.some(body => body.includes('did not stay active'))).toBe(true)
    })
  } finally { await b.stop() }
})

it('uses the configured workspace and warns about a missing stored credential', async () => {
  const b = await boot({
    config: { workspaceDir: 'C:\\im-work' },
    autoConnect: true,
    gated: true,
    prepopulate: (tables) => {
      tables('connections').rows.set('telegram', { platform: 'telegram', account: '@im_bot', fields: {}, updatedAt: 1 })
    },
  })
  const warn = vi.spyOn(b.ctx.logger, 'warn')
  try {
    b.releaseOpen()
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith(expect.stringContaining('lacks a required credential')) })
    expect((await b.service.status()).workspaceDir).toBe('C:\\im-work')
  } finally { await b.stop() }
})
