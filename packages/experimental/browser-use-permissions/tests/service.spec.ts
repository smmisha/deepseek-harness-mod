/** Browser permission store: Remote surface, grant lifecycle, guard decisions, and disposal. */
import { Context } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import BrowserPermissionsService from '../src/index.ts'
import { MAX_ACTIVE_GRANTS } from '../src/grants.ts'
import type { GrantRecord } from '../src/grants.ts'
import type { BrowserGrantOutcome, BrowserGrantView } from '../src/types.ts'

/** In-memory grants table with individually injectable write failures. */
class FakeGrantsTable implements KvTable<string, GrantRecord> {
  readonly rows = new Map<string, GrantRecord>()
  failPut: Error | undefined
  failDelete: Error | undefined
  failDeleteMany: Error | undefined

  get(key: string): GrantRecord | undefined { return this.rows.get(key) }
  entries(): IterableIterator<[string, GrantRecord]> { return this.rows.entries() }
  keys(): IterableIterator<string> { return this.rows.keys() }
  get size(): number { return this.rows.size }
  async put(key: string, value: GrantRecord): Promise<void> {
    if (this.failPut !== undefined) throw this.failPut
    this.rows.set(key, value)
  }
  async delete(key: string): Promise<boolean> {
    if (this.failDelete !== undefined) throw this.failDelete
    return this.rows.delete(key)
  }
  async deleteMany(keys: readonly string[]): Promise<number> {
    if (this.failDeleteMany !== undefined) throw this.failDeleteMany
    let removed = 0
    for (const key of keys) if (this.rows.delete(key)) removed += 1
    return removed
  }
  async update(key: string, fn: (current: GrantRecord) => GrantRecord): Promise<GrantRecord> {
    const current = this.rows.get(key)
    if (current === undefined) throw new Error(`missing grant ${key}`)
    const next = fn(current)
    this.rows.set(key, next)
    return next
  }
}

/** One stored grant for a prepopulated table, with fields overridable per test. */
function record(overrides: Partial<GrantRecord> = {}): GrantRecord {
  return { id: 'grant-1', site: 'example.com', kinds: ['page'], createdAt: 1, ...overrides }
}

/** Read a successful grant outcome, failing the test on a refusal. */
function granted(outcome: BrowserGrantOutcome): BrowserGrantView {
  if (!outcome.ok) throw new Error(`grant refused: ${outcome.message}`)
  return outcome.grant
}

interface BootOptions {
  readonly gated?: boolean
  readonly openError?: Error
  readonly prepopulate?: (table: FakeGrantsTable) => void
  readonly observe?: (ctx: Context) => void
}

/** One instance under test plus the fake storage it opened. */
interface BootResult {
  readonly ctx: Context
  readonly service: BrowserPermissionsService
  readonly table: FakeGrantsTable
  readonly closeCount: () => number
  readonly release: () => void
  readonly fiber: { readonly dispose: () => Promise<void> }
}

interface RunningBoot {
  readonly release: () => void
  readonly fiber: BootResult['fiber']
}

const running: RunningBoot[] = []

afterEach(async () => {
  for (const boot of running.splice(0)) {
    boot.release()
    await boot.fiber.dispose()
  }
  vi.restoreAllMocks()
})

/** Boot the service over a fake storage domain, optionally gated or failing to open. */
async function boot(options: BootOptions = {}): Promise<BootResult> {
  const gate = options.gated === true ? Promise.withResolvers<undefined>() : undefined
  const table = new FakeGrantsTable()
  const state = { closes: 0 }
  const facility = {
    async open(): Promise<unknown> {
      if (gate !== undefined) await gate.promise
      if (options.openError !== undefined) throw options.openError
      return {
        table: () => table,
        async close(): Promise<void> { state.closes += 1 },
      }
    },
  }
  const ctx = new Context()
  ctx.provide('typert', { lookups: { get: () => undefined } } as never)
  ctx.provide('storageDomain', facility as never)
  options.prepopulate?.(table)
  options.observe?.(ctx)
  const fiber = ctx.plugin(BrowserPermissionsService)
  await fiber
  const release = (): void => { gate?.resolve(undefined) }
  running.push({ release, fiber })
  return { ctx, service: ctx.browserPermissions, table, closeCount: () => state.closes, release, fiber }
}

