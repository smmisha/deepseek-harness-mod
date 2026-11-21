// @vitest-environment jsdom
/** Bundle configuration mirrored into Settings sections the Host names. */
import { Context } from '@deepseek-ai/cordis'
import { cleanup, render, screen } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** Slot ledger notifications are microtask-batched. */
const settle = (): Promise<void> => new Promise((resolve) => { queueMicrotask(resolve) })
import {
  BUNDLE_SECTION_ORDER, bundleSection, bundleSectionRules, mountBundleSections,
  type BundleSectionRule,
} from '../src/client/bundle-sections.tsx'

afterEach(cleanup)

function RemoteOptions(props: Record<string, unknown>) {
  return <p>{`options ${String(props.view)} ${String(props.signIn)}`}</p>
}

/** What the mocked Remote answers for the served rules. */
type SectionsReply =
  | { readonly ok: true; readonly value: readonly BundleSectionRule[] }
  | { readonly ok: false; readonly error: Error }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

async function bench(serve: () => Promise<SectionsReply> = () => Promise.resolve({ ok: true, value: [] })) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const settingsSections = vi.fn(serve)
  ctx.provide('remote', { pluginRegistryProbe: { settingsSections } } as never)
  ctx.slots.register({ name: 'root', children: {
    'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
    'settings.section': { kind: 'list', scope: 'root' },
  } } as never, () => null)
  const bundle = (key: string, extra: Record<string, unknown> = {}) => ctx.slots.register({
    name: 'plugins.bundle.config', key, locale: 'remote', inject: () => ({ signIn: 'ready' }), ...extra,
  } as never, RemoteOptions as never)
  const sections = (): readonly StoredEntry[] => ctx.slots.entries('settings.section')
  return { ctx, settingsSections, bundle, sections }
}

describe('bundleSectionRules', () => {
  it('keeps well-formed rules, the first per package', () => {
    expect(bundleSectionRules(undefined)).toEqual([])
    expect(bundleSectionRules([
      null, 'remote', { package: '', label: 'Empty' }, { package: 'a', label: '' }, { package: 'a', label: 3 },
      { package: 'remote', label: 'Remote' }, { package: 'remote', label: 'Again' },
    ])).toEqual([{ package: 'remote', label: 'Remote' }])
  })
})

describe('mountBundleSections', () => {
  it('reads the served rules once and mirrors the entries they name', async () => {
    const b = await bench(() => Promise.resolve({
      ok: true,
      value: [{ package: 'other', label: 'Other' }, { package: 'remote', label: 'Remote' }],
    }))
    const unmount = mountBundleSections(b.ctx)
    expect(b.settingsSections).toHaveBeenCalledTimes(1)
    expect(b.sections()).toEqual([])
    const offBundle = b.bundle('remote')
    await vi.waitFor(() => { expect(b.sections()).toHaveLength(1) })
    const [section] = b.sections()
    expect(section?.options).toMatchObject({ id: 'bundle:remote', label: 'Remote', order: BUNDLE_SECTION_ORDER + 1 })
    expect(section?.locale).toBe('remote')
    expect(section?.inject?.()).toEqual({ signIn: 'ready' })
    offBundle()
    await settle()
    expect(b.sections()).toEqual([])
    b.bundle('remote')
    await vi.waitFor(() => { expect(b.sections()).toHaveLength(1) })
    unmount()
    expect(b.sections()).toEqual([])
  })

  it('registers nothing when the Host serves an empty list', async () => {
    const b = await bench()
    const unmount = mountBundleSections(b.ctx)
    b.bundle('remote')
    await settle()
    expect(b.settingsSections).toHaveBeenCalledTimes(1)
    expect(b.sections()).toEqual([])
    unmount()
  })

  it('registers nothing when the Host refuses the read', async () => {
    const b = await bench(() => Promise.resolve({ ok: false, error: new Error('no rules') }))
    const unmount = mountBundleSections(b.ctx)
    b.bundle('remote')
    await settle()
    expect(b.sections()).toEqual([])
    unmount()
  })

  it('keeps the page working when the read rejects', async () => {
    const b = await bench(() => Promise.reject(new Error('offline')))
    const unmount = mountBundleSections(b.ctx)
    b.bundle('remote')
    await settle()
    expect(b.sections()).toEqual([])
    unmount()
  })

  it('registers nothing from a response that arrives after unmount', async () => {
    const reply = deferred<SectionsReply>()
    const b = await bench(() => reply.promise)
    const unmount = mountBundleSections(b.ctx)
    b.bundle('remote')
    unmount()
    reply.resolve({ ok: true, value: [{ package: 'remote', label: 'Remote' }] })
    await settle()
    expect(b.sections()).toEqual([])
  })

  it('leaves out entries it cannot mirror and passes no face when the entry injects none', async () => {
    const b = await bench(() => Promise.resolve({
      ok: true,
      value: [{ package: 'stored', label: 'Stored' }, { package: 'plain', label: 'Plain' }],
    }))
    b.bundle('stored', { store: { create: () => ({}) } })
    b.bundle('plain', { inject: undefined })
    const unmount = mountBundleSections(b.ctx)
    await vi.waitFor(() => { expect(b.sections().map(entry => entry.options.id)).toEqual(['bundle:plain']) })
    expect(b.sections()[0]?.inject?.()).toEqual({})
    unmount()
  })
})

describe('bundleSection', () => {
  it('heads the bundle body with the section title and asks for its page view', () => {
    const Section = bundleSection('Remote', 'remote', RemoteOptions)
    render(<Section signIn="ready" />)
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Remote')
    expect(screen.getByText('options page ready')).toBeDefined()
    expect(document.querySelector('[data-bundle-section="remote"]')).not.toBeNull()
  })
})
