/** Grant rules: request validation, host matching, ordering, views, and the domain schema. */
import { describe, expect, it } from 'vitest'
import {
  browserPermissionsDomain, grantAllows, grantViewOf, isGrantExpired, MAX_ACTIVE_GRANTS, newestFirst,
  partitionGrants, sameGrant, siteMatchesHost, validateGrantRequest,
} from '../src/grants.ts'
import type { GrantRecord } from '../src/grants.ts'

/** One stored grant, with fields overridable per test. */
function record(overrides: Partial<GrantRecord> = {}): GrantRecord {
  return { id: 'grant-1', site: 'example.com', kinds: ['page'], createdAt: 1, ...overrides }
}

/** One instant used as "now" across the validation tests. */
const NOW = 1_700_000_000_000

describe('browser permissions domain', () => {
  it('declares the packaged grants table at version 1', () => {
    expect(browserPermissionsDomain.name).toBe('browser_use_permissions')
    expect(browserPermissionsDomain.version).toBe(1)
    expect(Object.keys(browserPermissionsDomain.tables)).toEqual(['grants'])
  })

  it('parses a stored record with and without an expiry', () => {
    const schema = browserPermissionsDomain.tables.grants.valueSchema
    expect(schema.parse({ id: 'g', site: '*.example.com', kinds: ['page', '*'], createdAt: 3 }))
      .toEqual({ id: 'g', site: '*.example.com', kinds: ['page', '*'], createdAt: 3 })
    expect(schema.parse({ id: 'g', site: '*', kinds: ['script'], until: 9, createdAt: 3 }))
      .toEqual({ id: 'g', site: '*', kinds: ['script'], until: 9, createdAt: 3 })
  })

  it('rejects records outside the stored schema', () => {
    const schema = browserPermissionsDomain.tables.grants.valueSchema
    expect(schema.safeParse({ id: 'g', site: '*', kinds: [], createdAt: 1 }).success).toBe(false)
    expect(schema.safeParse({ id: 'g', site: '*', kinds: ['delete'], createdAt: 1 }).success).toBe(false)
    expect(schema.safeParse({ id: 'g', site: '*', kinds: ['page'], until: '9', createdAt: 1 }).success).toBe(false)
    expect(schema.safeParse({ site: '*', kinds: ['page'], createdAt: 1 }).success).toBe(false)
  })
})

describe('validateGrantRequest', () => {
  it('accepts the wildcard site', () => {
    expect(validateGrantRequest({ site: '*', kinds: ['page'] }, NOW))
      .toEqual({ ok: true, site: '*', kinds: ['page'], until: undefined })
  })

  it('trims and lowercases hostname sites', () => {
    expect(validateGrantRequest({ site: ' Example.COM ', kinds: ['page'] }, NOW))
      .toEqual({ ok: true, site: 'example.com', kinds: ['page'], until: undefined })
    expect(validateGrantRequest({ site: '*.Example.com', kinds: ['page'] }, NOW))
      .toEqual({ ok: true, site: '*.example.com', kinds: ['page'], until: undefined })
  })

  it.each([
    '', 'https://example.com', 'example.com:8080', 'exa mple.com', '-bad.example.com', '.example.com', '*.', 'example..com',
  ])('refuses the site %j', (site) => {
    expect(validateGrantRequest({ site, kinds: ['page'] }, NOW))
      .toEqual({ ok: false, message: 'The site must be *, a hostname, or *.hostname.' })
  })

  it('requires at least one action', () => {
    expect(validateGrantRequest({ site: 'example.com', kinds: [] }, NOW))
      .toEqual({ ok: false, message: 'Choose at least one browser action: page, upload, download, script, or *.' })
  })

  it('dedupes and sorts actions in display order', () => {
    expect(validateGrantRequest({ site: 'example.com', kinds: ['script', 'page', 'script', '*', 'download'] }, NOW))
      .toEqual({ ok: true, site: 'example.com', kinds: ['page', 'download', 'script', '*'], until: undefined })
  })

  it('refuses an action outside the five grant kinds', () => {
    expect(validateGrantRequest({ site: 'example.com', kinds: ['delete' as never] }, NOW)).toEqual({
      ok: false,
      message: 'Unknown browser action "delete". Choose one of page, upload, download, script, or *.',
    })
  })

  it('keeps a future expiry', () => {
    expect(validateGrantRequest({ site: '*', kinds: ['*'], until: NOW + 1 }, NOW))
      .toEqual({ ok: true, site: '*', kinds: ['*'], until: NOW + 1 })
  })

  it.each([NOW, NOW - 1, Number.NaN, Number.POSITIVE_INFINITY])('refuses the expiry %s', (until) => {
    expect(validateGrantRequest({ site: '*', kinds: ['page'], until }, NOW))
      .toEqual({ ok: false, message: 'The expiry must be a future timestamp in epoch milliseconds.' })
  })
})