it('default-exports the service bound to the browserPermissions Remote', async () => {
  expect(BrowserPermissionsService.inject).toEqual(['typert', 'storageDomain'])
  const b = await boot()
  expect(b.service.typertRemote.serviceKey).toBe('browserPermissions')
  expect(b.service.typertRemote.namespace).toBe('browserPermissions')
  expect(remoteMethods(b.service).map(method => method.exportName ?? method.method)).toEqual(['list', 'grant', 'revoke'])
  expect(await b.service.list()).toEqual([])
  expect(b.ctx.browserPermissions.allows('example.com', 'page')).toBe(false)
})

it('denies every action until the domain opens', async () => {
  const b = await boot({ gated: true })
  expect(b.service.allows('example.com', 'page')).toBe(false)
  b.release()
  expect(await b.service.list()).toEqual([])
  await b.service.grant({ site: 'example.com', kinds: ['page'] })
  expect(b.service.allows('example.com', 'page')).toBe(true)
})

it('stores a grant and lists it as a client-safe view', async () => {
  const b = await boot()
  await b.service.list()
  const view = granted(await b.service.grant({ site: ' Example.COM ', kinds: ['script', 'page', 'page'] }))
  expect(view).toMatchObject({ site: 'example.com', kinds: ['page', 'script'] })
  expect(typeof view.id).toBe('string')
  expect(view.id.length).toBeGreaterThan(0)
  expect(view.createdAt).toBeGreaterThan(0)
  expect('until' in view).toBe(false)
  expect(b.table.size).toBe(1)
  expect(await b.service.list()).toEqual([view])
})

it('keeps a supplied expiry and stores the wildcard site', async () => {
  const b = await boot()
  await b.service.list()
  const until = Date.now() + 60_000
  const view = granted(await b.service.grant({ site: '*', kinds: ['*'], until }))
  expect(view).toMatchObject({ site: '*', kinds: ['*'], until })
  expect(b.service.allows('anything.example', 'download')).toBe(true)
  expect(b.service.allows('', 'download')).toBe(true)
})

it('refuses invalid requests without writing', async () => {
  const b = await boot()
  await b.service.list()
  expect(await b.service.grant({ site: 'https://example.com', kinds: ['page'] }))
    .toEqual({ ok: false, message: 'The site must be *, a hostname, or *.hostname.' })
  expect(await b.service.grant({ site: 'example.com', kinds: [] }))
    .toEqual({ ok: false, message: 'Choose at least one browser action: page, upload, download, script, or *.' })
  expect(await b.service.grant({ site: 'example.com', kinds: ['page'], until: Date.now() - 1 }))
    .toEqual({ ok: false, message: 'The expiry must be a future timestamp in epoch milliseconds.' })
  expect(b.table.size).toBe(0)
})

it('returns the stored grant for an exact duplicate request', async () => {
  const b = await boot()
  await b.service.list()
  const first = granted(await b.service.grant({ site: 'example.com', kinds: ['page'] }))
  const second = granted(await b.service.grant({ site: 'example.com', kinds: ['page'] }))
  expect(second).toEqual(first)
  expect(b.table.size).toBe(1)
})

it('serializes concurrent duplicate requests into one grant', async () => {
  const b = await boot()
  await b.service.list()
  const outcomes = await Promise.all([
    b.service.grant({ site: 'example.com', kinds: ['page'] }),
    b.service.grant({ site: 'example.com', kinds: ['page'] }),
  ])
  expect(outcomes.map(outcome => outcome.ok)).toEqual([true, true])
  const ids = outcomes.flatMap(outcome => outcome.ok ? [outcome.grant.id] : [])
  expect(ids).toHaveLength(2)
  expect(ids[0]).toBe(ids[1])
  expect(b.table.size).toBe(1)
})

