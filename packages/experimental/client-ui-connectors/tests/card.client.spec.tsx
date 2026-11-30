// @vitest-environment jsdom
/** The connectors card renders manager state and forwards row actions. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { McpManagedServerStatus } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import { ConnectorsCard, type ConnectorsCardProps } from '../src/client/ConnectorsCard.tsx'
import type {
  CatalogState, ConnectorsAddState, ConnectorsCardInjected, ConnectorsDraft, ConnectorsRow, ConnectorsState,
} from '../src/client/connectors-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

type Translate = ConnectorsCardProps['t']

const t = ((key: keyof typeof en, params?: Readonly<Record<string, string | number>>) => (en[key]
  .replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? '')))) as Translate

const connected: McpManagedServerStatus = { state: 'connected', toolCount: 5, connectedAt: 1 }
const success: McpProbeResult = { ok: true, toolNames: ['a', 'b'], truncated: false, durationMs: 12, closeConfirmed: true }
const failedConnect: McpProbeResult = { ok: false, stage: 'connect', message: 'refused', durationMs: 3, closeConfirmed: true }
const failedList: McpProbeResult = { ok: false, stage: 'list', message: 'no tools', durationMs: 4, closeConfirmed: true }

const row = (patch: Partial<ConnectorsRow> & { name: string }): ConnectorsRow => ({
  registered: false, inherited: false, deletable: false, enabled: true, envKeys: [], headerKeys: [], ...patch,
})

const emptyDraft: ConnectorsDraft = {
  name: '', transport: 'stdio', command: '', args: '', env: '', cwd: '', url: '', headers: '',
}

const closedAdd: ConnectorsAddState = { open: false, saving: false, draft: emptyDraft }

const closedCatalog: CatalogState = { query: '', filter: 'all', recommended: [], sections: [], oauthAvailable: false }

type CardAction = 'toggle' | 'restart' | 'probe' | 'openAdd' | 'cancelAdd' | 'editDraft' | 'saveAdd' | 'remove'
  | 'setCatalogQuery' | 'setCatalogFilter' | 'expandCatalog' | 'connect' | 'requestKey'
  | 'editCatalogKey' | 'cancelCatalogKey' | 'saveCatalogKey' | 'custom'
  | 'startOAuth' | 'editOAuthClientId' | 'editOAuthClientSecret' | 'cancelOAuth' | 'disconnectOAuth'

function view(state: Partial<ConnectorsState>, actions: Partial<Pick<ConnectorsCardInjected, CardAction>> = {}) {
  const store = createSnapshotStore<ConnectorsState>({
    available: true, writable: true, streamFailed: false, rows: [], add: closedAdd, catalog: closedCatalog, ...state,
  })
  const props = {
    view: 'page' as const,
    t,
    useConnectors: bindSnapshotSelector(store),
    toggle: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    probe: vi.fn(async () => {}),
    openAdd: vi.fn(),
    cancelAdd: vi.fn(),
    editDraft: vi.fn(),
    saveAdd: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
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
    ...actions,
  } as ConnectorsCardProps
  const rendered = render(<ConnectorsCard {...props} />)
  return { view: rendered, props }
}

describe('ConnectorsCard', () => {
  it('says the manager settings are unavailable instead of rendering controls', () => {
    view({ available: false })
    expect(screen.getByRole('status').textContent).toBe(en.unavailable)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('reports a failed state stream and a read-only document', () => {
    view({ streamFailed: true, writable: false })
    expect(screen.getAllByRole('status').map(status => status.textContent)).toEqual([en.streamFailed, en.readOnly])
  })

  it('reports a refused write and action failures with and without a diagnostic', () => {
    view({ error: { kind: 'write' } })
    expect(screen.getByRole('alert').textContent).toBe(en.writeFailed)
    cleanup()
    view({ error: { kind: 'action', message: 'boom' } })
    expect(screen.getByRole('alert').textContent).toBe(en.actionFailed.replace('{message}', 'boom'))
    cleanup()
    view({ error: { kind: 'action' } })
    expect(screen.getByRole('alert').textContent).toBe(en.actionFailedUnknown)
  })

  it('offers the empty state and opens the add form from its button', () => {
    const actions = { openAdd: vi.fn() }
    view({}, actions)
    expect(screen.getByText(en.empty)).toBeDefined()
    expect(screen.getByText(en.emptyHint)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.add }))
    expect(actions.openAdd).toHaveBeenCalledOnce()
  })

  it('renders a stdio server with its command, environment names, tool count, and enabled switch', () => {
    view({
      rows: [row({
        name: 'alpha', transport: 'stdio', command: 'npx server',
        envKeys: ['TOKEN', 'API_KEY'], status: connected,
      })],
    })
    expect(screen.getByText('alpha')).toBeDefined()
    expect(screen.getByText('stdio')).toBeDefined()
    expect(screen.getByText('npx server')).toBeDefined()
    expect(screen.getByText(en.envKeys.replace('{keys}', 'TOKEN, API_KEY'))).toBeDefined()
    expect(screen.getByText(en.tools.replace('{count}', '5'))).toBeDefined()
    const toggle = screen.getByRole('checkbox', { name: en.enableFor.replace('{name}', 'alpha') }) as HTMLInputElement
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)
    expect((view({ rows: [] }).props.toggle as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('toggles and probes a streamable-http server, showing its URL, headers, and reconnect diagnostic', () => {
    const actions = { toggle: vi.fn(async () => {}), restart: vi.fn(async () => {}), probe: vi.fn(async () => {}) }
    const rendered = view({
      rows: [row({
        name: 'beta', enabled: false, transport: 'streamable-http', url: 'https://mcp.example/b',
        headerKeys: ['Authorization'], status: { state: 'reconnecting', attempt: 2, maxAttempts: 5, nextRetryAtMs: 9, lastError: 'timed out' },
      })],
    }, actions)
    expect(screen.getByText('https://mcp.example/b')).toBeDefined()
    expect(screen.getByText(en.headerKeys.replace('{keys}', 'Authorization'))).toBeDefined()
    expect(screen.getByText('timed out')).toBeDefined()
    const toggle = screen.getByRole('checkbox', { name: en.enableFor.replace('{name}', 'beta') }) as HTMLInputElement
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(actions.toggle).toHaveBeenCalledWith('beta', true)
    fireEvent.click(screen.getByRole('button', { name: en.restartFor.replace('{name}', 'beta') }))
    expect(actions.restart).toHaveBeenCalledWith('beta')
    fireEvent.click(screen.getByRole('button', { name: en.probeFor.replace('{name}', 'beta') }))
    expect(actions.probe).toHaveBeenCalledWith('beta')
    expect(rendered.props).toBeDefined()
  })

  it('labels every manager status and shows diagnostics only where the manager reports one', () => {
    view({
      rows: [
        row({ name: 'one', status: { state: 'waiting-credentials', lastError: 'missing key' } }),
        row({ name: 'two', status: { state: 'failed', reason: 'load', lastError: 'bad row' } }),
        row({ name: 'three', status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false } } }),
        row({ name: 'four', status: { state: 'closed', result: { closeConfirmed: true } } }),
        row({ name: 'five', status: { state: 'disabled' } }),
        row({ name: 'six', status: { state: 'connecting', attempt: 1 } }),
        row({ name: 'seven' }),
      ],
    })
    for (const label of [en.statusWaitingCredentials, en.statusFailed, en.statusClosed, en.statusDisabled,
      en.statusConnecting, en.statusUnknown]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0)
    }
    expect(screen.getByText('missing key')).toBeDefined()
    expect(screen.getByText('bad row')).toBeDefined()
    expect(screen.queryByText(en.statusConnected)).toBeNull()
  })

  it('keeps the controls disabled on a read-only document', () => {
    view({ writable: false, rows: [row({ name: 'alpha', transport: 'stdio', command: 'npx server' })] })
    expect(screen.getByRole('checkbox', { name: en.enableFor.replace('{name}', 'alpha') })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.restartFor.replace('{name}', 'alpha') })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.probeFor.replace('{name}', 'alpha') })).toHaveProperty('disabled', true)
  })

  it('marks a plugin-registered server and omits its switch', () => {
    view({ rows: [row({ name: 'gamma', registered: true, status: connected })] })
    expect(screen.getByText(en.registered)).toBeDefined()
    expect(screen.getByRole('checkbox', { name: en.enableFor.replace('{name}', 'gamma') })).toHaveProperty('disabled', true)
  })

  it('shows the action that is in flight and disables both row buttons', () => {
    view({
      rows: [
        row({ name: 'restarting', transport: 'stdio', command: 'npx', busy: 'restart' }),
        row({ name: 'probing', transport: 'stdio', command: 'npx', busy: 'probe' }),
      ],
    })
    expect(screen.getByRole('button', { name: en.restartFor.replace('{name}', 'restarting') }).textContent)
      .toBe(en.restarting)
    expect(screen.getByRole('button', { name: en.restartFor.replace('{name}', 'restarting') })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.probeFor.replace('{name}', 'probing') }).textContent).toBe(en.probing)
    expect(screen.getByRole('button', { name: en.probeFor.replace('{name}', 'probing') })).toHaveProperty('disabled', true)
  })

  it('renders probe outcomes for both stages', () => {
    view({
      rows: [
        row({ name: 'good', transport: 'stdio', command: 'npx', probe: success }),
        row({ name: 'connect', transport: 'stdio', command: 'npx', probe: failedConnect }),
        row({ name: 'list', transport: 'stdio', command: 'npx', probe: failedList }),
      ],
    })
    expect(screen.getByText(en.probeOk.replace('{count}', '2').replace('{ms}', '12'))).toBeDefined()
    expect(screen.getByText(en.probeFailed
      .replace('{stage}', en.stageConnect).replace('{message}', 'refused'))).toBeDefined()
    expect(screen.getByText(en.probeFailed
      .replace('{stage}', en.stageList).replace('{message}', 'no tools'))).toBeDefined()
  })

  it('opens the add form from the toolbar above a populated list and hides it while open or read-only', () => {
    const actions = { openAdd: vi.fn() }
    view({ rows: [row({ name: 'alpha', transport: 'stdio', command: 'npx' })] }, actions)
    fireEvent.click(screen.getByRole('button', { name: en.add }))
    expect(actions.openAdd).toHaveBeenCalledOnce()
    cleanup()
    view({ rows: [] })
    expect(screen.queryByText(en.empty)).not.toBeNull()
    cleanup()
    view({ writable: false, rows: [row({ name: 'alpha', transport: 'stdio', command: 'npx' })] })
    expect(screen.queryByRole('button', { name: en.add })).toBeNull()
    cleanup()
    view({ writable: false })
    expect(screen.queryByRole('button', { name: en.add })).toBeNull()
  })

  it('renders the stdio add form, forwards edits, and cancels it', () => {
    const actions = { editDraft: vi.fn(), saveAdd: vi.fn(async () => {}), cancelAdd: vi.fn() }
    view({ add: { open: true, saving: false, draft: emptyDraft } }, actions)
    expect(screen.getByText(en.addTitle)).toBeDefined()
    for (const label of [en.name, en.transportLabel, en.command, en.args, en.env, en.cwd]) {
      expect(screen.getByLabelText(label, { exact: false })).toBeDefined()
    }
    expect(screen.queryByText(en.url)).toBeNull()
    fireEvent.change(screen.getByLabelText(en.name, { exact: false }), { target: { value: 'alpha' } })
    expect(actions.editDraft).toHaveBeenCalledWith('name', 'alpha')
    fireEvent.change(screen.getByLabelText(en.command, { exact: false }), { target: { value: 'npx' } })
    expect(actions.editDraft).toHaveBeenCalledWith('command', 'npx')
    fireEvent.change(screen.getByLabelText(en.args, { exact: false }), { target: { value: '-y' } })
    expect(actions.editDraft).toHaveBeenCalledWith('args', '-y')
    fireEvent.change(screen.getByLabelText(en.env, { exact: false }), { target: { value: 'A=B' } })
    expect(actions.editDraft).toHaveBeenCalledWith('env', 'A=B')
    fireEvent.change(screen.getByLabelText(en.cwd, { exact: false }), { target: { value: '/tmp' } })
    expect(actions.editDraft).toHaveBeenCalledWith('cwd', '/tmp')
    fireEvent.change(screen.getByLabelText(en.transportLabel, { exact: false }), { target: { value: 'streamable-http' } })
    expect(actions.editDraft).toHaveBeenCalledWith('transport', 'streamable-http')
    fireEvent.click(screen.getByRole('button', { name: en.save }))
    expect(actions.saveAdd).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(actions.cancelAdd).toHaveBeenCalledOnce()
  })

  it('renders the streamable-http fields and the URL and header edits', () => {
    const actions = { editDraft: vi.fn() }
    view({
      add: { open: true, saving: false, draft: { ...emptyDraft, transport: 'streamable-http' } },
    }, actions)
    expect(screen.queryByText(en.command)).toBeNull()
    expect(screen.getByText(en.url)).toBeDefined()
    expect(screen.getByText(en.headers)).toBeDefined()
    fireEvent.change(screen.getByLabelText(en.url, { exact: false }), { target: { value: 'https://mcp.example/mcp' } })
    expect(actions.editDraft).toHaveBeenCalledWith('url', 'https://mcp.example/mcp')
    fireEvent.change(screen.getByLabelText(en.headers, { exact: false }), { target: { value: 'X-A: 1' } })
    expect(actions.editDraft).toHaveBeenCalledWith('headers', 'X-A: 1')
  })

  it('shows the saving label and disables both form buttons while a save runs', () => {
    view({ add: { open: true, saving: true, draft: emptyDraft } })
    expect(screen.getByRole('button', { name: en.saving })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.cancel })).toHaveProperty('disabled', true)
  })

  it.each([
    ['name', ['name'], 'stdio', en.nameInvalid],
    ['nameTaken', ['name'], 'stdio', en.nameTaken],
    ['command', ['command'], 'stdio', en.commandRequired],
    ['url', ['url'], 'streamable-http', en.urlRequired],
    ['urlInvalid', ['url'], 'streamable-http', en.urlInvalid],
    ['env', ['env'], 'stdio', en.invalidEnv],
    ['headers', ['headers'], 'streamable-http', en.invalidHeaders],
  ] as const)('shows the refusal %s and marks its field invalid', (invalid, fields, transport, message) => {
    view({ add: { open: true, saving: false, invalid, draft: { ...emptyDraft, transport } } })
    expect(screen.getByRole('alert').textContent).toBe(message)
    for (const field of fields) {
      const label = field === 'name' ? en.name
        : field === 'command' ? en.command
          : field === 'url' ? en.url
            : field === 'env' ? en.env
              : en.headers
      expect(screen.getByLabelText(label, { exact: false }).getAttribute('aria-invalid')).toBe('true')
    }
    cleanup()
  })

  it('offers delete only for user-layer entries and marks inherited ones', () => {
    const actions = { remove: vi.fn(async () => {}) }
    view({
      rows: [
        row({ name: 'own', transport: 'stdio', command: 'npx', deletable: true }),
        row({ name: 'base', transport: 'stdio', command: 'npx', inherited: true }),
      ],
    }, actions)
    fireEvent.click(screen.getByRole('button', { name: en.deleteFor.replace('{name}', 'own') }))
    expect(actions.remove).toHaveBeenCalledWith('own')
    expect(screen.getByText(en.inherited)).toBeDefined()
    expect(screen.queryByRole('button', { name: en.deleteFor.replace('{name}', 'base') })).toBeNull()
  })
})
