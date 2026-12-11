// @vitest-environment jsdom
/** The browser permissions card renders grants and forwards its actions. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { BrowserGrantView } from '@deepseek-ai/dsh-browser-use-permissions/types'
import { BrowserPermissionsCard, type BrowserPermissionsCardProps } from '../src/client/BrowserPermissionsCard.tsx'
import type {
  BrowserPermissionsCardInjected, BrowserPermissionsDraft, BrowserPermissionsState,
} from '../src/client/browser-permissions-controller.ts'
import { KINDS_REQUIRED, SITE_REQUIRED } from '../src/client/browser-permissions-controller.ts'
import { en, type BrowserPermissionsKey } from '../src/client/locales.ts'

afterEach(cleanup)

type Translate = BrowserPermissionsCardProps['t']

const t = ((key: BrowserPermissionsKey, params?: Readonly<Record<string, string | number>>) => (en[key]
  .replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? '')))) as Translate

/** The empty add form. */
const DRAFT: BrowserPermissionsDraft = { site: '', kinds: [], term: 'hour', saving: false }

/** One stored grant the card renders. */
function grantOf(patch: Partial<BrowserGrantView> = {}): BrowserGrantView {
  return { id: 'grant-1', site: 'example.com', kinds: ['page'], createdAt: 1, ...patch }
}

type CardAction = 'refresh' | 'editSite' | 'toggleKind' | 'editTerm' | 'add' | 'revoke' | 'resetForm'

/** Render the card over one snapshot and expose the action stubs. */
function view(
  state: Partial<BrowserPermissionsState> = {},
  actions: Partial<Pick<BrowserPermissionsCardInjected, CardAction>> = {},
) {
  const base: BrowserPermissionsState = { phase: 'ready', grants: [], draft: DRAFT }
  const store = createSnapshotStore<BrowserPermissionsState>({ ...base, ...state })
  const props = {
    view: 'page' as const,
    t,
    useBrowserPermissions: bindSnapshotSelector(store),
    refresh: vi.fn(async () => {}),
    editSite: vi.fn(),
    toggleKind: vi.fn(),
    editTerm: vi.fn(),
    add: vi.fn(async () => {}),
    revoke: vi.fn(async () => {}),
    resetForm: vi.fn(),
    ...actions,
  } as BrowserPermissionsCardProps
  const rendered = render(<BrowserPermissionsCard {...props} />)
  return { props, rendered }
}

