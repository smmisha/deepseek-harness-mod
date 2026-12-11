/** The Plugins-page contribution, its dictionaries, and its state lifetime. */
import { Context, Service } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { ImConnectOutcome, ImConnectRequest, ImDecideSenderRequest, ImPlatformId, ImStatus, ImWorkspaceOutcome, ImWorkspaceRequest } from '@deepseek-ai/dsh-im/types'
import { expect, it, vi } from 'vitest'
import { BUNDLE, inject, mountImCard } from '../src/client/mount.ts'
import type { ImCardState } from '../src/client/im-card-controller.ts'
import type { ImRemote } from '../src/client/im-port.ts'

const contribution: TypertRemoteContribution = { package: '@deepseek-ai/dsh-im', descriptors: [] }

/** One bridge snapshot the fake bridge returns. */
function bridge(): ImStatus {
  return {
    platforms: [{ id: 'telegram', fields: [{ key: 'token', secret: true }], available: true }],
    connections: [],
    workspaceDir: '/home/reader/.dsh/im/workspace',
  }
}

/** Face the card's slot entry injects, narrowed for the registration assertions. */
interface CardFace {
  readonly hooks: { readonly im: { getSnapshot(): ImCardState } }
  refresh(): Promise<void>
  openForm(platform: ImPlatformId): void
  editField(key: string, value: string): void
  cancelForm(): void
  connect(): Promise<void>
  disconnect(platform: ImPlatformId): Promise<void>
  decide(senderId: string, approved: boolean, platform: ImPlatformId): Promise<void>
  editWorkspace(value: string): void
  saveWorkspace(): Promise<void>
}

/**
 * Narrow one injected card face.
 * @param value - the face the slot entry produced.
 */
function cardFace(value: object): asserts value is object & CardFace {
  const face = value as Record<string, unknown>
  if (typeof face.connect !== 'function' || typeof face.hooks !== 'object' || face.hooks === null) {
    throw new Error('the card face must expose hooks and actions')
  }
}

/** Boot a client context whose slots, locale, and Remote namespaces are scripted. */
async function fixture() {
  const ctx = new Context()
  const unmountRemote = vi.fn(async () => {})
  const mountRemote = vi.fn(async (_contribution: TypertRemoteContribution) => unmountRemote)
  // The Remote service's traceable proxy resolves `remote.<namespace>` from the dotted namespace services.
  class TestRemote extends Service {
    readonly $mount = mountRemote
    constructor() { super(ctx, 'remote') }
  }
  new TestRemote()
  const status = vi.fn(async (): Promise<RemoteResult<ImStatus>> => ({ ok: true, value: bridge() }))
  const connect = vi.fn(async (_request: ImConnectRequest): Promise<RemoteResult<ImConnectOutcome>> => ({
    ok: true, value: { ok: true, account: 'the-account' },
  }))
  const disconnect = vi.fn(async (_platform: ImPlatformId): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const decideSender = vi.fn(async (_request: ImDecideSenderRequest): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const setWorkspace = vi.fn(async (_request: ImWorkspaceRequest): Promise<RemoteResult<ImWorkspaceOutcome>> => ({
    ok: true, value: { ok: true },
  }))
  const im: ImRemote = { status, connect, disconnect, decideSender, setWorkspace }
  ctx.provide('remote.im', im as never)
  const locale = new LocaleRuntime(ctx)
  const register = vi.spyOn(locale, 'register')
  ctx.provide('locale', locale)
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { 'plugins.bundle.config': { kind: 'keyed', scope: 'root' } } } as never, () => null)
  const mount = (target: Context): Promise<() => Promise<void>> => mountImCard(target, contribution)
  return {
    ctx, status, connect, disconnect, decideSender, setWorkspace, mountRemote, unmountRemote, register, mount,
  }
}

it('registers its dictionaries, mounts the contribution, and hands the card a live face', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  try {
    await fiber
    expect(b.mountRemote).toHaveBeenCalledWith(contribution)
    expect(b.register).toHaveBeenCalledWith('im', expect.any(Object))
    const dictionaries = (b.register.mock.calls[0]?.[1] ?? {}) as Record<string, Record<string, string>>
    expect(Object.keys(dictionaries).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
    expect(dictionaries['en']?.['title']).toBe('IM')
    const entry = b.ctx.slots.entries('plugins.bundle.config')[0]!
    expect(entry.options).toMatchObject({ key: BUNDLE })
    expect(entry.locale).toBe('im')
    const injected = entry.inject!()
    cardFace(injected)
    const face = injected
    await vi.waitFor(() => { expect(face.hooks.im.getSnapshot().phase).toBe('ready') })
    face.openForm('telegram')
    expect(face.hooks.im.getSnapshot().selected).toMatchObject({ platform: 'telegram', fields: { token: '' } })
    face.editField('token', '123:abc')
    expect(face.hooks.im.getSnapshot().selected?.fields.token).toBe('123:abc')
    await face.connect()
    expect(b.connect).toHaveBeenCalledWith({ platform: 'telegram', fields: { token: '123:abc' } })
    await vi.waitFor(() => { expect(face.hooks.im.getSnapshot().selected).toBeUndefined() })
    face.openForm('telegram')
    face.cancelForm()
    expect(face.hooks.im.getSnapshot().selected).toBeUndefined()
    await face.disconnect('telegram')
    expect(b.disconnect).toHaveBeenCalledWith('telegram')
    await face.decide('u-1', true, 'telegram')
    expect(b.decideSender).toHaveBeenCalledWith({ platform: 'telegram', senderId: 'u-1', approved: true })
    face.editWorkspace('/srv/im-workspace')
    await face.saveWorkspace()
    expect(b.setWorkspace).toHaveBeenCalledWith({ workspaceDir: '/srv/im-workspace' })
    expect(face.hooks.im.getSnapshot().workspaceSaved).toBe(true)
    await face.refresh()
    expect(b.status).toHaveBeenCalledTimes(6)
  } finally { await fiber.dispose() }
  expect(b.unmountRemote).toHaveBeenCalledOnce()
})

it('withdraws the contribution and the card state when the plugin disposes', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  await fiber
  const face = b.ctx.slots.entries('plugins.bundle.config')[0]!.inject!()
  cardFace(face)
  await vi.waitFor(() => { expect(face.hooks.im.getSnapshot().phase).toBe('ready') })
  const before = face.hooks.im.getSnapshot()
  await fiber.dispose()
  expect(b.unmountRemote).toHaveBeenCalledOnce()
  expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
  face.editWorkspace('/srv/late')
  expect(face.hooks.im.getSnapshot()).toBe(before)
})

it('serves a fresh card state after the plugin remounts', async () => {
  const b = await fixture()
  const first = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  await first
  await first.dispose()
  const second = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  try {
    await second
    expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(1)
  } finally { await second.dispose() }
})

it('declares the services the card needs', () => {
  expect(inject).toEqual(['remote', 'slots', 'locale'])
})
