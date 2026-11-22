// @vitest-environment jsdom
/** The catalog panel renders filters, grouped tiles, and the key prompt. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CatalogPanel, ConfiguredServersTitle, type CatalogActions, type CatalogPanelProps,
} from '../src/client/CatalogPanel.tsx'
import type { CatalogKeyState, CatalogTile } from '../src/client/connectors-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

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
    custom: vi.fn(),
  }
}

function renderPanel(catalog: CatalogPanelProps['catalog'], acts: CatalogActions = actions()) {
  render(<CatalogPanel t={t} catalog={catalog} actions={acts} />)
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
})