describe('siteMatchesHost', () => {
  it('covers every host for the wildcard site, including an empty host', () => {
    expect(siteMatchesHost('*', 'example.com')).toBe(true)
    expect(siteMatchesHost('*', '')).toBe(true)
  })

  it('covers subdomains but not the apex for a wildcard hostname', () => {
    expect(siteMatchesHost('*.example.com', 'sub.example.com')).toBe(true)
    expect(siteMatchesHost('*.example.com', 'a.b.example.com')).toBe(true)
    expect(siteMatchesHost('*.example.com', 'example.com')).toBe(false)
    expect(siteMatchesHost('*.example.com', 'notexample.com')).toBe(false)
    expect(siteMatchesHost('*.example.com', '')).toBe(false)
  })

  it('covers the exact host and its subdomains for a plain hostname', () => {
    expect(siteMatchesHost('example.com', 'example.com')).toBe(true)
    expect(siteMatchesHost('example.com', 'sub.example.com')).toBe(true)
    expect(siteMatchesHost('example.com', 'notexample.com')).toBe(false)
    expect(siteMatchesHost('example.com', '')).toBe(false)
  })
})

describe('grant decisions', () => {
  it('treats a grant as expired at its expiry instant', () => {
    expect(isGrantExpired(record(), 10)).toBe(false)
    expect(isGrantExpired(record({ until: 11 }), 10)).toBe(false)
    expect(isGrantExpired(record({ until: 10 }), 10)).toBe(true)
  })

  it('refuses every action on an expired grant', () => {
    expect(grantAllows(record({ until: 10 }), 'page', 10)).toBe(false)
  })

  it('allows a listed action and any action the wildcard lists', () => {
    expect(grantAllows(record({ kinds: ['upload'] }), 'upload', 10)).toBe(true)
    expect(grantAllows(record({ kinds: ['*'] }), 'script', 10)).toBe(true)
    expect(grantAllows(record({ until: 11, kinds: ['page'] }), 'page', 10)).toBe(true)
  })

  it('refuses an action the grant omits', () => {
    expect(grantAllows(record({ kinds: ['page'] }), 'upload', 10)).toBe(false)
  })

  it('matches an exact duplicate on site, actions, and expiry', () => {
    const stored = record({ site: 'example.com', kinds: ['page', '*'], until: 10 })
    expect(sameGrant(stored, 'example.com', ['page', '*'], 10)).toBe(true)
    expect(sameGrant(stored, 'example.org', ['page', '*'], 10)).toBe(false)
    expect(sameGrant(stored, 'example.com', ['page'], 10)).toBe(false)
    expect(sameGrant(stored, 'example.com', ['page', 'upload'], 10)).toBe(false)
    expect(sameGrant(stored, 'example.com', ['page', '*'], 11)).toBe(false)
  })
})

describe('stored grant order', () => {
  it('splits active and expired records', () => {
    const expired = record({ id: 'expired', until: 5 })
    const active = record({ id: 'active', createdAt: 2 })
    const later = record({ id: 'later', until: 50 })
    expect(partitionGrants([['expired', expired], ['active', active], ['later', later]], 10))
      .toEqual({ active: [active, later], expired: ['expired'] })
  })

  it('orders newest first and breaks ties by ascending id', () => {
    expect(newestFirst(record({ id: 'a', createdAt: 2 }), record({ id: 'b', createdAt: 1 }))).toBeLessThan(0)
    expect(newestFirst(record({ id: 'b', createdAt: 1 }), record({ id: 'a', createdAt: 2 }))).toBeGreaterThan(0)
    expect(newestFirst(record({ id: 'a', createdAt: 5 }), record({ id: 'b', createdAt: 5 }))).toBeLessThan(0)
    expect(newestFirst(record({ id: 'b', createdAt: 5 }), record({ id: 'a', createdAt: 5 }))).toBeGreaterThan(0)
    expect(newestFirst(record(), record())).toBe(0)
  })
})

describe('grantViewOf', () => {
  it('copies the record and its action list without an absent expiry', () => {
    const stored = record({ kinds: ['page', 'upload'], until: 7 })
    const view = grantViewOf(stored)
    expect(view).toEqual({ id: 'grant-1', site: 'example.com', kinds: ['page', 'upload'], until: 7, createdAt: 1 })
    expect(view.kinds).not.toBe(stored.kinds)
    expect('until' in grantViewOf(record())).toBe(false)
  })

  it('keeps the configured active-grant cap at 50', () => {
    expect(MAX_ACTIVE_GRANTS).toBe(50)
  })
})
