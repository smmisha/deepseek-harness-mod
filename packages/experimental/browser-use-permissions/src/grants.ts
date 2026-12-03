/**
 * Grant rules shared by the browser permission store and the runtime action
 * guard: the durable record schema, card-request validation, and host matching.
 * The store owns durability and ordering; this module owns what a grant means.
 * @module @deepseek-ai/dsh-browser-use-permissions/grants
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { BROWSER_GRANT_KINDS } from './kinds.ts'
import type { BrowserActionKind, BrowserGrantKind, BrowserGrantRequest, BrowserGrantView } from './types.ts'

/** Grammar for one hostname: dot-separated DNS labels, at most 253 characters. */
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/

/** Every grant kind as a lookup set, for refusing values outside the runtime union. */
const GRANT_KIND_SET: ReadonlySet<string> = new Set(BROWSER_GRANT_KINDS)

/** Browser actions named by refusal messages, in the card's display order. */
const ACTIONS = 'page, upload, download, script, or *'

/** Largest number of active grants one store keeps. */
export const MAX_ACTIVE_GRANTS = 50

/** Refusal returned when the site is not `*`, a hostname, or `*.hostname`. */
export const SITE_REFUSAL = 'The site must be *, a hostname, or *.hostname.'

/** Refusal returned when a request allows no browser action. */
export const KINDS_REFUSAL = `Choose at least one browser action: ${ACTIONS}.`

/** Refusal returned when the expiry is not a finite instant after the request. */
export const EXPIRY_REFUSAL = 'The expiry must be a future timestamp in epoch milliseconds.'

/** Refusal returned when the store already holds {@link MAX_ACTIVE_GRANTS} active grants. */
export const LIMIT_REFUSAL = `The store already holds ${MAX_ACTIVE_GRANTS} active grants. Revoke one before adding another.`

/** One validated grant request, normalized for storage and comparison. */
export interface ValidGrant {
  /** `*`, a lowercased hostname, or a lowercased `*.hostname`. */
  readonly site: string
  /** A non-empty action list in {@link BROWSER_GRANT_KINDS} order. */
  readonly kinds: readonly BrowserGrantKind[]
  /** Expiry in epoch milliseconds; absent means the grant never expires. */
  readonly until?: number | undefined
}

/** Outcome of validating one card request. */
export type GrantValidation =
  | ({ readonly ok: true } & ValidGrant)
  | { readonly ok: false; readonly message: string }

/** Durable record of one grant: the stored form of {@link BrowserGrantView}. */
export type GrantRecord = BrowserGrantView

const grantRecordSchema = z.object({
  id: z.string(),
  site: z.string(),
  kinds: z.array(z.enum(['page', 'upload', 'download', 'script', '*'])).min(1),
  until: z.number().optional(),
  createdAt: z.number(),
})

/**
 * Storage domain owning every browser action grant.
 *
 * Storage unit names accept only `[a-z][a-z0-9_]*`, so the package name's
 * hyphens become underscores here; the package name and the Remote namespace
 * keep their hyphenated spelling.
 */
export const browserPermissionsDomain = defineDomain({
  name: 'browser_use_permissions',
  version: 1,
  tables: { grants: domainTable<string, GrantRecord>(grantRecordSchema) },
})

/**
 * Normalize a requested site or refuse it.
 * @param site - site exactly as the card submitted it.
 * @returns the trimmed, lowercased site; `undefined` when it is not `*`, a hostname, or `*.hostname`.
 */
function normalizeSite(site: string): string | undefined {
  const normalized = site.trim().toLowerCase()
  if (normalized === '*') return normalized
  const hostname = normalized.startsWith('*.') ? normalized.slice(2) : normalized
  return HOSTNAME_RE.test(hostname) ? normalized : undefined
}

/**
 * Validate one grant request against the site, action, and expiry rules.
 * @param request - card request to validate.
 * @param now - current instant in epoch milliseconds, the lower bound for a supplied expiry.
 * @returns the normalized grant, or the actionable refusal.
 */
