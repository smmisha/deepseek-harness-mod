// @vitest-environment jsdom
/** The catalog panel renders filters, grouped tiles, and the key prompt. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CatalogPanel, ConfiguredServersTitle, type CatalogActions, type CatalogPanelProps,
} from '../src/client/CatalogPanel.tsx'
import type { CatalogKeyState, CatalogTile, OAuthPrompt } from '../src/client/connectors-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('data-platform')
  document.documentElement.removeAttribute('lang')
  Reflect.deleteProperty(navigator, 'clipboard')
})

type Translate = CatalogPanelProps['t']

const t = ((key: keyof typeof en, params?: Readonly<Record<string, string | number>>) => (en[key]
  .replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? '')))) as Translate

const tile = (patch: Partial<CatalogTile> & { id: string; name: string }): CatalogTile => ({
  about: `About ${patch.name}`, category: 'dev', auth: 'none', configured: false, oauthManaged: false, connected: false, ...patch,
})

function actions(): CatalogActions {
  return {
    setCatalogQuery: vi.fn(),
    setCatalogFilter: vi.fn(),
    expandCatalog: vi.fn(),
    connect: vi.fn(async () => {}),
    requestKey: vi.fn(),
    editCatalogKey: vi.fn(),
    cancelCatalogKey: vi.fn(),
    saveCatalogKey: vi.fn(async () => {}),
    startOAuth: vi.fn(async () => undefined),
    editOAuthClientId: vi.fn(),
    editOAuthClientSecret: vi.fn(),
    cancelOAuth: vi.fn(async () => {}),
    disconnectOAuth: vi.fn(async () => {}),
    custom: vi.fn(),
  }
}

function renderPanel(catalog: Omit<CatalogPanelProps['catalog'], 'oauthAvailable'> & { readonly oauthAvailable?: boolean }, acts: CatalogActions = actions()) {
  render(<CatalogPanel t={t} catalog={{ oauthAvailable: false, ...catalog }} actions={acts} />)
  return acts
}

/** One OAuth prompt in the given phase. */
const prompt = (patch: Partial<OAuthPrompt> & Pick<OAuthPrompt, 'phase'>): OAuthPrompt => ({
  id: 'github', name: 'GitHub', clientId: '', clientSecret: '', saving: false, ...patch,
}) as OAuthPrompt

