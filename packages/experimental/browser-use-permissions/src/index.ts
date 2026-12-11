/**
 * Browser permission store, Host half: site-scoped grants for browser actions
 * that change a page, upload or download files, or run scripts. The Plugins-page
 * card manages grants through the `browserPermissions` Remote, and the runtime
 * action guard reads decisions synchronously through
 * {@link BrowserPermissionsService.allows}.
 * @module @deepseek-ai/dsh-browser-use-permissions
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  browserPermissionsDomain, grantAllows, grantViewOf, LIMIT_REFUSAL, MAX_ACTIVE_GRANTS, newestFirst,
  partitionGrants, sameGrant, siteMatchesHost, validateGrantRequest,
} from './grants.ts'
import type { GrantRecord } from './grants.ts'
import type {
  BrowserActionKind, BrowserGrantKind, BrowserGrantOutcome, BrowserGrantRequest, BrowserGrantView,
} from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Site-scoped browser action grants for the runtime guard and the permissions card. */
    browserPermissions: BrowserPermissionsService
  }
}

/** One open store: the grants table and the domain teardown. */
interface GrantStore {
  readonly grants: KvTable<string, GrantRecord>
  readonly close: () => Promise<void>
}

/**
 * Browser permission store behind the `browserPermissions` Remote.
 *
 * The storage domain opens in the background on construction, so {@link allows}
 * answers from memory without awaiting storage; it denies every action until the
 * domain is open and after the plugin is disposed.
 */
export default class BrowserPermissionsService extends TypertRemoteService {
  static inject = ['typert', 'storageDomain']

  private readonly ready: Promise<GrantStore>
  /** Set once the domain is open, cleared before disposal closes it. */
  private opened: GrantStore | undefined
  /** Tail of grant mutations, so duplicate and cap checks observe every earlier write. */
  private mutations: Promise<unknown> = Promise.resolve()

  /**
   * @param ctx - owning Host context with the Typert registry and domain storage.
   */
  constructor(ctx: Context) {
    super(ctx, 'browserPermissions')
    this.ready = this.open(ctx)
    // Every caller observes this failure through `ready`; logging it here also
    // reports a failed open before the first call and avoids a stray unhandled rejection.
    void this.ready.catch((error: unknown) => { ctx.logger.error(error) })
    ctx.effect(() => async () => { await this.dispose() }, 'browserPermissions: storage domain')
  }

  /**
   * List active grants, deleting expired records best-effort.
   *
   * Views arrive newest first; equal creation times order by ascending grant id,
   * so the order is stable. A failed prune is logged and the active grants are
   * still returned.
   * @returns client-safe views of the unexpired grants.
   */
  @Remote
  async list(): Promise<readonly BrowserGrantView[]> {
    const store = await this.ready
    const now = Date.now()
    const { active, expired } = partitionGrants(store.grants.entries(), now)
    if (expired.length > 0) {
      try {
        await store.grants.deleteMany(expired)
      } catch (error: unknown) {
        this.ctx.logger.warn(`browserPermissions: deleting ${expired.length} expired grant(s) failed: ${String(error)}`)
      }
    }
    return active.map(grantViewOf).sort(newestFirst)
  }

  /**
   * Validate and store one grant request.
   *
   * Invalid site, action, or expiry values and a full store return an actionable
   * refusal instead of throwing. An exact repeat of a stored grant returns that
   * grant without a second write. Storage failures reject.
   * @param request - site, action kinds, and optional expiry to store.
   * @returns the stored or already-present grant view, or the refusal message.
   */
  @Remote
  async grant(request: BrowserGrantRequest): Promise<BrowserGrantOutcome> {
    const store = await this.ready
    const now = Date.now()
    const validation = validateGrantRequest(request, now)
    if (!validation.ok) return validation
    const { site, kinds, until } = validation
    return this.serialized(() => this.addGrant(store, site, kinds, until, now))
  }

  /**
   * Delete one grant by id; an unknown id is a no-op.
   * @param id - grant identity shown by the card.
   */
  @Remote
  async revoke(id: string): Promise<void> {
    const store = await this.ready
    await store.grants.delete(id)
  }

  /**
   * Whether a stored grant admits one browser action on a host.
   *
   * Reads the open store synchronously from memory, never storage, so the guard
   * gets a decision without awaiting. Before the domain is open, and after
   * disposal, every action is denied. The host is trimmed and lowercased here;
   * an empty host is admitted only by a `*` site grant.
   * @param host - target host as the guard observed it.
   * @param kind - concrete browser action the guard is about to perform.
   * @param at - instant to compare expiries against, in epoch milliseconds; defaults to now.
   * @returns whether an unexpired grant covers that site and action at that instant.
   */
  allows(host: string, kind: BrowserActionKind, at: number = Date.now()): boolean {
    const store = this.opened
    if (store === undefined) return false
    const normalized = host.trim().toLowerCase()
    for (const [, record] of store.grants.entries()) {
      if (siteMatchesHost(record.site, normalized) && grantAllows(record, kind, at)) return true
    }
    return false
  }

  /**
   * Open the grants domain and remember its table for synchronous guard reads.
   * @param ctx - context providing the storage domain facility.
   * @returns the open store, ready for reads and writes.
   */
  private async open(ctx: Context): Promise<GrantStore> {
    const domain = await ctx.storageDomain.open(browserPermissionsDomain)
    const store: GrantStore = {
      grants: domain.table('grants'),
      close: () => domain.close(),
    }
    this.opened = store
    return store
  }

  /**
   * Run one grant mutation after every earlier one settled.
   * @param operation - mutation to run against the open store.
   * @returns that mutation's result once earlier mutations settled.
   */
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation, operation)
    // The tail observes settlement only: the caller receives the rejection.
    this.mutations = result.then(() => {}, () => {})
    return result
  }

  /**
   * Prune expired grants, then store the request unless it repeats a grant or the cap is reached.
   * @param store - open store.
   * @param site - normalized requested site.
   * @param kinds - canonical requested action list.
   * @param until - requested expiry, or `undefined` when the request has none.
   * @param now - request instant in epoch milliseconds.
   * @returns the stored or already-present grant view, or the cap refusal.
   */
  private async addGrant(
    store: GrantStore,
    site: string,
    kinds: readonly BrowserGrantKind[],
    until: number | undefined,
    now: number,
  ): Promise<BrowserGrantOutcome> {
    const { active, expired } = partitionGrants(store.grants.entries(), now)
    await this.removeExpired(store, expired)
    const duplicate = active.find(record => sameGrant(record, site, kinds, until))
    if (duplicate !== undefined) return { ok: true, grant: grantViewOf(duplicate) }
    if (active.length >= MAX_ACTIVE_GRANTS) return { ok: false, message: LIMIT_REFUSAL }
    const record: GrantRecord = {
      id: randomUUID(),
      site,
      kinds,
      ...until === undefined ? {} : { until },
      createdAt: now,
    }
    await store.grants.put(record.id, record)
    return { ok: true, grant: grantViewOf(record) }
  }

  /**
   * Delete expired grants; no write happens when none expired.
   * @param store - open store.
   * @param expired - keys of the expired records.
   */
  private async removeExpired(store: GrantStore, expired: readonly string[]): Promise<void> {
    if (expired.length === 0) return
    await store.grants.deleteMany(expired)
  }

  /**
   * Stop new guard reads, wait for queued grant mutations, then close the domain.
   */
  private async dispose(): Promise<void> {
    const store = await this.ready
    this.opened = undefined
    await this.mutations
    await store.close()
  }
}
