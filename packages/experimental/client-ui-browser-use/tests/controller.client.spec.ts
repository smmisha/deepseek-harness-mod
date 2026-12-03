/** Snapshot reads, form validation, and actions of the browser permissions card. */
import { expect, it, vi } from 'vitest'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  BrowserGrantOutcome, BrowserGrantRequest, BrowserGrantView,
} from '@deepseek-ai/dsh-browser-use-permissions/types'
import {
  ACTION_KINDS, ALL_KINDS, BrowserPermissionsController, KINDS_REQUIRED, SITE_REQUIRED, TERMS, termOf, untilOf,
} from '../src/client/browser-permissions-controller.ts'
import type { BrowserPermissionsRemote } from '../src/client/browser-permissions-port.ts'
import { apply as applyHost } from '../src/index.ts'

/** Fixed submission time: 2026-01-15 10:30 local. */
const NOW = new Date(2026, 0, 15, 10, 30, 0, 0).getTime()

/** One stored grant the fake Host returns. */
function grantOf(patch: Partial<BrowserGrantView> = {}): BrowserGrantView {
  return { id: 'grant-1', site: 'example.com', kinds: ['page'], createdAt: NOW, ...patch }
}

/** One gateway failure result. */
function failure<Payload>(message: string): RemoteResult<Payload> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

/** Fake Remote namespace with every call scriptable. */
function remoteOf() {
  const list = vi.fn(async (): Promise<RemoteResult<readonly BrowserGrantView[]>> => ({ ok: true, value: [grantOf()] }))
  const grant = vi.fn(async (_request: BrowserGrantRequest): Promise<RemoteResult<BrowserGrantOutcome>> => ({
    ok: true, value: { ok: true, grant: grantOf() },
  }))
  const revoke = vi.fn(async (_id: string): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const remote: BrowserPermissionsRemote = { list, grant, revoke }
  return { remote, list, grant, revoke }
}

/** Build a controller over the fake Remote and expose its published state. */
function fixture(options: {
  logger?: { warn(message: string): void }
  now?: () => number
  prepare?: (calls: ReturnType<typeof remoteOf>) => void
} = {}) {
  const calls = remoteOf()
  options.prepare?.(calls)
  const controller = new BrowserPermissionsController({
    remote: calls.remote,
    ...options.logger === undefined ? {} : { logger: options.logger },
    ...options.now === undefined ? {} : { now: options.now },
  })
  const state = () => controller.inject().hooks.browserPermissions.getSnapshot()
  return { ...calls, controller, state }
}

/** Wait for the card to publish one phase. */
async function publish(b: ReturnType<typeof fixture>, phase: 'loading' | 'ready' | 'unavailable'): Promise<void> {
  await vi.waitFor(() => { expect(b.state().phase).toBe(phase) })
}

it('starts loading and publishes the grant list', async () => {
  const b = fixture()
  try {
    expect(b.state().phase).toBe('loading')
    expect(b.state().grants).toEqual([])
    expect(b.state().draft).toEqual({ site: '', kinds: [], term: 'hour', saving: false })
    await publish(b, 'ready')
    expect(b.state().grants.map(grant => grant.id)).toEqual(['grant-1'])
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('marks the card unavailable when the Host refuses the read, then recovers', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    b.list.mockResolvedValueOnce(failure('carrier lost'))
    await b.controller.inject().refresh()
    expect(b.state()).toMatchObject({ phase: 'unavailable', error: 'carrier lost' })
    expect(b.state().grants).toEqual([])
    await b.controller.inject().refresh()
    expect(b.state()).toMatchObject({ phase: 'ready' })
    expect(b.state().error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it('reports a thrown read, warning the diagnostic sink and keeping an empty message empty', async () => {
  const logger = { warn: vi.fn() }
  const thrown = fixture({
    logger,
    prepare: (calls) => { calls.list.mockRejectedValueOnce(new Error('socket closed')) },
  })
  try {
    await publish(thrown, 'unavailable')
    expect(thrown.state().error).toBe('socket closed')
    expect(logger.warn).toHaveBeenCalledWith('browserPermissions: grant read failed: socket closed')
  } finally { thrown.controller.dispose() }

  const silent = fixture({ prepare: (calls) => { calls.list.mockRejectedValueOnce('') } })
  try {
    await publish(silent, 'unavailable')
    expect(silent.state().error).toBeUndefined()
  } finally { silent.controller.dispose() }
})

it('drops a read that settles after disposal', async () => {
  const success = Promise.withResolvers<RemoteResult<readonly BrowserGrantView[]>>()
  const settled = fixture({ prepare: (calls) => { calls.list.mockImplementationOnce(async () => success.promise) } })
  settled.controller.dispose()
  success.resolve({ ok: true, value: [grantOf()] })
  await Promise.resolve()
  expect(settled.state().phase).toBe('loading')
  expect(settled.state().grants).toEqual([])
  await settled.controller.inject().refresh()
  expect(settled.list).toHaveBeenCalledOnce()

  const refusal = Promise.withResolvers<RemoteResult<readonly BrowserGrantView[]>>()
  const failed = fixture({
    logger: { warn: vi.fn() },
    prepare: (calls) => { calls.list.mockImplementationOnce(async () => refusal.promise) },
  })
  failed.controller.dispose()
  refusal.reject(new Error('late'))
  await Promise.resolve()
  expect(failed.state().phase).toBe('loading')
})

it('edits the site, kinds, and term of the add form', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editSite('example.com')
    expect(b.state().draft.site).toBe('example.com')
    face.toggleKind('page')
    expect(b.state().draft.kinds).toEqual(['page'])
    face.toggleKind('script')
    expect(b.state().draft.kinds).toEqual(['page', 'script'])
    face.toggleKind('page')
    expect(b.state().draft.kinds).toEqual(['script'])
    face.toggleKind(ALL_KINDS)
    expect(b.state().draft.kinds).toEqual([ALL_KINDS])
    face.toggleKind('upload')
    expect(b.state().draft.kinds).toEqual(['page', 'download', 'script'])
    face.toggleKind(ALL_KINDS)
    expect(b.state().draft.kinds).toEqual([ALL_KINDS])
    face.toggleKind(ALL_KINDS)
    expect(b.state().draft.kinds).toEqual([])
    face.editTerm('week')
    expect(b.state().draft.term).toBe('week')
    face.resetForm()
    expect(b.state().draft).toEqual({ site: '', kinds: [], term: 'hour', saving: false })
  } finally { b.controller.dispose() }
})

it('refuses an add without a site and without a kind', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    await face.add()
    expect(b.grant).not.toHaveBeenCalled()
    expect(b.state().draft).toMatchObject({ error: SITE_REQUIRED, saving: false })
    face.editSite('example.com')
    expect(b.state().draft.error).toBeUndefined()
    await face.add()
    expect(b.grant).not.toHaveBeenCalled()
    expect(b.state().draft).toMatchObject({ error: KINDS_REQUIRED, saving: false })
    face.toggleKind('page')
    expect(b.state().draft.error).toBeUndefined()
  } finally { b.controller.dispose() }
})

it.each([
  ['hour', NOW + 3_600_000],
  ['today', new Date(2026, 0, 16, 0, 0, 0, 0).getTime()],
  ['week', NOW + 7 * 86_400_000],
] as const)('sends the expiry the %s term requests', async (term, until) => {
  const b = fixture({ now: () => NOW })
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editSite('example.com')
    face.toggleKind('page')
    face.editTerm(term)
    await face.add()
    expect(b.grant).toHaveBeenCalledWith({ site: 'example.com', kinds: ['page'], until })
  } finally { b.controller.dispose() }
})

it('sends no expiry for the forever term and accepts the wall clock default', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editSite(' * ')
    face.toggleKind(ALL_KINDS)
    face.editTerm('forever')
    await face.add()
    expect(b.grant).toHaveBeenCalledWith({ site: '*', kinds: ['*'] })
    expect(b.state().draft).toEqual({ site: '', kinds: [], term: 'hour', saving: false })
  } finally { b.controller.dispose() }
})

