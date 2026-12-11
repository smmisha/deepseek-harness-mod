/** The Plugins-page contribution, its dictionaries, and its state lifetime. */
import { Context, Service } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {
  BrowserGrantKind, BrowserGrantOutcome, BrowserGrantRequest, BrowserGrantView,
} from '@deepseek-ai/dsh-browser-use-permissions/types'
import { expect, it, vi } from 'vitest'
import { BUNDLE, inject, mountBrowserPermissionsCard } from '../src/client/mount.ts'
import type { BrowserGrantTerm, BrowserPermissionsState } from '../src/client/browser-permissions-controller.ts'
import type { BrowserPermissionsRemote } from '../src/client/browser-permissions-port.ts'

const contribution: TypertRemoteContribution = { package: '@deepseek-ai/dsh-browser-use-permissions', descriptors: [] }

/** One stored grant the fake Host returns. */
function grantOf(): BrowserGrantView {
  return { id: 'grant-1', site: 'example.com', kinds: ['page'], createdAt: 1 }
}

/** Face the card's slot entry injects, narrowed for the registration assertions. */
interface CardFace {
  readonly hooks: { readonly browserPermissions: { getSnapshot(): BrowserPermissionsState } }
  refresh(): Promise<void>
  editSite(value: string): void
  toggleKind(kind: BrowserGrantKind): void
  editTerm(term: BrowserGrantTerm): void
  add(): Promise<void>
  revoke(id: string): Promise<void>
  resetForm(): void
}

/**
 * Narrow one injected card face.
 * @param value - the face the slot entry produced.
 */
function cardFace(value: object): asserts value is object & CardFace {
  const face = value as Record<string, unknown>
  if (typeof face.add !== 'function' || typeof face.hooks !== 'object' || face.hooks === null) {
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
  const list = vi.fn(async (): Promise<RemoteResult<readonly BrowserGrantView[]>> => ({ ok: true, value: [grantOf()] }))
  const grant = vi.fn(async (_request: BrowserGrantRequest): Promise<RemoteResult<BrowserGrantOutcome>> => ({
    ok: true, value: { ok: true, grant: grantOf() },
  }))
  const revoke = vi.fn(async (_id: string): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const remote: BrowserPermissionsRemote = { list, grant, revoke }
  ctx.provide('remote.browserPermissions', remote as never)
  const locale = new LocaleRuntime(ctx)
  const register = vi.spyOn(locale, 'register')
  ctx.provide('locale', locale)
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { 'plugins.bundle.config': { kind: 'keyed', scope: 'root' } } } as never, () => null)
  const mount = (target: Context): Promise<() => Promise<void>> => mountBrowserPermissionsCard(target, contribution)
  return { ctx, list, grant, revoke, mountRemote, unmountRemote, register, mount }
}

it('registers its dictionaries, mounts the contribution, and hands the card a live face', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  try {
    await fiber
    expect(b.mountRemote).toHaveBeenCalledWith(contribution)
    expect(b.register).toHaveBeenCalledWith('browserPermissions', expect.any(Object))
    const dictionaries = (b.register.mock.calls[0]?.[1] ?? {}) as Record<string, Record<string, string>>
    expect(Object.keys(dictionaries).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
    expect(dictionaries['en']?.['title']).toBe('Browser permissions')
    const entry = b.ctx.slots.entries('plugins.bundle.config')[0]
    if (entry === undefined) throw new Error('the card must register its Plugins-page entry')
    expect(entry.options).toMatchObject({ key: BUNDLE })
    expect(entry.locale).toBe('browserPermissions')
    const injected = entry.inject?.()
    if (injected === undefined) throw new Error('the entry must inject the card face')
    cardFace(injected)
    const face = injected
    await vi.waitFor(() => { expect(face.hooks.browserPermissions.getSnapshot().phase).toBe('ready') })
    face.editSite('example.com')
    expect(face.hooks.browserPermissions.getSnapshot().draft.site).toBe('example.com')
    face.toggleKind('page')
    expect(face.hooks.browserPermissions.getSnapshot().draft.kinds).toEqual(['page'])
    face.editTerm('week')
    expect(face.hooks.browserPermissions.getSnapshot().draft.term).toBe('week')
    await face.add()
    const request = b.grant.mock.calls[0]?.[0]
    expect(request).toMatchObject({ site: 'example.com', kinds: ['page'] })
    expect(request?.until).toBeTypeOf('number')
    await vi.waitFor(() => { expect(face.hooks.browserPermissions.getSnapshot().draft.site).toBe('') })
    await face.revoke('grant-1')
    expect(b.revoke).toHaveBeenCalledWith('grant-1')
    await face.refresh()
    face.editSite('late.example.com')
    face.resetForm()
    expect(face.hooks.browserPermissions.getSnapshot().draft.site).toBe('')
    expect(b.list).toHaveBeenCalledTimes(4)
  } finally { await fiber.dispose() }
  expect(b.unmountRemote).toHaveBeenCalledOnce()
})

it('withdraws the contribution and the card state when the plugin disposes', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply: b.mount })
  await fiber
  const entry = b.ctx.slots.entries('plugins.bundle.config')[0]
  if (entry === undefined) throw new Error('the card must register its Plugins-page entry')
  const injected = entry.inject?.()
  if (injected === undefined) throw new Error('the entry must inject the card face')
  cardFace(injected)
  const face = injected
  await vi.waitFor(() => { expect(face.hooks.browserPermissions.getSnapshot().phase).toBe('ready') })
  const before = face.hooks.browserPermissions.getSnapshot()
  await fiber.dispose()
  expect(b.unmountRemote).toHaveBeenCalledOnce()
  expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
  face.editSite('late.example.com')
  expect(face.hooks.browserPermissions.getSnapshot()).toBe(before)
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