describe('CatalogPanel', () => {
  it('renders the search, category chips, recommendations, and connect actions', () => {
    const acts = renderPanel({
      query: '', filter: 'all',
      recommended: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' }), tile({ id: 'exa', name: 'Exa' })],
      sections: [{ category: 'docs', tiles: [tile({ id: 'deepwiki', name: 'DeepWiki' })], expanded: false, hidden: 0 }],
    })
    fireEvent.change(screen.getByLabelText(en.search), { target: { value: 'git' } })
    expect(acts.setCatalogQuery).toHaveBeenCalledWith('git')
    expect(screen.getByRole('button', { name: en.allCategories }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByRole('button', { pressed: false }).length).toBe(7)
    fireEvent.click(screen.getByRole('button', { name: en.categoryWork }))
    expect(acts.setCatalogFilter).toHaveBeenCalledWith('work')
    fireEvent.click(screen.getByRole('button', { name: en.allCategories }))
    expect(acts.setCatalogFilter).toHaveBeenCalledWith('all')
    fireEvent.click(screen.getByRole('button', { name: en.custom }))
    expect(acts.custom).toHaveBeenCalledOnce()
    expect(screen.getByText('G')).toBeDefined()
    expect(screen.getByText('GitHub')).toBeDefined()
    expect(screen.getByText(en.oauthSoon)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} Exa` }))
    expect(acts.connect).toHaveBeenCalledWith('exa')
    expect(screen.getByText('DeepWiki')).toBeDefined()
  })

  it('labels a connected tile with its live state and keeps it non-connectable', () => {
    renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{
        category: 'docs', expanded: false, hidden: 0,
        tiles: [tile({
          id: 'exa', name: 'Exa', configured: true, connected: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 },
        })],
      }],
    })
    expect(screen.getByText(en.connectedLabel)).toBeDefined()
    expect(screen.getByText(en.statusConnected)).toBeDefined()
    expect(screen.queryByRole('button', { name: `${en.connect} Exa` })).toBeNull()
  })

  it('asks for a key before a key-authenticated connector is connected', () => {
    const acts = renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{ category: 'search', expanded: false, hidden: 0, tiles: [tile({ id: 'amap', name: 'Amap', category: 'search', auth: 'key' })] }],
    })
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} Amap` }))
    expect(acts.requestKey).toHaveBeenCalledWith('amap')
  })

  it('renders the key prompt, forwards the draft, and saves or cancels it', () => {
    const prompt: CatalogKeyState = {
      id: 'amap', name: 'Amap', value: 'secret', saving: false, invalid: false, failed: false,
      helpUrl: 'https://example.test/keys',
    }
    const acts = renderPanel({ query: '', filter: 'all', recommended: [], sections: [], key: prompt })
    expect(screen.getByText(en.keyTitle.replace('{name}', 'Amap'))).toBeDefined()
    expect(screen.getByText(en.keyHint)).toBeDefined()
    expect(screen.getByRole('link', { name: en.keyHelp })).toHaveProperty('href', 'https://example.test/keys')
    fireEvent.change(screen.getByLabelText(en.keyLabel), { target: { value: 'next' } })
    expect(acts.editCatalogKey).toHaveBeenCalledWith('next')
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(acts.saveCatalogKey).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(acts.cancelCatalogKey).toHaveBeenCalledOnce()
  })

  it('shows the key refusal messages and the saving state', () => {
    const prompt: CatalogKeyState = {
      id: 'amap', name: 'Amap', value: '', saving: true, invalid: true, failed: true,
    }
    renderPanel({ query: '', filter: 'all', recommended: [], sections: [], key: prompt })
    expect(screen.getByText(en.keyInvalid)).toBeDefined()
    expect(screen.getByText(en.keyFailed)).toBeDefined()
    expect(screen.getByRole('button', { name: en.saving })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.cancel })).toHaveProperty('disabled', true)
  })

  it('expands and collapses a category section', () => {
    const acts = renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 2, tiles: [tile({ id: 'a', name: 'A' })] }],
    })
    fireEvent.click(screen.getByRole('button', { name: en.showAll }))
    expect(acts.expandCatalog).toHaveBeenCalledWith('dev')
    cleanup()
    const expanded = actions()
    renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{ category: 'dev', expanded: true, hidden: 0, tiles: [tile({ id: 'a', name: 'A' })] }],
    }, expanded)
    fireEvent.click(screen.getByRole('button', { name: en.collapse }))
    expect(expanded.expandCatalog).toHaveBeenCalledWith('dev')
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'a', name: 'A' })] }],
    })
    expect(screen.queryByRole('button', { name: en.showAll })).toBeNull()
    expect(screen.queryByRole('button', { name: en.collapse })).toBeNull()
  })

  it('says nothing matched when the query hides every entry', () => {
    renderPanel({ query: 'zzz', filter: 'all', recommended: [], sections: [] })
    expect(screen.getByText(en.noMatches)).toBeDefined()
  })

  it('renders the configured-servers heading beside the catalog', () => {
    render(<ConfiguredServersTitle t={t} />)
    expect(screen.getByText(en.serversTitle)).toBeDefined()
  })

  it('connects an OAuth entry by opening the authorization page it receives', async () => {
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => opened as never)
    const acts: CatalogActions = { ...actions(), startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'https://auth.example.test/start' })) }
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(acts.startOAuth).toHaveBeenCalledWith('github') })
    await vi.waitFor(() => { expect(opened.location.href).toBe('https://auth.example.test/start') })
    expect(opened.close).not.toHaveBeenCalled()
  })

  it('closes the placeholder tab when no authorization page arrives', async () => {
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => opened as never)
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    })
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(opened.close).toHaveBeenCalledOnce() })
  })

  it('offers disconnect only for an OAuth-managed runtime entry', () => {
    const acts = renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{
        category: 'dev', expanded: false, hidden: 0,
        tiles: [tile({
          id: 'github', name: 'GitHub', auth: 'oauth', configured: true, oauthManaged: true, connected: true,
          status: { state: 'connected', toolCount: 3, connectedAt: 1 },
        })],
      }],
    })
    fireEvent.click(screen.getByRole('button', { name: en.oauthDisconnect }))
    expect(acts.disconnectOAuth).toHaveBeenCalledWith('github')
  })

  it('keeps a settings-configured OAuth entry connected without offering Disconnect', () => {
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{
        category: 'docs', expanded: false, hidden: 0,
        tiles: [tile({
          id: 'notion', name: 'Notion', category: 'docs', auth: 'oauth',
          configured: true, oauthManaged: false, connected: true,
          status: { state: 'connected', toolCount: 3, connectedAt: 1 },
        })],
      }],
    })
    expect(screen.getByText(en.connectedLabel)).toBeDefined()
    expect(screen.getByText(en.statusConnected)).toBeDefined()
    expect(screen.queryByRole('button', { name: en.oauthDisconnect })).toBeNull()
    expect(screen.queryByRole('button', { name: `${en.connect} Notion` })).toBeNull()
  })


  it('renders the OAuth progress, device code, and client-id phases', () => {
    const acts = actions()
    renderPanel({ query: '', filter: 'all', recommended: [], sections: [], oauth: prompt({ phase: 'starting', saving: true }) }, acts)
    expect(screen.getByText(en.oauthStarting)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(acts.cancelOAuth).toHaveBeenCalledOnce()
    vi.mocked(acts.cancelOAuth).mockClear()
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'cancelling' }),
    }, acts)
    expect(screen.getByText(en.oauthCancelling)).toBeDefined()
    expect(screen.getByRole('button', { name: en.cancel })).toHaveProperty('disabled', true)
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'browser', url: 'https://auth.example.test/start' }),
    }, acts)
    expect(screen.getByText(en.oauthWaiting)).toBeDefined()
    expect(screen.getByRole('link', { name: en.oauthOpenPage })).toHaveProperty('href', 'https://auth.example.test/start')
    cleanup()
    const expiresAt = new Date('2026-11-25T12:30:00Z').getTime()
    document.documentElement.lang = 'de-DE'
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({
        phase: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device',
        interval: 5, expiresAt,
      }),
    }, acts)
    expect(screen.getByText(en.oauthUserCode.replace('{code}', 'ABCD-1234'))).toBeDefined()
    expect(screen.getByText(en.oauthDeviceExpires.replace('{time}', new Date(expiresAt).toLocaleString('de-DE')))).toBeDefined()
    expect(screen.getByRole('link', { name: en.oauthOpenPage })).toHaveProperty('href', 'https://example.test/device')
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(acts.cancelOAuth).toHaveBeenCalledOnce()
  })

  it('asks for and submits a client id, and reports an OAuth failure', () => {
    const acts = actions()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'needs-client', clientId: '' }),
    }, acts)
    expect(screen.getByText(en.oauthClientHint)).toBeDefined()
    expect(screen.getByRole('button', { name: en.oauthContinue })).toHaveProperty('disabled', true)
    fireEvent.change(screen.getByLabelText(en.oauthClientLabel), { target: { value: 'client-123' } })
    expect(acts.editOAuthClientId).toHaveBeenCalledWith('client-123')
    cleanup()
    const filled = actions()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'needs-client', clientId: 'client-123' }),
    }, filled)
    fireEvent.click(screen.getByRole('button', { name: en.oauthContinue }))
    expect(filled.startOAuth).toHaveBeenCalledWith('github', 'client-123')
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'error', error: { kind: 'rejected', message: 'The server refused the sign-in.' } }),
    }, acts)
    expect(screen.getByRole('alert').textContent).toBe(en.oauthRejected)
    expect(screen.getByText('The server refused the sign-in.')).toBeDefined()
  })

  it('labels configured but unhealthy tiles truthfully and retains their setup link', () => {
    renderPanel({
      query: '', filter: 'all', recommended: [],
      sections: [{
        category: 'dev', expanded: false, hidden: 0,
        tiles: [tile({
          id: 'github', name: 'GitHub', auth: 'oauth', configured: true, connected: false,
          setupUrl: 'https://github.com/settings/developers', status: { state: 'disabled' },
        })],
      }],
    })
    expect(screen.getByText(en.configuredLabel)).toBeDefined()
    expect(screen.getByText(en.statusDisabled)).toBeDefined()
    expect(screen.queryByText(en.connectedLabel)).toBeNull()
    expect(screen.getByRole('link', { name: en.oauthSetupRequired }))
      .toHaveProperty('href', 'https://github.com/settings/developers')
    expect(screen.queryByRole('button', { name: `${en.connect} GitHub` })).toBeNull()
    expect(screen.queryByRole('button', { name: en.oauthDisconnect })).toBeNull()
  })

  it('opens the device verification URL in the gesture-owned placeholder', async () => {
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => opened as never)
    const acts: CatalogActions = {
      ...actions(),
      startOAuth: vi.fn(async () => ({
        kind: 'device' as const, userCode: 'ABCD-1234', verificationUri: 'https://example.test/device',
        interval: 5, expiresAt: Date.now() + 60_000,
      })),
    }
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(opened.location.href).toBe('https://example.test/device') })
    expect(opened.close).not.toHaveBeenCalled()
  })

  it('uses a direct Desktop open after a blocked placeholder and keeps Web on its manual link', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const acts: CatalogActions = {
      ...actions(), startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'https://auth.example.test/start' })),
    }
    document.documentElement.dataset.platform = 'win32'
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(open).toHaveBeenCalledWith('https://auth.example.test/start', '_blank') })
    expect(open.mock.calls.map(call => call[0])).toEqual(['about:blank', 'https://auth.example.test/start'])
    cleanup()
    open.mockClear()
    document.documentElement.removeAttribute('data-platform')
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(acts.startOAuth).toHaveBeenCalledTimes(2) })
    expect(open.mock.calls.map(call => call[0])).toEqual(['about:blank'])
  })

  it('resumes a confidential client flow through the same opener', async () => {
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => opened as never)
    const acts: CatalogActions = {
      ...actions(),
      startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'https://auth.example.test/resumed' })),
    }
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({
        phase: 'needs-client', clientId: 'client-123', clientSecret: 'secret-456',
        setupUrl: 'https://github.com/settings/developers',
        redirectUri: 'http://127.0.0.1:4321/callback', tokenEndpointAuthMethod: 'client_secret_basic',
      }),
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: en.oauthContinue }))
    await vi.waitFor(() => { expect(opened.location.href).toBe('https://auth.example.test/resumed') })
    expect(acts.startOAuth).toHaveBeenCalledWith('github', 'client-123', 'secret-456')
    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank')
  })

  it('shows manual setup details, copies the callback URI, and hides secrets for public clients', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const acts = actions()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({
        phase: 'needs-client', setupUrl: 'https://github.com/settings/developers',
        redirectUri: 'http://127.0.0.1:4321/callback', tokenEndpointAuthMethod: 'none',
      }),
    }, acts)
    expect(screen.getByRole('link', { name: en.oauthSetupLink }))
      .toHaveProperty('href', 'https://github.com/settings/developers')
    expect(screen.getByLabelText(en.oauthCallbackLabel)).toHaveProperty('value', 'http://127.0.0.1:4321/callback')
    expect(screen.queryByLabelText(en.oauthClientSecretLabel)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.oauthCopyCallback }))
    await vi.waitFor(() => { expect(screen.getByRole('status').textContent).toBe(en.oauthCallbackCopied) })
    expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:4321/callback')
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'needs-client', tokenEndpointAuthMethod: 'client_secret_post' }),
    }, acts)
    expect(screen.getByLabelText(en.oauthClientSecretLabel)).toHaveProperty('type', 'password')
    fireEvent.change(screen.getByLabelText(en.oauthClientSecretLabel), { target: { value: 'next-secret' } })
    expect(acts.editOAuthClientSecret).toHaveBeenCalledWith('next-secret')
  })

  it('shows a visible callback-copy failure and localized OAuth failure categories', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async () => { throw new Error('denied') }) },
    })
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'needs-client', redirectUri: 'http://127.0.0.1/callback' }),
    })
    fireEvent.click(screen.getByRole('button', { name: en.oauthCopyCallback }))
    await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en.oauthCopyFailed) })
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'unsupported', message: 'Missing authorization metadata.' }),
    })
    expect(screen.getByRole('alert').textContent).toBe(en.oauthUnsupported)
    expect(screen.getByText('Missing authorization metadata.')).toBeDefined()
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'error', error: { kind: 'cancel-failed', message: 'Host refused.' } }),
    })
    expect(screen.getByRole('alert').textContent).toBe(en.oauthCancelFailed)
    expect(screen.getByText('Host refused.')).toBeDefined()
  })
  it('formats a device expiry without a document language and reports every failure category', () => {
    const expiresAt = new Date('2026-11-25T12:30:00Z').getTime()
    document.documentElement.removeAttribute('lang')
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({
        phase: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device', interval: 5, expiresAt,
      }),
    })
    expect(screen.getByText(en.oauthUserCode.replace('{code}', 'ABCD-1234'))).toBeDefined()
    expect(document.body.textContent).toContain('2026')
    cleanup()
    for (const [kind, copy] of [['temporary', en.oauthTemporaryFailed], ['expired', en.oauthExpired]] as const) {
      renderPanel({
        query: '', filter: 'all', recommended: [], sections: [],
        oauth: prompt({ phase: 'error', error: { kind, message: '' } }),
      })
      expect(screen.getByRole('alert').textContent).toBe(copy)
      cleanup()
    }
  })

  it('survives a blocked placeholder and an unusable authorization URL', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => { throw new Error('blocked') })
    document.documentElement.dataset.platform = 'win32'
    const acts: CatalogActions = {
      ...actions(), startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'not a url' })),
    }
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(acts.startOAuth).toHaveBeenCalledOnce() })
    expect(window.open).toHaveBeenCalledOnce()
    cleanup()
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.mocked(window.open).mockImplementation(() => opened as never)
    const failing: CatalogActions = {
      ...actions(), startOAuth: vi.fn(async () => { throw new Error('refused') }),
    }
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, failing)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(opened.close).toHaveBeenCalledOnce() })
  })
  it('refuses a non-HTTP authorization URL on the Desktop carrier', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    document.documentElement.dataset.platform = 'win32'
    const acts: CatalogActions = {
      ...actions(), startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'mailto:owner@example.test' })),
    }
    renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{ category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })] }],
    }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(acts.startOAuth).toHaveBeenCalledOnce() })
    expect(window.open).toHaveBeenCalledTimes(1)
  })
})