it('refuses a new grant when the active cap is reached', async () => {
  const b = await boot({
    prepopulate: (table) => {
      for (let index = 0; index < MAX_ACTIVE_GRANTS; index += 1) {
        table.rows.set(`grant-${index}`, record({ id: `grant-${index}`, site: `site${index}.example.com`, createdAt: index }))
      }
    },
  })
  await b.service.list()
  expect(await b.service.grant({ site: 'new.example.com', kinds: ['page'] }))
    .toEqual({ ok: false, message: 'The store already holds 50 active grants. Revoke one before adding another.' })
  expect(b.table.size).toBe(MAX_ACTIVE_GRANTS)
})

it('returns an existing duplicate without exceeding the cap', async () => {
  const b = await boot({
    prepopulate: (table) => {
      for (let index = 0; index < MAX_ACTIVE_GRANTS; index += 1) {
        table.rows.set(`grant-${index}`, record({ id: `grant-${index}`, site: `site${index}.example.com`, createdAt: index }))
      }
    },
  })
  await b.service.list()
  const duplicate = granted(await b.service.grant({ site: 'site7.example.com', kinds: ['page'] }))
  expect(duplicate.id).toBe('grant-7')
  expect(b.table.size).toBe(MAX_ACTIVE_GRANTS)
})

it('prunes expired grants before checking the cap', async () => {
  const expiredAt = Date.now() - 1
  const b = await boot({
    prepopulate: (table) => {
      for (let index = 0; index < MAX_ACTIVE_GRANTS; index += 1) {
        table.rows.set(`grant-${index}`, record({
          id: `grant-${index}`,
          site: `site${index}.example.com`,
          createdAt: index,
          ...index === 0 ? { until: expiredAt } : {},
        }))
      }
    },
  })
  await b.service.list()
  expect(granted(await b.service.grant({ site: 'new.example.com', kinds: ['page'] })).site).toBe('new.example.com')
  expect(b.table.rows.has('grant-0')).toBe(false)
  expect(b.table.size).toBe(MAX_ACTIVE_GRANTS)
})

it('lists newest first, breaks ties by id, and deletes expired grants', async () => {
  const b = await boot({
    prepopulate: (table) => {
      table.rows.set('beta', record({ id: 'beta', createdAt: 5 }))
      table.rows.set('alpha', record({ id: 'alpha', createdAt: 5 }))
      table.rows.set('older', record({ id: 'older', createdAt: 1 }))
      table.rows.set('expired', record({ id: 'expired', createdAt: 9, until: Date.now() - 1 }))
    },
  })
  const views = await b.service.list()
  expect(views.map(view => view.id)).toEqual(['alpha', 'beta', 'older'])
  expect(views[0]).toEqual({ id: 'alpha', site: 'example.com', kinds: ['page'], createdAt: 5 })
  expect(b.table.rows.has('expired')).toBe(false)
  expect(b.table.size).toBe(3)
})

it('still lists active grants when pruning expired records fails', async () => {
  const b = await boot({
    prepopulate: (table) => {
      table.rows.set('active', record({ id: 'active' }))
      table.rows.set('expired', record({ id: 'expired', createdAt: 2, until: Date.now() - 1 }))
    },
  })
  b.table.failDeleteMany = new Error('delete failed')
  const warn = vi.spyOn(b.ctx.logger, 'warn').mockImplementation(() => {})
  expect((await b.service.list()).map(view => view.id)).toEqual(['active'])
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('expired grant(s) failed'))
  expect(b.table.rows.has('expired')).toBe(true)
})

it('rejects when the storage write fails, and later grants still run', async () => {
  const b = await boot()
  await b.service.list()
  b.table.failPut = new Error('disk full')
  await expect(b.service.grant({ site: 'example.com', kinds: ['page'] })).rejects.toThrow('disk full')
  expect(b.table.size).toBe(0)
  b.table.failPut = undefined
  expect(granted(await b.service.grant({ site: 'example.com', kinds: ['page'] })).site).toBe('example.com')
  expect(b.table.size).toBe(1)
})