describe('BrowserPermissionsCard', () => {
  it('shows its heading and hint while the grant list is being read', () => {
    view({ phase: 'loading' })
    expect(screen.getByText(en.title)).toBeDefined()
    expect(screen.getByText(en.hint)).toBeDefined()
    expect(screen.getByRole('status').textContent).toBe(en.loading)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers the unavailable notice with a retry and the read failure', () => {
    const actions = { refresh: vi.fn(async () => {}) }
    view({ phase: 'unavailable', error: 'carrier lost' }, actions)
    expect(screen.getByRole('status').textContent).toBe(en.unavailable)
    expect(screen.getByRole('alert').textContent).toBe('carrier lost')
    fireEvent.click(screen.getByRole('button', { name: en.refresh }))
    expect(actions.refresh).toHaveBeenCalledOnce()
  })

  it('falls back to the generic read failure and shows no alert without one', () => {
    view({ phase: 'unavailable', error: '' })
    expect(screen.getByRole('alert').textContent).toBe(en.requestFailed)
    cleanup()
    view({ phase: 'unavailable' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the empty state and the add form', () => {
    view()
    expect(screen.getByText(en.empty)).toBeDefined()
    expect(screen.getByText(en.emptyHint)).toBeDefined()
    expect(screen.getByLabelText(en.site)).toMatchObject({ value: '' })
    expect(screen.getByLabelText(en.term)).toMatchObject({ value: 'hour' })
    expect(screen.getByRole('button', { name: en.add })).toBeDefined()
  })

  it('lists every grant with its kinds, expiry, and revoke control', () => {
    const actions = { revoke: vi.fn(async () => {}) }
    const until = new Date(2026, 0, 16, 12, 0, 0, 0).getTime()
    view({
      grants: [
        grantOf({ id: 'grant-1', site: '*', kinds: ['*'], until }),
        grantOf({ id: 'grant-2', site: '*.example.com', kinds: ['page', 'upload', 'download', 'script'] }),
      ],
    }, actions)
    expect(screen.queryByText(en.empty)).toBeNull()
    const wildcard = document.querySelector<HTMLElement>('[data-browser-grant="grant-1"]')
    const hostname = document.querySelector<HTMLElement>('[data-browser-grant="grant-2"]')
    if (wildcard === null || hostname === null) throw new Error('the card must render both grants')
    expect(within(wildcard).getByText('*')).toBeDefined()
    expect(within(wildcard).getByText(en.kindAll)).toBeDefined()
    expect(within(hostname).getByText('*.example.com')).toBeDefined()
    expect(within(hostname).getByText(en.kindPage)).toBeDefined()
    expect(within(hostname).getByText(en.kindUpload)).toBeDefined()
    expect(within(hostname).getByText(en.kindDownload)).toBeDefined()
    expect(within(hostname).getByText(en.kindScript)).toBeDefined()
    const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(until))
    expect(within(wildcard).getByText(en.expiresAt.replace('{time}', time))).toBeDefined()
    expect(within(hostname).getByText(en.forever)).toBeDefined()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.revokeFor.replace('{site}', '*') }))
    expect(actions.revoke).toHaveBeenCalledWith('grant-1')
  })

  it('forwards site, kind, and term edits and the add action', () => {
    const actions = { editSite: vi.fn(), toggleKind: vi.fn(), editTerm: vi.fn(), add: vi.fn(async () => {}) }
    view({ draft: { site: 'example.com', kinds: ['page'], term: 'week', saving: false } }, actions)
    const site = screen.getByLabelText(en.site)
    expect(site).toMatchObject({ value: 'example.com' })
    fireEvent.change(site, { target: { value: '*.example.com' } })
    expect(actions.editSite).toHaveBeenCalledWith('*.example.com')
    fireEvent.click(screen.getByLabelText(en.kindUpload))
    expect(actions.toggleKind).toHaveBeenCalledWith('upload')
    fireEvent.click(screen.getByLabelText(en.kindAll))
    expect(actions.toggleKind).toHaveBeenCalledWith('*')
    const term = screen.getByLabelText(en.term)
    expect(term).toMatchObject({ value: 'week' })
    fireEvent.change(term, { target: { value: 'today' } })
    expect(actions.editTerm).toHaveBeenCalledWith('today')
    fireEvent.change(term, { target: { value: 'forever' } })
    expect(actions.editTerm).toHaveBeenLastCalledWith('forever')
    const form = document.querySelector('form')
    if (form === null) throw new Error('the card must render the add form')
    fireEvent.submit(form)
    expect(actions.add).toHaveBeenCalledOnce()
  })

  it('marks every kind of the all-actions selection', () => {
    view({ draft: { ...DRAFT, kinds: ['*'] } })
    expect(screen.getByLabelText(en.kindPage)).toMatchObject({ checked: true })
    expect(screen.getByLabelText(en.kindUpload)).toMatchObject({ checked: true })
    expect(screen.getByLabelText(en.kindDownload)).toMatchObject({ checked: true })
    expect(screen.getByLabelText(en.kindScript)).toMatchObject({ checked: true })
    expect(screen.getByLabelText(en.kindAll)).toMatchObject({ checked: true })
  })

  it('marks only the selected concrete kinds', () => {
    view({ draft: { ...DRAFT, kinds: ['page'] } })
    expect(screen.getByLabelText(en.kindPage)).toMatchObject({ checked: true })
    expect(screen.getByLabelText(en.kindUpload)).toMatchObject({ checked: false })
    expect(screen.getByLabelText(en.kindAll)).toMatchObject({ checked: false })
  })

  it('disables the form while an add is in flight', () => {
    view({ draft: { ...DRAFT, site: 'example.com', kinds: ['page'], saving: true } })
    expect(screen.getByLabelText(en.site)).toMatchObject({ disabled: true })
    expect(screen.getByLabelText(en.kindPage)).toMatchObject({ disabled: true })
    expect(screen.getByLabelText(en.kindAll)).toMatchObject({ disabled: true })
    expect(screen.getByLabelText(en.term)).toMatchObject({ disabled: true })
    expect(screen.getByRole('button', { name: en.adding })).toMatchObject({ disabled: true })
  })

  it('localizes add refusals and passes Host diagnostics through the alert', () => {
    view({ draft: { ...DRAFT, error: SITE_REQUIRED } })
    expect(screen.getByRole('alert').textContent).toBe(en.siteRequired)
    cleanup()
    view({ draft: { ...DRAFT, error: KINDS_REQUIRED } })
    expect(screen.getByRole('alert').textContent).toBe(en.kindsRequired)
    cleanup()
    view({ draft: { ...DRAFT, error: 'The site was rejected.' } })
    expect(screen.getByRole('alert').textContent).toBe('The site was rejected.')
    cleanup()
    view({ draft: { ...DRAFT, error: '' } })
    expect(screen.getByRole('alert').textContent).toBe(en.addFailed)
  })

  it('shows a failed revoke as the card alert', () => {
    view({ grants: [grantOf()], error: 'not found' })
    expect(screen.getByRole('alert').textContent).toBe('not found')
    cleanup()
    view({ grants: [grantOf()], error: '' })
    expect(screen.getByRole('alert').textContent).toBe(en.requestFailed)
  })
})