describe('CatalogPanel OAuth edges', () => {
  const oauthTile = (): CatalogPanelProps['catalog']['sections'] => [{
    category: 'dev', expanded: false, hidden: 0, tiles: [tile({ id: 'github', name: 'GitHub', auth: 'oauth' })],
  }]

  it('localizes temporary and expired OAuth failures', () => {
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'error', error: { kind: 'temporary', message: 'Try later.' } }),
    })
    expect(screen.getByRole('alert').textContent).toBe(en.oauthTemporaryFailed)
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'error', error: { kind: 'expired', message: 'Code expired.' } }),
    })
    expect(screen.getByRole('alert').textContent).toBe(en.oauthExpired)
  })

  it('formats the device-code expiry in the runtime locale when the document names none', () => {
    const expiresAt = new Date('2026-11-25T12:30:00Z').getTime()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device', interval: 5, expiresAt }),
    })
    expect(screen.getByText(en.oauthDeviceExpires.replace('{time}', new Date(expiresAt).toLocaleString()))).toBeDefined()
  })

  it('lets Desktop open a plain-http result and refuses an address that does not parse', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const startOAuth = vi.fn<CatalogActions['startOAuth']>()
      .mockResolvedValueOnce({ kind: 'browser', url: 'http://127.0.0.1:4321/start' })
      .mockResolvedValueOnce({ kind: 'browser', url: 'not a url' })
    document.documentElement.dataset.platform = 'linux'
    renderPanel({ query: '', filter: 'all', oauthAvailable: true, recommended: [], sections: oauthTile() }, { ...actions(), startOAuth })
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(open).toHaveBeenCalledWith('http://127.0.0.1:4321/start', '_blank') })
    open.mockClear()
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(startOAuth).toHaveBeenCalledTimes(2) })
    await Promise.resolve()
    expect(open.mock.calls.map(call => call[0])).toEqual(['about:blank'])
  })

  it('starts the attempt when the browser throws while opening the placeholder tab', async () => {
    vi.spyOn(window, 'open').mockImplementation(() => { throw new Error('popup blocked') })
    const acts: CatalogActions = { ...actions(), startOAuth: vi.fn(async () => ({ kind: 'browser' as const, url: 'https://auth.example.test/start' })) }
    renderPanel({ query: '', filter: 'all', oauthAvailable: true, recommended: [], sections: oauthTile() }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(acts.startOAuth).toHaveBeenCalledWith('github') })
  })

  it('closes the placeholder tab when the attempt fails to start', async () => {
    const opened = { location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockImplementation(() => opened as never)
    const acts: CatalogActions = { ...actions(), startOAuth: vi.fn(async () => { throw new Error('host offline') }) }
    renderPanel({ query: '', filter: 'all', oauthAvailable: true, recommended: [], sections: oauthTile() }, acts)
    fireEvent.click(screen.getByRole('button', { name: `${en.connect} GitHub` }))
    await vi.waitFor(() => { expect(opened.close).toHaveBeenCalledOnce() })
  })

  it('reports a copy failure when no navigator is available', async () => {
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'needs-client', redirectUri: 'http://127.0.0.1/callback' }),
    })
    vi.stubGlobal('navigator', undefined)
    try {
      fireEvent.click(screen.getByRole('button', { name: en.oauthCopyCallback }))
    } finally {
      vi.unstubAllGlobals()
    }
    await vi.waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en.oauthCopyFailed) })
  })
})