it('trims the site, stores the grant, resets the form, and re-reads the list', async () => {
  const b = fixture({ now: () => NOW })
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editSite(' example.com ')
    face.toggleKind('upload')
    face.toggleKind('download')
    await face.add()
    expect(b.grant).toHaveBeenCalledWith({ site: 'example.com', kinds: ['upload', 'download'], until: NOW + 3_600_000 })
    expect(b.state().draft).toEqual({ site: '', kinds: [], term: 'hour', saving: false })
    expect(b.list).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('refuses a second add while one is in flight', async () => {
  const pending = Promise.withResolvers<RemoteResult<BrowserGrantOutcome>>()
  const b = fixture({ now: () => NOW })
  try {
    await publish(b, 'ready')
    b.grant.mockImplementationOnce(async () => pending.promise)
    const face = b.controller.inject()
    face.editSite('example.com')
    face.toggleKind('page')
    const first = face.add()
    expect(b.state().draft.saving).toBe(true)
    await face.add()
    expect(b.grant).toHaveBeenCalledOnce()
    pending.resolve({ ok: true, value: { ok: true, grant: grantOf() } })
    await first
    expect(b.state().draft.saving).toBe(false)
  } finally { b.controller.dispose() }
})

it('keeps the form open with the Host refusal, gateway failure, and thrown failure', async () => {
  const b = fixture({ now: () => NOW })
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    face.editSite('example.com')
    face.toggleKind('page')
    b.grant.mockResolvedValueOnce({ ok: true, value: { ok: false, message: 'The site was rejected.' } })
    await face.add()
    expect(b.state().draft).toMatchObject({ error: 'The site was rejected.', saving: false })
    b.grant.mockResolvedValueOnce(failure('carrier lost'))
    await face.add()
    expect(b.state().draft?.error).toBe('carrier lost')
    b.grant.mockRejectedValueOnce(new Error('refused'))
    await face.add()
    expect(b.state().draft?.error).toBe('refused')
    b.grant.mockRejectedValueOnce('')
    await face.add()
    expect(b.state().draft?.error).toBe('')
  } finally { b.controller.dispose() }
})

it('drops an add result that settles after disposal', async () => {
  const refusal = Promise.withResolvers<RemoteResult<BrowserGrantOutcome>>()
  const failed = fixture({ now: () => NOW })
  try {
    await publish(failed, 'ready')
    failed.grant.mockImplementationOnce(async () => refusal.promise)
    const face = failed.controller.inject()
    face.editSite('example.com')
    face.toggleKind('page')
    const running = face.add()
    failed.controller.dispose()
    refusal.reject(new Error('late'))
    await running
    expect(failed.state().draft.saving).toBe(true)
    expect(failed.state().draft.error).toBeUndefined()
  } finally { failed.controller.dispose() }

  const settled = Promise.withResolvers<RemoteResult<BrowserGrantOutcome>>()
  const success = fixture({ now: () => NOW })
  try {
    await publish(success, 'ready')
    success.grant.mockImplementationOnce(async () => settled.promise)
    const face = success.controller.inject()
    face.editSite('example.com')
    face.toggleKind('page')
    const running = face.add()
    success.controller.dispose()
    settled.resolve({ ok: true, value: { ok: true, grant: grantOf() } })
    await running
    expect(success.state().draft.saving).toBe(true)
    expect(success.list).toHaveBeenCalledOnce()
  } finally { success.controller.dispose() }
})

it('revokes a grant and re-reads the list', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    await b.controller.inject().revoke('grant-1')
    expect(b.revoke).toHaveBeenCalledWith('grant-1')
    expect(b.list).toHaveBeenCalledTimes(2)
  } finally { b.controller.dispose() }
})