export function validateGrantRequest(request: BrowserGrantRequest, now: number): GrantValidation {
  const site = normalizeSite(request.site)
  if (site === undefined) return { ok: false, message: SITE_REFUSAL }
  const unique = [...new Set(request.kinds)]
  const unknown = unique.find(kind => !GRANT_KIND_SET.has(kind))
  if (unknown !== undefined) return { ok: false, message: `Unknown browser action "${unknown}". Choose one of ${ACTIONS}.` }
  const kinds = BROWSER_GRANT_KINDS.filter(kind => unique.includes(kind))
  if (kinds.length === 0) return { ok: false, message: KINDS_REFUSAL }
  if (request.until !== undefined && (!Number.isFinite(request.until) || request.until <= now)) {
    return { ok: false, message: EXPIRY_REFUSAL }
  }
  return { ok: true, site, kinds, until: request.until }
}

/**
 * Whether a grant expired at one instant.
 * @param record - stored grant.
 * @param at - instant to compare the expiry against, in epoch milliseconds.
 * @returns true when the grant carries an expiry not later than `at`.
 */
export function isGrantExpired(record: GrantRecord, at: number): boolean {
  return record.until !== undefined && record.until <= at
}

/**
 * Whether one site pattern covers a host.
 *
 * `*` covers every host; `*.example.com` covers `sub.example.com` and deeper
 * names but not `example.com`; `example.com` covers exactly that host and its
 * subdomains. An empty host is covered only by `*`.
 * @param site - normalized grant site.
 * @param host - normalized host the guard is about to act on.
 * @returns whether the site pattern covers the host.
 */
export function siteMatchesHost(site: string, host: string): boolean {
  if (site === '*') return true
  if (site.startsWith('*.')) return host.endsWith(`.${site.slice(2)}`)
  return host === site || host.endsWith(`.${site}`)
}

/**
 * Whether one unexpired grant admits an action.
 * @param record - stored grant.
 * @param kind - concrete action the guard is about to perform.
 * @param at - instant to compare the expiry against, in epoch milliseconds.
 * @returns whether the grant allows the action at that instant.
 */
export function grantAllows(record: GrantRecord, kind: BrowserActionKind, at: number): boolean {
  if (isGrantExpired(record, at)) return false
  return record.kinds.includes('*') || record.kinds.includes(kind)
}

/**
 * Whether two action lists are equal in canonical order.
 * @param left - stored action list.
 * @param right - requested action list.
 * @returns whether both lists hold the same kinds in the same order.
 */
function sameKinds(left: readonly BrowserGrantKind[], right: readonly BrowserGrantKind[]): boolean {
  return left.length === right.length && left.every((kind, index) => kind === right[index])
}

/**
 * Whether a stored grant repeats one request exactly.
 * @param record - stored grant.
 * @param site - normalized requested site.
 * @param kinds - canonical requested action list.
 * @param until - requested expiry, or `undefined` when the request has none.
 * @returns whether the record holds the same site, actions, and expiry.
 */
export function sameGrant(
  record: GrantRecord,
  site: string,
  kinds: readonly BrowserGrantKind[],
  until: number | undefined,
): boolean {
  return record.site === site && record.until === until && sameKinds(record.kinds, kinds)
}

/**
 * Split stored grants into the active records and the keys to delete.
 * @param records - snapshot of stored `[key, record]` pairs.
 * @param at - instant to compare expiries against, in epoch milliseconds.
 * @returns active records in iteration order and the keys of expired records.
 */
export function partitionGrants(
  records: Iterable<readonly [string, GrantRecord]>,
  at: number,
): { readonly active: GrantRecord[]; readonly expired: string[] } {
  const active: GrantRecord[] = []
  const expired: string[] = []
  for (const [key, record] of records) {
    if (isGrantExpired(record, at)) expired.push(key)
    else active.push(record)
  }
  return { active, expired }
}

/**
 * Order two grants newest first, breaking equal creation times by ascending id.
 * @param left - first grant.
 * @param right - second grant.
 * @returns a negative number when `left` sorts before `right`, positive after, and zero for the same position.
 */
export function newestFirst(left: GrantRecord, right: GrantRecord): number {
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  return 0
}

/**
 * Project one stored grant to the client-safe view the card receives.
 * @param record - stored grant.
 * @returns a copy of the record carrying its own action list.
 */
export function grantViewOf(record: GrantRecord): BrowserGrantView {
  return {
    id: record.id,
    site: record.site,
    kinds: [...record.kinds],
    ...record.until === undefined ? {} : { until: record.until },
    createdAt: record.createdAt,
  }
}