it('rejects when pruning during a grant fails', async () => {
  const b = await boot({ prepopulate: (table) => { table.rows.set('expired', record({ until: Date.now() - 1 })) } })
  vi.spyOn(b.ctx.logger, 'warn').mockImplementation(() => {})
  b.table.failDeleteMany = new Error('delete failed')
  await b.service.list()
  await expect(b.service.grant({ site: 'example.com', kinds: ['page'] })).rejects.toThrow('delete failed')
  expect(b.table.size).toBe(1)
})

it('revokes a known grant and ignores an unknown id', async () => {
  const b = await boot()
  await b.service.list()
  const view = granted(await b.service.grant({ site: 'example.com', kinds: ['page'] }))
  await b.service.revoke(view.id)
  expect(b.table.size).toBe(0)
  await expect(b.service.revoke('missing')).resolves.toBeUndefined()
  expect(await b.service.list()).toEqual([])
})

it('rejects when the revoke storage delete fails', async () => {
  const b = await boot()
  await b.service.list()
  const view = granted(await b.service.grant({ site: 'example.com', kinds: ['page'] }))
  b.table.failDelete = new Error('delete failed')
  await expect(b.service.revoke(view.id)).rejects.toThrow('delete failed')
  expect(b.table.size).toBe(1)
})

it('answers the guard matrix for sites, actions, and expiry', async () => {
  const b = await boot()
  await b.service.list()
  await b.service.grant({ site: '*.example.com', kinds: ['page'] })
  await b.service.grant({ site: 'writer.example.org', kinds: ['upload'] })
  const until = Date.now() + 60_000
  await b.service.grant({ site: 'timed.example.net', kinds: ['page'], until })

  expect(b.service.allows('sub.example.com', 'page')).toBe(true)
  expect(b.service.allows('deep.sub.example.com', 'page')).toBe(true)
  expect(b.service.allows('example.com', 'page')).toBe(false)
  expect(b.service.allows('notexample.com', 'page')).toBe(false)
  expect(b.service.allows('writer.example.org', 'upload')).toBe(true)
  expect(b.service.allows('sub.writer.example.org', 'upload')).toBe(true)
  expect(b.service.allows('writer.example.org', 'page')).toBe(false)
  expect(b.service.allows('other.example.org', 'upload')).toBe(false)
  expect(b.service.allows('', 'page')).toBe(false)
  expect(b.service.allows(' SUB.Example.COM ', 'page')).toBe(true)
  expect(b.service.allows('timed.example.net', 'page')).toBe(true)
  expect(b.service.allows('timed.example.net', 'page', until)).toBe(false)
})

it('denies every action with no grants', async () => {
  const b = await boot()
  await b.service.list()
  expect(b.service.allows('example.com', 'page')).toBe(false)
})

it('closes the domain on disposal and denies the guard afterwards', async () => {
  const b = await boot()
  await b.service.list()
  await b.service.grant({ site: 'example.com', kinds: ['page'] })
  expect(b.closeCount()).toBe(0)
  await b.fiber.dispose()
  expect(b.closeCount()).toBe(1)
  expect(b.service.allows('example.com', 'page')).toBe(false)
})

it('rejects every call and denies the guard when the domain cannot open', async () => {
  const openError = new Error('storage unavailable')
  const reported: unknown[] = []
  const b = await boot({
    openError,
    observe: (ctx) => {
      vi.spyOn(ctx.logger, 'error').mockImplementation((value: unknown) => { reported.push(value) })
    },
  })
  await expect(b.service.list()).rejects.toThrow('storage unavailable')
  await expect(b.service.grant({ site: '*', kinds: ['page'] })).rejects.toThrow('storage unavailable')
  await expect(b.service.revoke('missing')).rejects.toThrow('storage unavailable')
  expect(b.service.allows('example.com', 'page')).toBe(false)
  expect(reported).toContain(openError)
})
