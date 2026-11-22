/** The plugins-page contribution, its dictionaries, and its state lifetime. */
import { Context, Service } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import type { McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, vi } from 'vitest'
import type { ConnectorsSettings } from '../src/client/connectors-card-controller.ts'
import { inject } from '../src/client/mount.ts'
import { apply as mountApply } from '../src/client/mount.ts'
import { apply } from '../src/client/index.ts'

const connected: McpManagedServerView = {
  name: 'alpha', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 1 },
}
const probe: McpProbeResult = { ok: true, toolNames: ['a'], truncated: false, durationMs: 2, closeConfirmed: true }

/** Face the card's slot entry injects, narrowed for the registration assertions. */
interface CardFace {
  readonly hooks: { readonly connectors: { getSnapshot(): unknown } }
  toggle(name: string, enabled: boolean): Promise<void>
  restart(name: string): Promise<void>
  probe(name: string): Promise<void>
  requestKey(id: string): void
  editCatalogKey(value: string): void
  saveCatalogKey(): Promise<void>
}

/**
 * Narrow one injected card face.
 * @param value - the face the slot entry produced.
 */
function cardFace(value: Record<string, unknown>): asserts value is Record<string, unknown> & CardFace {
  if (typeof value.toggle !== 'function' || typeof value.hooks !== 'object' || value.hooks === null) {
    throw new Error('the card face must expose hooks and row actions')
  }
}

/** Boot a client context whose slots, locale, settings form, and manager Remote are scripted. */
async function fixture() {
  const ctx = new Context()
  const scope = stubConfigForm<ConnectorsSettings>()
  scope.publish({ status: 'ready', writable: true, value: { servers: { alpha: { transport: 'stdio', command: 'npx' } } }, revision: 3 })
  const frame = Promise.withResolvers<undefined>()
  let deliver: ((list: readonly McpManagedServerView[]) => void) | undefined
  const watch = vi.fn((signal: AbortSignal) => (async function* stream() {
    yield [connected]
    await frame.promise
    if (!signal.aborted) deliver?.([connected])
  })())
  const restart = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const probeCall = vi.fn(async (): Promise<RemoteResult<McpProbeResult>> => ({ ok: true, value: probe }))
  // The Remote service's traceable proxy resolves `remote.mcpManager` from the dotted namespace service.
  class TestRemote extends Service {
    constructor() { super(ctx, 'remote') }
  }
  new TestRemote()
  ctx.provide('remote.mcpManager', { watch, restart, probe: probeCall } as never)
  const setCredential = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  ctx.provide('remote.credentials', { set: setCredential } as never)
  const locale = new LocaleRuntime(ctx)
  const register = vi.spyOn(locale, 'register')
  ctx.provide('locale', locale)
  ctx.provide('configForms', { get: (name: string) => { expect(name).toBe('mcp-manager'); return scope.scope } } as never)
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { 'plugins.bundle.config': { kind: 'keyed', scope: 'root' } } } as never, () => null)
  return { ctx, scope, watch, restart, probeCall, setCredential, register, frame,
    deliver: (list: readonly McpManagedServerView[]) => { deliver = () => {}; frame.resolve(undefined); return list } }
}

it('registers its dictionaries, watches the manager, and hands the card a live face', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply })
  try {
    await fiber
    expect(b.register).toHaveBeenCalledWith('connectors', expect.any(Object))
    const entry = b.ctx.slots.entries('plugins.bundle.config')[0]!
    expect(entry.options).toMatchObject({ key: '@deepseek-ai/dsh-connectors-bundle' })
    expect(entry.locale).toBe('connectors')
    const injected = entry.inject!()
    cardFace(injected)
    const face = injected
    await vi.waitFor(() => {
      const snapshot = face.hooks.connectors.getSnapshot() as { rows: { name: string }[] }
      expect(snapshot.rows.map(row => row.name)).toEqual(['alpha'])
    })
    await face.toggle('alpha', false)
    expect(b.scope.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['servers', 'alpha', 'enabled'], value: false }], 3)
    await face.restart('alpha')
    expect(b.restart).toHaveBeenCalledWith('alpha')
    await face.probe('alpha')
    expect(b.probeCall).toHaveBeenCalledWith('alpha', expect.any(AbortSignal))
    face.requestKey('amap')
    face.editCatalogKey('stored-key')
    await face.saveCatalogKey()
    expect(b.setCredential).toHaveBeenCalledWith('CONNECTOR_AMAP_KEY', 'stored-key')
    expect(b.watch).toHaveBeenCalledOnce()
  } finally { await fiber.dispose() }
  expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
  expect(b.scope.listenerCount()).toBe(0)
})

it('withdraws the watch stream and card state when the plugin disposes', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply })
  await fiber
  const signal = b.watch.mock.calls[0]![0]
  expect(signal.aborted).toBe(false)
  b.deliver([connected])
  await fiber.dispose()
  expect(signal.aborted).toBe(true)
  expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
  expect(b.scope.listenerCount()).toBe(0)
})

it('serves a fresh card state after the plugin remounts', async () => {
  const b = await fixture()
  const first = b.ctx.plugin({ inject: [...inject], apply })
  await first
  await first.dispose()
  const second = b.ctx.plugin({ inject: [...inject], apply })
  try {
    await second
    expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(1)
  } finally { await second.dispose() }
})

it('mounts through the shared apply without the bundle entry wrapper', async () => {
  const b = await fixture()
  const fiber = b.ctx.plugin({ inject: [...inject], apply: mountApply })
  try {
    await fiber
    expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(1)
  } finally { await fiber.dispose() }
})
