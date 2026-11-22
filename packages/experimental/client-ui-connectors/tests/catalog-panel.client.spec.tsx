// @vitest-environment jsdom
/** The catalog panel renders filters, grouped tiles, and the key prompt. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CatalogPanel, ConfiguredServersTitle, type CatalogActions, type CatalogPanelProps,
} from '../src/client/CatalogPanel.tsx'
import type { CatalogKeyState, CatalogTile, OAuthPrompt } from '../src/client/connectors-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

type Translate = CatalogPanelProps['t']

const t = ((key: keyof typeof en, params?: Readonly<Record<string, string | number>>) => (en[key]
  .replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? '')))) as Translate

const tile = (patch: Partial<CatalogTile> & { id: string; name: string }): CatalogTile => ({
  about: `About ${patch.name}`, category: 'dev', auth: 'none', connected: false, ...patch,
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
    cancelOAuth: vi.fn(),
    disconnectOAuth: vi.fn(async () => {}),
    custom: vi.fn(),
  }
}

function renderPanel(catalog: Omit<CatalogPanelProps['catalog'], 'oauthAvailable'> & { readonly oauthAvailable?: boolean }, acts: CatalogActions = actions()) {
  render(<CatalogPanel t={t} catalog={{ oauthAvailable: false, ...catalog }} actions={acts} />)
  return acts
}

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
          id: 'exa', name: 'Exa', connected: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 },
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
    const acts: CatalogActions = { ...actions(), startOAuth: vi.fn(async () => 'https://auth.example.test/start') }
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

  it('offers disconnect for a connected OAuth entry', () => {
    const acts = renderPanel({
      query: '', filter: 'all', oauthAvailable: true, recommended: [],
      sections: [{
        category: 'dev', expanded: false, hidden: 0,
        tiles: [tile({
          id: 'github', name: 'GitHub', auth: 'oauth', connected: true,
          status: { state: 'connected', toolCount: 3, connectedAt: 1 },
        })],
      }],
    })
    fireEvent.click(screen.getByRole('button', { name: en.oauthDisconnect }))
    expect(acts.disconnectOAuth).toHaveBeenCalledWith('github')
  })

  const prompt = (patch: Partial<OAuthPrompt> & Pick<OAuthPrompt, 'phase'>): OAuthPrompt => ({
    id: 'github', name: 'GitHub', clientId: '', saving: false, ...patch,
  }) as OAuthPrompt

  it('renders the OAuth progress, device code, and client-id phases', () => {
    const acts = actions()
    renderPanel({ query: '', filter: 'all', recommended: [], sections: [], oauth: prompt({ phase: 'starting', saving: true }) }, acts)
    expect(screen.getByText(en.oauthStarting)).toBeDefined()
    expect(screen.queryByRole('button', { name: en.cancel })).toBeNull()
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'browser', url: 'https://auth.example.test/start' }),
    }, acts)
    expect(screen.getByText(en.oauthWaiting)).toBeDefined()
    expect(screen.getByRole('link', { name: en.oauthOpenPage })).toHaveProperty('href', 'https://auth.example.test/start')
    cleanup()
    renderPanel({
      query: '', filter: 'all', recommended: [], sections: [],
      oauth: prompt({ phase: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device' }),
    }, acts)
    expect(screen.getByText(en.oauthUserCode.replace('{code}', 'ABCD-1234'))).toBeDefined()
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
      oauth: prompt({ phase: 'error', error: 'The server refused the sign-in.' }),
    }, acts)
    expect(screen.getByRole('alert').textContent).toBe('The server refused the sign-in.')
  })
})