it('reports a refused, thrown, and late revoke', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    b.revoke.mockResolvedValueOnce(failure('not found'))
    await face.revoke('grant-1')
    expect(b.state().error).toBe('not found')
    b.revoke.mockRejectedValueOnce(new Error('boom'))
    await face.revoke('grant-1')
    expect(b.state().error).toBe('boom')
  } finally { b.controller.dispose() }

  const pending = Promise.withResolvers<RemoteResult<void>>()
  const disposed = fixture()
  disposed.revoke.mockImplementationOnce(async () => pending.promise)
  await publish(disposed, 'ready')
  const running = disposed.controller.inject().revoke('grant-1')
  disposed.controller.dispose()
  pending.reject(new Error('late'))
  await running
  expect(disposed.state().error).toBeUndefined()

  const settled = Promise.withResolvers<RemoteResult<void>>()
  const success = fixture()
  success.revoke.mockImplementationOnce(async () => settled.promise)
  await publish(success, 'ready')
  const waiting = success.controller.inject().revoke('grant-1')
  success.controller.dispose()
  settled.resolve({ ok: true, value: undefined })
  await waiting
  expect(success.list).toHaveBeenCalledOnce()
})

it('ignores edits after disposal', async () => {
  const b = fixture()
  try {
    await publish(b, 'ready')
    const face = b.controller.inject()
    const before = b.state()
    b.controller.dispose()
    face.editSite('/srv/late')
    face.toggleKind('page')
    face.editTerm('week')
    face.resetForm()
    expect(b.state()).toBe(before)
  } finally { b.controller.dispose() }
})

it('maps select values and expiry instants', () => {
  expect(termOf('hour')).toBe('hour')
  expect(termOf('today')).toBe('today')
  expect(termOf('week')).toBe('week')
  expect(termOf('forever')).toBe('forever')
  expect(termOf('unknown')).toBe('forever')
  expect(untilOf('hour', NOW)).toBe(NOW + 3_600_000)
  expect(untilOf('today', NOW)).toBe(new Date(2026, 0, 16, 0, 0, 0, 0).getTime())
  expect(untilOf('week', NOW)).toBe(NOW + 7 * 86_400_000)
  expect(untilOf('forever', NOW)).toBeUndefined()
  expect(TERMS).toEqual(['hour', 'today', 'week', 'forever'])
  expect(ACTION_KINDS).toEqual(['page', 'upload', 'download', 'script'])
  expect(ALL_KINDS).toBe('*')
})

it('has a host half that contributes nothing', () => {
  expect(applyHost).toBeTypeOf('function')
  applyHost()
})
