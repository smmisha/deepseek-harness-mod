// @vitest-environment jsdom
/** The connectors card renders manager state and forwards row actions. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { McpManagedServerStatus } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import { ConnectorsCard, type ConnectorsCardProps } from '../src/client/ConnectorsCard.tsx'
import type { ConnectorsRow, ConnectorsState } from '../src/client/connectors-card-controller.ts'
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
  registered: false, enabled: true, envKeys: [], headerKeys: [], ...patch,
})

function view(state: Partial<ConnectorsState>, actions?: Partial<Record<'toggle' | 'restart' | 'probe', unknown>>) {
  const store = createSnapshotStore<ConnectorsState>({
    available: true, writable: true, streamFailed: false, rows: [], ...state,
  })
  const props = {
    view: 'page' as const,
    t,
    useConnectors: bindSnapshotSelector(store),
    toggle: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    probe: vi.fn(async () => {}),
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

  it('offers the empty state with the pending add form', () => {
    view({})
    expect(screen.getByText(en.empty)).toBeDefined()
    expect(screen.getByText(en.emptyHint)).toBeDefined()
    expect(screen.getByText(en.addSoon)).toBeDefined()
    expect(screen.getByRole('button', { name: en.add })).toHaveProperty('disabled', true)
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
})
