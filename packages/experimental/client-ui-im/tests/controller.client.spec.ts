/** Snapshot reads, form validation, and actions of the IM bridge card. */
import { expect, it, vi } from 'vitest'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ImConnectOutcome, ImConnectRequest, ImDecideSenderRequest, ImPlatformId, ImPlatformInfo, ImStatus,
  ImWorkspaceOutcome, ImWorkspaceRequest,
} from '@deepseek-ai/dsh-im/types'
import { FIELD_REQUIRED, ImCardController, WORKSPACE_INVALID } from '../src/client/im-card-controller.ts'
import type { ImRemote } from '../src/client/im-port.ts'
import { apply as applyHost } from '../src/index.ts'

const telegram: ImPlatformInfo = { id: 'telegram', fields: [{ key: 'token', secret: true }], available: true }
const slack: ImPlatformInfo = { id: 'slack', fields: [], available: false }

/** One bridge snapshot the fake Host returns. */
function snapshot(platforms: readonly ImPlatformInfo[] = [telegram, slack]): ImStatus {
  return { platforms, connections: [], workspaceDir: '/home/reader/.dsh/im/workspace' }
}

/** One gateway failure result. */
function failure<Payload>(message: string): RemoteResult<Payload> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

/** Fake Remote namespace with every call scriptable. */
function remoteOf() {
  const status = vi.fn(async (): Promise<RemoteResult<ImStatus>> => ({ ok: true, value: snapshot() }))
  const connect = vi.fn(async (_request: ImConnectRequest): Promise<RemoteResult<ImConnectOutcome>> => ({
    ok: true, value: { ok: true, account: 'the-account' },
  }))
  const disconnect = vi.fn(async (_platform: ImPlatformId): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const decideSender = vi.fn(async (_request: ImDecideSenderRequest): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const setWorkspace = vi.fn(async (_request: ImWorkspaceRequest): Promise<RemoteResult<ImWorkspaceOutcome>> => ({
    ok: true, value: { ok: true },
  }))
  const remote: ImRemote = { status, connect, disconnect, decideSender, setWorkspace }
  return { remote, status, connect, disconnect, decideSender, setWorkspace }
}

/** Build a controller over the fake Remote and expose its published state. */
function fixture(options: {
  logger?: { warn(message: string): void }
  prepare?: (calls: ReturnType<typeof remoteOf>) => void
} = {}) {
  const calls = remoteOf()
  options.prepare?.(calls)
  const controller = new ImCardController({
    remote: calls.remote,
    ...options.logger === undefined ? {} : { logger: options.logger },
  })
  const state = () => controller.inject().hooks.im.getSnapshot()
  return { ...calls, controller, state }
}

/** Wait for the card to publish one phase. */
async function publish(b: ReturnType<typeof fixture>, phase: 'loading' | 'ready' | 'unavailable'): Promise<void> {
  await vi.waitFor(() => { expect(b.state().phase).toBe(phase) })
}

it('starts loading and publishes the bridge snapshot', async () => {
  const b = fixture()
  try {
    expect(b.state()).toMatchObject({ phase: 'loading', workspaceSaved: false })
    await publish(b, 'ready')
    expect(b.state().snapshot?.platforms.map(platform => platform.id)).toEqual(['telegram', 'slack'])
    expect(b.state().workspaceDraft).toBe('/home/reader/.dsh/im/workspace')
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('marks the card unavailable when the Host refuses the read, then recovers', async () => {
  const b = fixture({ prepare: (calls) => { calls.status.mockResolvedValueOnce(failure('carrier lost')) } })
  try {
    await publish(b, 'unavailable')
    expect(b.state()).toMatchObject({ phase: 'unavailable', error: 'carrier lost' })
    expect(b.state().snapshot).toBeUndefined()
    await b.controller.inject().refresh()
    expect(b.state()).toMatchObject({ phase: 'ready' })
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('drops the stale snapshot when a later read fails', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    b.status.mockResolvedValueOnce(failure('carrier lost'))
    await b.controller.inject().refresh()
    expect(b.state()).toMatchObject({ phase: 'unavailable', error: 'carrier lost' })
    expect(b.state().snapshot).toBeUndefined()
  } finally { b.controller.dispose() }
})
it('reports a thrown read, warning the diagnostic sink and keeping an empty message empty', async () => {
  const logger = { warn: vi.fn() }
  const thrown = fixture({
    logger,
    prepare: (calls) => { calls.status.mockRejectedValueOnce(new Error('socket closed')) },
  })
  try {
    await publish(thrown, 'unavailable')
    expect(thrown.state().error).toBe('socket closed')
    expect(logger.warn).toHaveBeenCalledWith('im: status read failed: socket closed')
  } finally { thrown.controller.dispose() }

  const silent = fixture({ prepare: (calls) => { calls.status.mockRejectedValueOnce('') } })
  try {
    await publish(silent, 'unavailable')
    expect(silent.state().error).toBeUndefined()
  } finally { silent.controller.dispose() }
})

it('drops a read that settles after disposal', async () => {
  const success = Promise.withResolvers<RemoteResult<ImStatus>>()
  const settled = fixture({ prepare: (calls) => { calls.status.mockImplementationOnce(async () => success.promise) } })
  settled.controller.dispose()
  success.resolve({ ok: true, value: snapshot() })
  await Promise.resolve()
  expect(settled.state().phase).toBe('loading')
  expect(settled.state().snapshot).toBeUndefined()
  await settled.controller.inject().refresh()
  expect(settled.status).toHaveBeenCalledOnce()

  const refusal = Promise.withResolvers<RemoteResult<ImStatus>>()
  const failed = fixture({
    logger: { warn: vi.fn() },
    prepare: (calls) => { calls.status.mockImplementationOnce(async () => refusal.promise) },
  })
  failed.controller.dispose()
  refusal.reject(new Error('late'))
  await Promise.resolve()
  expect(failed.state().phase).toBe('loading')
})

it('opens, edits, refuses unavailable platforms, and closes the form', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.openForm('slack')
    expect(b.state().selected).toBeUndefined()
    face.openForm('discord')
    expect(b.state().selected).toBeUndefined()
    face.openForm('telegram')
    expect(b.state().selected).toMatchObject({ platform: 'telegram', fields: { token: '' }, saving: false })
    face.editField('token', '123:abc')
    expect(b.state().selected?.fields.token).toBe('123:abc')
    face.cancelForm()
    expect(b.state().selected).toBeUndefined()
    face.editField('token', 'ignored')
    expect(b.state().selected).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('refuses an incomplete form without calling the bridge and clears the refusal on edit', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    await face.connect()
    expect(b.connect).not.toHaveBeenCalled()
    face.openForm('telegram')
    await face.connect()
    expect(b.connect).not.toHaveBeenCalled()
    expect(b.state().selected).toMatchObject({ error: FIELD_REQUIRED, saving: false })
    face.editField('token', ' ')
    expect(b.state().selected?.error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('refuses a second connect while one is in flight', async () => {
  const pending = Promise.withResolvers<RemoteResult<ImConnectOutcome>>()
  const b = fixture()
  try {
    await publish(b, 'ready')
    b.connect.mockImplementationOnce(async () => pending.promise)
    const face = b.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    const first = face.connect()
    expect(b.state().selected?.saving).toBe(true)
    await face.connect()
    expect(b.connect).toHaveBeenCalledOnce()
    pending.resolve({ ok: true, value: { ok: true, account: 'the-account' } })
    await first
    expect(b.state().selected).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('trims the submitted fields, clears the form, and re-reads the bridge after success', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.openForm('telegram')
    face.editField('token', '  123:abc ')
    await face.connect()
    expect(b.connect).toHaveBeenCalledWith({ platform: 'telegram', fields: { token: '123:abc' } })
    expect(b.state().selected).toBeUndefined()
    expect(b.status).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('keeps the form open with the Host refusal', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    b.connect.mockResolvedValueOnce({ ok: true, value: { ok: false, message: 'The token was rejected.' } })
    await face.connect()
    expect(b.state().selected).toMatchObject({ error: 'The token was rejected.', saving: false })
    b.connect.mockResolvedValueOnce(failure('carrier lost'))
    await face.connect()
    expect(b.state().selected?.error).toBe('carrier lost')
    b.connect.mockRejectedValueOnce(new Error('refused'))
    await face.connect()
    expect(b.state().selected?.error).toBe('refused')
    b.connect.mockRejectedValueOnce('')
    await face.connect()
    expect(b.state().selected?.error).toBe('')
  } finally { b.controller.dispose() }
})

it('drops a connect refusal after the form closed or the card disposed', async () => {
  const closed = Promise.withResolvers<RemoteResult<ImConnectOutcome>>()
  const b = fixture()
  try {
    await publish(b, 'ready')
    b.connect.mockImplementationOnce(async () => closed.promise)
    const face = b.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    const running = face.connect()
    face.cancelForm()
    closed.resolve(failure('too late'))
    await running
    expect(b.state().selected).toBeUndefined()
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }

  const pending = Promise.withResolvers<RemoteResult<ImConnectOutcome>>()
  const disposed = fixture()
  try {
    await publish(disposed, 'ready')
    disposed.connect.mockImplementationOnce(async () => pending.promise)
    const face = disposed.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    const running = face.connect()
    disposed.controller.dispose()
    pending.resolve(failure('late'))
    await running
    expect(disposed.state().selected?.error).toBeUndefined()
  } finally { disposed.controller.dispose() }

  const thrown = Promise.withResolvers<RemoteResult<ImConnectOutcome>>()
  const rejected = fixture()
  try {
    await publish(rejected, 'ready')
    rejected.connect.mockImplementationOnce(async () => thrown.promise)
    const face = rejected.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    const running = face.connect()
    rejected.controller.dispose()
    thrown.reject(new Error('late'))
    await running
    expect(rejected.state().selected?.error).toBeUndefined()
  } finally { rejected.controller.dispose() }
})

it('ignores actions after disposal', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    b.controller.dispose()
    face.cancelForm()
    face.editWorkspace('/srv/im')
    expect(b.state().selected).toBeUndefined()
    expect(b.state().workspaceDraft).toBe('/home/reader/.dsh/im/workspace')
  } finally { b.controller.dispose() }
})

it('disconnects a connection and re-reads the bridge', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    await b.controller.inject().disconnect('telegram')
    expect(b.disconnect).toHaveBeenCalledWith('telegram')
    expect(b.status).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('reports a refused, thrown, and late disconnect', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    b.disconnect.mockResolvedValueOnce(failure('not connected'))
    await face.disconnect('telegram')
    expect(b.state().error).toBe('not connected')
    b.disconnect.mockRejectedValueOnce(new Error('boom'))
    await face.disconnect('telegram')
    expect(b.state().error).toBe('boom')
  } finally { b.controller.dispose() }

  const pending = Promise.withResolvers<RemoteResult<void>>()
  const disposed = fixture()
  disposed.disconnect.mockImplementationOnce(async () => pending.promise)
  await publish(disposed, 'ready')
  const running = disposed.controller.inject().disconnect('telegram')
  disposed.controller.dispose()
  pending.reject(new Error('late'))
  await running
  expect(disposed.state().error).toBeUndefined()

  const settled = Promise.withResolvers<RemoteResult<void>>()
  const success = fixture()
  success.disconnect.mockImplementationOnce(async () => settled.promise)
  await publish(success, 'ready')
  const waiting = success.controller.inject().disconnect('telegram')
  success.controller.dispose()
  settled.resolve({ ok: true, value: undefined })
  await waiting
  expect(success.status).toHaveBeenCalledOnce()
})

it('decides a sender and re-reads the bridge', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    await b.controller.inject().decide('u-1', true, 'telegram')
    expect(b.decideSender).toHaveBeenCalledWith({ platform: 'telegram', senderId: 'u-1', approved: true })
    expect(b.status).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('reports a refused, thrown, and late sender decision', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    b.decideSender.mockResolvedValueOnce(failure('sender gone'))
    await face.decide('u-1', false, 'telegram')
    expect(b.state().error).toBe('sender gone')
    b.decideSender.mockRejectedValueOnce(new Error('boom'))
    await face.decide('u-1', true, 'telegram')
    expect(b.state().error).toBe('boom')
  } finally { b.controller.dispose() }

  const pending = Promise.withResolvers<RemoteResult<void>>()
  const disposed = fixture()
  disposed.decideSender.mockImplementationOnce(async () => pending.promise)
  await publish(disposed, 'ready')
  const running = disposed.controller.inject().decide('u-1', true, 'telegram')
  disposed.controller.dispose()
  pending.resolve({ ok: true, value: undefined })
  await running
})

it('saves the trimmed workspace and reports the saved feedback', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editWorkspace(' /srv/im-workspace ')
    await face.saveWorkspace()
    expect(b.setWorkspace).toHaveBeenCalledWith({ workspaceDir: '/srv/im-workspace' })
    expect(b.state()).toMatchObject({ workspaceDraft: '/srv/im-workspace', workspaceSaved: true })
    expect(b.status).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('restores the default workspace with an empty draft', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editWorkspace('   ')
    await face.saveWorkspace()
    expect(b.setWorkspace).toHaveBeenCalledWith({ workspaceDir: '' })
    expect(b.state().workspaceSaved).toBe(true)
  } finally { b.controller.dispose() }
})

it('submits the draft the Host last reported when the reader saves without editing', async () => {
  const first = Promise.withResolvers<RemoteResult<ImStatus>>()
  const b = fixture({ prepare: (calls) => { calls.status.mockImplementationOnce(async () => first.promise) } })
  try {
    await b.controller.inject().saveWorkspace()
    expect(b.setWorkspace).toHaveBeenCalledWith({ workspaceDir: '' })
    first.resolve({ ok: true, value: snapshot() })
    await publish(b, 'ready')
    await b.controller.inject().saveWorkspace()
    expect(b.setWorkspace).toHaveBeenLastCalledWith({ workspaceDir: '/home/reader/.dsh/im/workspace' })
  } finally { b.controller.dispose() }
})

it('refuses a draft that cannot be an absolute directory without calling the bridge', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editWorkspace('relative/dir')
    await face.saveWorkspace()
    expect(b.setWorkspace).not.toHaveBeenCalled()
    expect(b.state()).toMatchObject({ error: WORKSPACE_INVALID, workspaceSaved: false })
    face.editWorkspace('/srv/im')
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('reports a refused, thrown, and late workspace save', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editWorkspace('/srv/im')
    b.setWorkspace.mockResolvedValueOnce({ ok: true, value: { ok: false, message: 'The workspace must be an absolute directory.' } })
    await face.saveWorkspace()
    expect(b.state()).toMatchObject({ error: 'The workspace must be an absolute directory.', workspaceSaved: false })
    b.setWorkspace.mockResolvedValueOnce(failure('carrier lost'))
    await face.saveWorkspace()
    expect(b.state().error).toBe('carrier lost')
    b.setWorkspace.mockRejectedValueOnce(new Error('refused'))
    await face.saveWorkspace()
    expect(b.state().error).toBe('refused')
  } finally { b.controller.dispose() }

  const pending = Promise.withResolvers<RemoteResult<ImWorkspaceOutcome>>()
  const disposed = fixture()
  disposed.setWorkspace.mockImplementationOnce(async () => pending.promise)
  await publish(disposed, 'ready')
  const running = disposed.controller.inject().saveWorkspace()
  disposed.controller.dispose()
  pending.resolve({ ok: true, value: { ok: true } })
  await running
  expect(disposed.state().workspaceSaved).toBe(false)
})

it('re-reads the bridge only while the open form platform still exists', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.openForm('telegram')
    face.editField('token', '123:abc')
    b.status.mockResolvedValueOnce({ ok: true, value: snapshot() })
    await face.refresh()
    expect(b.state().selected).toMatchObject({ platform: 'telegram' })
    b.status.mockResolvedValueOnce({ ok: true, value: snapshot([slack]) })
    await face.refresh()
    expect(b.state().selected).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('has a host half that contributes nothing', () => {
  expect(applyHost).toBeTypeOf('function')
  applyHost()
})

it('polls the bridge while a QR sign-in is pending and stops after it clears', async () => {
  vi.useFakeTimers()
  const pending: ImStatus = {
    ...snapshot(),
    connections: [{
      platform: 'weixin', state: 'connecting', pending: [], approved: [],
      qr: { image: 'aGVsbG8=', expiresAt: Date.now() + 60_000 },
    }],
  }
  const reconnecting: ImStatus = {
    ...snapshot(),
    connections: [{ platform: 'weixin', state: 'reconnecting', pending: [], approved: [] }],
  }
  const b = fixture({
    prepare: (calls) => {
      calls.status
        .mockResolvedValueOnce({ ok: true, value: pending })
        .mockResolvedValueOnce({ ok: true, value: reconnecting })
    },
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(b.state()).toMatchObject({ phase: 'ready' })
    expect(b.state().snapshot?.connections[0]?.qr).toBeDefined()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(b.status).toHaveBeenCalledTimes(2)
    expect(b.state().snapshot?.connections[0]?.state).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(b.status).toHaveBeenCalledTimes(3)
    expect(b.state().snapshot?.connections).toEqual([])
    await vi.advanceTimersByTimeAsync(4_000)
    expect(b.status).toHaveBeenCalledTimes(3)
  } finally {
    b.controller.dispose()
    vi.useRealTimers()
  }
})

it('clears the poll when the card disposes', async () => {
  vi.useFakeTimers()
  const pending: ImStatus = {
    ...snapshot(),
    connections: [{ platform: 'weixin', state: 'connecting', pending: [], approved: [] }],
  }
  const b = fixture({
    prepare: (calls) => { calls.status.mockResolvedValue({ ok: true, value: pending }) },
  })
  await vi.advanceTimersByTimeAsync(0)
  b.controller.dispose()
  const calls = b.status.mock.calls.length
  await vi.advanceTimersByTimeAsync(6_000)
  expect(b.status).toHaveBeenCalledTimes(calls)
  vi.useRealTimers()
})
