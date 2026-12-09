/** Stream, row actions, and settings writes of the connectors card. */
import { describe, expect, it, vi } from 'vitest'
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus } from '@deepseek-ai/dsh-mcp-oauth/types'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import {
  ConnectorsCardController,
  type ConnectorsHost,
  type ConnectorsSettings,
} from '../src/client/connectors-card-controller.ts'
import { apply as applyHost } from '../src/index.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'connectors/restart': Record<string, never>
    'connectors/probe': Record<string, never>
  }
}

const view = (name: string, status: McpManagedServerStatus): McpManagedServerView => ({ name, configured: true, status })
const connected: McpManagedServerStatus = { state: 'connected', toolCount: 3, connectedAt: 1 }
const failure: McpProbeResult = { ok: false, stage: 'connect', message: 'refused', durationMs: 2, closeConfirmed: true }
const success: McpProbeResult = { ok: true, toolNames: ['a', 'b'], truncated: false, durationMs: 4, closeConfirmed: true }

/** Controllable watch stream: frames, failures, natural end, and abort. */
function stream() {
  const frames: (readonly McpManagedServerView[])[] = []
  const errors: unknown[] = []
  let ended = false
  const wakeups: (() => void)[] = []
  const signals: AbortSignal[] = []
  const wake = (): void => { for (const resume of wakeups.splice(0)) resume() }
  async function* watch(signal: AbortSignal): AsyncIterable<readonly McpManagedServerView[]> {
    signals.push(signal)
    while (!ended) {
      if (frames.length === 0 && errors.length === 0) await new Promise<void>((resolve) => { wakeups.push(resolve) })
      if (errors.length > 0) throw errors.shift()
      if (frames.length > 0) yield frames.shift()!
    }
  }
  return {
    watch, signals,
    push: (value: readonly McpManagedServerView[]) => { frames.push(value); wake() },
    fail: (error: unknown) => { errors.push(error); wake() },
    end: () => { ended = true; wake() },
  }
}

function fixture(
  settings: ConnectorsSettings | undefined = {},
  layers: { base?: unknown; user?: unknown } = {},
  withOAuth = true,
) {
  const form = stubConfigForm<ConnectorsSettings>()
  form.publish({ status: 'ready', writable: true, value: settings, base: layers.base, user: layers.user, revision: 4 })
  const source = stream()
  const watch = vi.fn(source.watch)
  const restart = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const probeCall = vi.fn(async (
    _name: string,
    _signal: AbortSignal,
  ): Promise<RemoteResult<McpProbeResult>> => ({ ok: true, value: success }))
  const host: ConnectorsHost = { watch, restart, probe: probeCall }
  const logger = { warn: vi.fn() }
  const setCredential = vi.fn(async (_ref: string, _value: string): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const oauthSignIn = vi.fn(async (_request: McpOAuthSignInRequest): Promise<McpOAuthStart> => ({ kind: 'browser', url: 'https://auth.example.test/start' }))
  const oauthStatus = vi.fn(async (_id: string): Promise<McpOAuthStatus> => ({ state: 'pending' }))
  const oauthCancel = vi.fn(async (_id: string): Promise<void> => {})
  const oauthSignOut = vi.fn(async (_id: string): Promise<void> => {})
  const controller = new ConnectorsCardController({
    scope: form.scope,
    host,
    credentials: { set: setCredential },
    ...withOAuth ? { oauth: { signIn: oauthSignIn, status: oauthStatus, cancel: oauthCancel, signOut: oauthSignOut } } : {},
    logger,
  })
  const snapshot = () => controller.inject().hooks.connectors.getSnapshot()
  return {
    controller, form, host, watch, restart, probeCall, setCredential, oauthSignIn, oauthStatus, oauthCancel,
    oauthSignOut, logger, source, snapshot,
  }
}

describe('ConnectorsCardController', () => {
  it('lists settings entries and stream-only servers in name order with their state', async () => {
    const b = fixture({
      servers: {
        beta: { transport: 'streamable-http', url: 'https://mcp.example/b', headers: { Authorization: 'secret-header' }, enabled: false },
        alpha: { transport: 'stdio', command: 'npx', env: { TOKEN: 'secret-value' } },
      },
    })
    try {
      b.source.push([view('beta', { state: 'disabled' }), view('gamma', { state: 'failed', reason: 'gave-up', lastError: 'boom' })])
      await vi.waitFor(() => { expect(b.snapshot().rows.map(row => row.name)).toEqual(['alpha', 'beta', 'gamma']) })
      const [alpha, beta, gamma] = b.snapshot().rows
      expect(alpha).toMatchObject({
        registered: false, enabled: true, transport: 'stdio', command: 'npx', envKeys: ['TOKEN'], headerKeys: [],
      })
      expect(beta).toMatchObject({
        enabled: false, transport: 'streamable-http', url: 'https://mcp.example/b', headerKeys: ['Authorization'],
      })
      expect(gamma).toMatchObject({ registered: true, enabled: true, envKeys: [], headerKeys: [] })
      expect(gamma?.status).toMatchObject({ state: 'failed', reason: 'gave-up' })
      expect(JSON.stringify(b.snapshot())).not.toContain('secret-value')
      expect(JSON.stringify(b.snapshot())).not.toContain('secret-header')
    } finally { await b.controller.dispose() }
  })

  it('publishes unavailability and read-only state, then marks a failed stream', async () => {
    const b = fixture()
    try {
      b.form.publish({ status: 'loading' })
      expect(b.snapshot()).toMatchObject({ available: false, writable: false })
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      expect(b.snapshot()).toMatchObject({ available: true, writable: false })
      b.source.fail(new Error('socket lost'))
      await vi.waitFor(() => { expect(b.snapshot().streamFailed).toBe(true) })
      expect(b.logger.warn).toHaveBeenCalledWith('connectors: server state stream failed: socket lost')
    } finally { await b.controller.dispose() }
  })

  it('marks a stream that ends without an abort as failed and ignores one that ends after disposal', async () => {
    const ended = fixture()
    try {
      ended.source.end()
      await vi.waitFor(() => { expect(ended.snapshot().streamFailed).toBe(true) })
    } finally { await ended.controller.dispose() }

    const disposed = fixture()
    try {
      await disposed.controller.dispose()
      disposed.source.end()
      await Promise.resolve()
      expect(disposed.snapshot().streamFailed).toBe(false)
    } finally { await disposed.controller.dispose() }
  })

  it('ignores a frame and an error that arrive after disposal', async () => {
    const framed = fixture()
    try {
      await framed.controller.dispose()
      framed.source.push([view('alpha', connected)])
      await Promise.resolve()
      expect(framed.snapshot().rows).toEqual([])
    } finally { await framed.controller.dispose() }

    const failed = fixture()
    try {
      await failed.controller.dispose()
      failed.source.fail(new Error('late'))
      await Promise.resolve()
      expect(failed.snapshot().streamFailed).toBe(false)
      expect(failed.logger.warn).not.toHaveBeenCalled()
    } finally { await failed.controller.dispose() }
  })

  it('records an action failure without a message and leaves the previous stream state alone', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    try {
      b.restart.mockRejectedValueOnce('')
      await b.controller.inject().restart('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action' })
    } finally { await b.controller.dispose() }
  })

  it('writes the enabled flag with the read revision and clears a previous error', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    try {
      b.restart.mockRejectedValueOnce(new Error('boom'))
      await b.controller.inject().restart('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'boom' })
      await b.controller.inject().toggle('alpha', false)
      expect(b.form.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['servers', 'alpha', 'enabled'], value: false }], 4)
      expect(b.snapshot().error).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('reports a refused write and a throwing write', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    try {
      b.form.mutate.mockResolvedValueOnce(false)
      await b.controller.inject().toggle('alpha', true)
      expect(b.snapshot().error).toEqual({ kind: 'write' })
      b.form.mutate.mockRejectedValueOnce(new Error('conflict'))
      await b.controller.inject().toggle('alpha', true)
      expect(b.snapshot().error).toEqual({ kind: 'write' })
    } finally { await b.controller.dispose() }
  })

  it('ignores a toggle while the form is unavailable, read-only, or the server is plugin-provided', async () => {
    const b = fixture({})
    try {
      b.form.publish({ status: 'loading' })
      await b.controller.inject().toggle('alpha', true)
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      await b.controller.inject().toggle('alpha', true)
      b.form.publish({ status: 'ready', writable: true, value: {}, revision: 2 })
      await b.controller.inject().toggle('alpha', true)
      b.form.publish({ status: 'ready', writable: true, value: undefined, revision: 3 })
      await b.controller.inject().toggle('alpha', true)
      expect(b.form.mutate).not.toHaveBeenCalled()
    } finally { await b.controller.dispose() }
  })

  it('shows a restart while it runs, refuses a second one, and reports Host refusals and throws', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<void>>()
    b.restart.mockImplementationOnce(async () => pending.promise)
    try {
      const first = b.controller.inject().restart('alpha')
      expect(b.snapshot().rows[0]?.busy).toBe('restart')
      await b.controller.inject().restart('alpha')
      expect(b.restart).toHaveBeenCalledOnce()
      pending.resolve({ ok: false, error: new RemoteError('connectors/restart', 'busy', {}) })
      await first
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'busy' })
      expect(b.snapshot().rows[0]?.busy).toBeUndefined()
      b.restart.mockRejectedValueOnce(new Error('crashed'))
      await b.controller.inject().restart('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'crashed' })
    } finally { await b.controller.dispose() }
  })

  it('records probe outcomes, refuses overlapping probes, and reports failures', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<McpProbeResult>>()
    b.probeCall.mockImplementationOnce(async () => pending.promise)
    try {
      const first = b.controller.inject().probe('alpha')
      expect(b.snapshot().rows[0]?.busy).toBe('probe')
      await b.controller.inject().probe('alpha')
      expect(b.probeCall).toHaveBeenCalledOnce()
      pending.resolve({ ok: true, value: success })
      await first
      expect(b.snapshot().rows[0]?.probe).toEqual(success)
      expect(b.snapshot().rows[0]?.busy).toBeUndefined()
      b.probeCall.mockResolvedValueOnce({ ok: false, error: new RemoteError('connectors/probe', 'unreachable', {}) })
      await b.controller.inject().probe('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'unreachable' })
      b.probeCall.mockResolvedValueOnce({ ok: true, value: { ...failure, ok: false } })
      await b.controller.inject().probe('alpha')
      expect(b.snapshot().rows[0]?.probe).toMatchObject({ ok: false, stage: 'connect' })
    } finally { await b.controller.dispose() }
  })

  it('cancels an in-flight probe on disposal and drops its outcome', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<McpProbeResult>>()
    b.probeCall.mockImplementationOnce(async () => pending.promise)
    const running = b.controller.inject().probe('alpha')
    await b.controller.dispose()
    pending.resolve({ ok: true, value: success })
    await running
    expect(b.snapshot().rows[0]?.probe).toBeUndefined()
    expect(b.snapshot().rows[0]?.busy).toBe('probe')
    await b.controller.dispose()
    expect(b.form.listenerCount()).toBe(0)
  })

  it('drops a probe result that resolves after its signal aborted', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<McpProbeResult>>()
    b.probeCall.mockImplementationOnce(async (_name, signal) => {
      await b.controller.dispose()
      expect(signal.aborted).toBe(true)
      return pending.promise
    })
    pending.resolve({ ok: true, value: success })
    await b.controller.inject().probe('alpha')
    expect(b.snapshot().rows[0]?.probe).toBeUndefined()
  })

  it('reports a thrown probe and ignores one that throws after disposal', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    try {
      b.probeCall.mockRejectedValueOnce(new Error('down'))
      await b.controller.inject().probe('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'down' })
      b.probeCall.mockImplementationOnce(async () => {
        await b.controller.dispose()
        throw new Error('late')
      })
      await b.controller.inject().probe('alpha')
      expect(b.snapshot().error).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('has a host half that contributes nothing', () => {
    expect(applyHost).toBeTypeOf('function')
    applyHost()
  })
})

describe('ConnectorsCardController add and remove', () => {
  it('opens an empty draft, edits it, and discards it, but never on a read-only or unloaded form', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.openAdd()
      expect(b.snapshot().add).toMatchObject({ open: true, saving: false, draft: { name: '', transport: 'stdio' } })
      face.editDraft('name', 'alpha')
      face.editDraft('command', 'npx')
      face.editDraft('transport', 'streamable-http')
      expect(b.snapshot().add.draft).toMatchObject({ name: 'alpha', command: 'npx', transport: 'streamable-http' })
      face.cancelAdd()
      expect(b.snapshot().add).toMatchObject({ open: false, draft: { name: '' } })
      b.form.publish({ status: 'loading' })
      face.openAdd()
      expect(b.snapshot().add.open).toBe(false)
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      face.openAdd()
      expect(b.snapshot().add.open).toBe(false)
    } finally { await b.controller.dispose() }
  })

  it('adds a stdio server with its arguments, environment pairs, and working directory', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.openAdd()
      face.editDraft('name', ' local ')
      face.editDraft('command', ' npx ')
      face.editDraft('args', ' -y\n@modelcontextprotocol/server-github \n')
      face.editDraft('env', 'GITHUB_TOKEN=${credential:GITHUB_TOKEN}\nEMPTY=')
      face.editDraft('cwd', '/tmp/work')
      face.editDraft('headers', 'ignored: value')
      await face.saveAdd()
      expect(b.form.mutate).toHaveBeenCalledWith([{
        op: 'set',
        path: ['servers', 'local'],
        value: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: '${credential:GITHUB_TOKEN}', EMPTY: '' },
          cwd: '/tmp/work',
        },
      }], 4)
      expect(b.snapshot().add).toMatchObject({ open: false, draft: { name: '' } })
    } finally { await b.controller.dispose() }
  })

  it('adds a streamable-http server and omits an empty header map', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.openAdd()
      face.editDraft('transport', 'streamable-http')
      face.editDraft('name', 'remote')
      face.editDraft('url', ' https://mcp.example/mcp ')
      await face.saveAdd()
      expect(b.form.mutate).toHaveBeenLastCalledWith([{
        op: 'set', path: ['servers', 'remote'], value: { transport: 'streamable-http', url: 'https://mcp.example/mcp' },
      }], 4)
      face.openAdd()
      face.editDraft('transport', 'streamable-http')
      face.editDraft('name', 'remote2')
      face.editDraft('url', 'https://mcp.example/other')
      face.editDraft('headers', 'Authorization: Bearer ${credential:MCP_TOKEN}\nX-Trace: abc:def')
      await face.saveAdd()
      expect(b.form.mutate).toHaveBeenLastCalledWith([{
        op: 'set',
        path: ['servers', 'remote2'],
        value: {
          transport: 'streamable-http',
          url: 'https://mcp.example/other',
          headers: { Authorization: 'Bearer ${credential:MCP_TOKEN}', 'X-Trace': 'abc:def' },
        },
      }], 4)
    } finally { await b.controller.dispose() }
  })

  it('refuses invalid names, duplicate names, and missing transport fields without writing', async () => {
    const b = fixture({ servers: { existing: { transport: 'stdio', command: 'npx' } } })
    try {
      const face = b.controller.inject()
      const attempt = async (field: 'name' | 'command' | 'url' | 'env' | 'headers', value: string) => {
        face.editDraft(field, value)
        await face.saveAdd()
        return b.snapshot().add.invalid
      }
      face.openAdd()
      expect(await attempt('name', 'bad name')).toBe('name')
      expect(await attempt('name', 'a'.repeat(33))).toBe('name')
      expect(await attempt('name', 'existing')).toBe('nameTaken')
      b.source.push([view('plugin', connected)])
      await vi.waitFor(() => { expect(b.snapshot().rows.some(row => row.name === 'plugin')).toBe(true) })
      expect(await attempt('name', 'plugin')).toBe('nameTaken')
      face.editDraft('name', 'valid')
      face.editDraft('transport', 'stdio')
      expect(await attempt('command', '')).toBe('command')
      face.editDraft('command', 'npx')
      expect(await attempt('env', 'BROKEN')).toBe('env')
      face.editDraft('env', 'A=B')
      face.editDraft('transport', 'streamable-http')
      expect(await attempt('url', '')).toBe('url')
      expect(await attempt('url', 'ftp://example')).toBe('urlInvalid')
      face.editDraft('url', 'https://example/mcp')
      expect(await attempt('headers', 'BROKEN')).toBe('headers')
      b.form.mutate.mockClear()
      await face.saveAdd()
      expect(b.form.mutate).not.toHaveBeenCalled()
      face.editDraft('headers', 'X-A: 1')
      expect(b.snapshot().add.invalid).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('reports a refused or throwing write and keeps the draft open', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.openAdd()
      face.editDraft('name', 'alpha')
      face.editDraft('command', 'npx')
      b.form.mutate.mockResolvedValueOnce(false)
      await face.saveAdd()
      expect(b.snapshot()).toMatchObject({ error: { kind: 'write' }, add: { open: true, draft: { name: 'alpha' } } })
      b.form.mutate.mockRejectedValueOnce(new Error('revision conflict'))
      await face.saveAdd()
      expect(b.snapshot().error).toEqual({ kind: 'write' })
      expect(b.snapshot().add.open).toBe(true)
      expect(b.snapshot().add.saving).toBe(false)
    } finally { await b.controller.dispose() }
  })

  it('ignores saves while closed, unloaded, read-only, or already saving', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.saveAdd()
      b.form.publish({ status: 'loading' })
      face.openAdd()
      await face.saveAdd()
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      await face.saveAdd()
      b.form.publish({ status: 'ready', writable: true, value: {}, revision: 2 })
      face.openAdd()
      face.editDraft('name', 'alpha')
      face.editDraft('command', 'npx')
      b.form.publish({ status: 'loading' })
      await face.saveAdd()
      b.form.publish({ status: 'ready', writable: false, revision: 3 })
      await face.saveAdd()
      b.form.publish({ status: 'ready', writable: true, value: {}, base: undefined, user: undefined, revision: 4 })
      const pending = Promise.withResolvers<boolean>()
      b.form.mutate.mockImplementationOnce(async () => pending.promise)
      const first = face.saveAdd()
      expect(b.snapshot().add.saving).toBe(true)
      await face.saveAdd()
      expect(b.form.mutate).toHaveBeenCalledOnce()
      pending.resolve(true)
      await first
      expect(b.snapshot().add.open).toBe(false)
    } finally { await b.controller.dispose() }
  })

  it('marks base entries as inherited and only user-layer entries as deletable', async () => {
    const b = fixture({ servers: { base: { transport: 'stdio', command: 'npx' }, own: { transport: 'stdio', command: 'npx' } } },
      { base: { servers: { base: { transport: 'stdio', command: 'npx' } } }, user: { servers: { own: { transport: 'stdio', command: 'npx' } } } })
    try {
      const rows = b.snapshot().rows
      expect(rows.find(row => row.name === 'base')).toMatchObject({ inherited: true, deletable: false })
      expect(rows.find(row => row.name === 'own')).toMatchObject({ inherited: false, deletable: true })
    } finally { await b.controller.dispose() }
  })

  it('treats malformed layer snapshots as empty and skips primitive entries', async () => {
    const b = fixture({ servers: {} }, { base: null, user: { servers: { own: 42, good: { transport: 'stdio' } } } })
    try {
      expect(b.snapshot().rows).toEqual([])
      b.form.publish({
        status: 'ready', writable: true, value: {}, revision: 5,
        base: { servers: 'not-a-map' }, user: { servers: { good: { transport: 'stdio' } } },
      })
      expect(b.snapshot().add.open).toBe(false)
      b.controller.openAdd()
      b.controller.editDraft('name', 'taken')
      b.controller.editDraft('command', 'npx')
      b.form.publish({
        status: 'ready', writable: true, value: { servers: { taken: { transport: 'stdio' } } }, revision: 6,
        base: { servers: null }, user: { servers: { taken: { transport: 'stdio' } } },
      })
    } finally { await b.controller.dispose() }
  })

  it('deletes a user-layer server and refuses inherited, registered, and absent entries', async () => {
    const b = fixture({ servers: {
      own: { transport: 'stdio', command: 'npx' },
      base: { transport: 'stdio', command: 'npx' },
    } }, {
      base: { servers: { base: { transport: 'stdio', command: 'npx' } } },
      user: { servers: { own: { transport: 'stdio', command: 'npx' }, base: { transport: 'stdio', command: 'npx' } } },
    })
    try {
      const face = b.controller.inject()
      await face.remove('base')
      await face.remove('plugin')
      expect(b.form.mutate).not.toHaveBeenCalled()
      await face.remove('own')
      expect(b.form.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['servers', 'own'] }], 4)
    } finally { await b.controller.dispose() }
  })

  it('reports a refused or throwing delete and ignores a read-only document', async () => {
    const b = fixture({ servers: { own: { transport: 'stdio', command: 'npx' } } },
      { user: { servers: { own: { transport: 'stdio', command: 'npx' } } } })
    try {
      const face = b.controller.inject()
      b.form.publish({ status: 'loading' })
      await face.remove('own')
      b.form.publish({ status: 'ready', writable: false, revision: 2 })
      await face.remove('own')
      b.form.publish({
        status: 'ready', writable: true, revision: 3,
        value: { servers: { own: { transport: 'stdio', command: 'npx' } } },
        user: { servers: { own: { transport: 'stdio', command: 'npx' } } },
      })
      b.form.mutate.mockResolvedValueOnce(false)
      await face.remove('own')
      expect(b.snapshot().error).toEqual({ kind: 'write' })
      b.form.mutate.mockRejectedValueOnce(new Error('conflict'))
      await face.remove('own')
      expect(b.snapshot().error).toEqual({ kind: 'write' })
    } finally { await b.controller.dispose() }
  })
})

describe('ConnectorsCardController catalog', () => {
  it('ranks the recommended entries and previews each category', async () => {
    const b = fixture()
    try {
      const catalog = b.snapshot().catalog
      expect(catalog.recommended.map(tile => tile.id)).toEqual(['github', 'notion', 'linear', 'figma', 'slack'])
      expect(catalog.recommended[0]).toMatchObject({ name: 'GitHub', auth: 'oauth', configured: false, connected: false })
      const dev = catalog.sections.find(section => section.category === 'dev')!
      expect(dev).toMatchObject({ expanded: false, hidden: 3 })
      expect(dev.tiles).toHaveLength(3)
      expect(catalog.sections.map(section => section.category)).toEqual([
        'dev', 'docs', 'work', 'design', 'data', 'commerce', 'search',
      ])
    } finally { await b.controller.dispose() }
  })

  it('filters by search text and by one category', async () => {
    const b = fixture()
    try {
      b.controller.inject().setCatalogQuery('exa')
      let catalog = b.snapshot().catalog
      expect(catalog.recommended).toEqual([])
      expect(catalog.sections.flatMap(section => section.tiles.map(tile => tile.id))).toEqual(['context7', 'exa'])
      b.controller.inject().setCatalogQuery('')
      b.controller.inject().setCatalogFilter('docs')
      catalog = b.snapshot().catalog
      expect(catalog.filter).toBe('docs')
      expect(catalog.recommended).toEqual([])
      expect(catalog.sections.map(section => section.category)).toEqual(['docs'])
      expect(catalog.sections[0]).toMatchObject({ expanded: true, hidden: 0 })
      b.controller.inject().setCatalogQuery('zzz')
      expect(b.snapshot().catalog).toMatchObject({ recommended: [], sections: [] })
      expect(b.snapshot().catalog.query).toBe('zzz')
    } finally { await b.controller.dispose() }
  })

  it('expands and collapses one category preview', async () => {
    const b = fixture()
    try {
      b.controller.inject().expandCatalog('data')
      let data = b.snapshot().catalog.sections.find(section => section.category === 'data')!
      expect(data).toMatchObject({ expanded: true, hidden: 0 })
      expect(data.tiles).toHaveLength(4)
      b.controller.inject().expandCatalog('data')
      data = b.snapshot().catalog.sections.find(section => section.category === 'data')!
      expect(data).toMatchObject({ expanded: false, hidden: 1 })
    } finally { await b.controller.dispose() }
  })

  it('connects a no-sign-in entry through the settings form and marks it connected', async () => {
    const b = fixture()
    try {
      await b.controller.inject().connect('exa')
      expect(b.form.mutate).toHaveBeenCalledWith([{
        op: 'set', path: ['servers', 'exa'], value: { transport: 'streamable-http', url: 'https://mcp.exa.ai/mcp' },
      }], 4)
      b.form.publish({ status: 'ready', writable: true, revision: 5, value: { servers: { exa: { transport: 'streamable-http', url: 'https://mcp.exa.ai/mcp' } } } })
      b.source.push([view('exa', connected)])
      await vi.waitFor(() => {
        const tile = b.snapshot().catalog.sections.flatMap(section => section.tiles).find(candidate => candidate.id === 'exa')!
        expect(tile).toMatchObject({ configured: true, connected: true, auth: 'none' })
      })
      b.form.mutate.mockClear()
      await b.controller.inject().connect('exa')
      expect(b.form.mutate).not.toHaveBeenCalled()
    } finally { await b.controller.dispose() }
  })

  it('refuses unknown, signed-in, and unwritable connections', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.connect('unknown')
      await face.connect('github')
      b.form.publish({ status: 'loading' })
      await face.connect('exa')
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      await face.connect('exa')
      expect(b.form.mutate).not.toHaveBeenCalled()
      b.form.publish({ status: 'ready', writable: true, value: {}, revision: 2 })
      b.form.mutate.mockResolvedValueOnce(false)
      await face.connect('exa')
      expect(b.snapshot().error).toEqual({ kind: 'write' })
      b.form.mutate.mockRejectedValueOnce(new Error('conflict'))
      await face.connect('exa')
      expect(b.snapshot().error).toEqual({ kind: 'write' })
    } finally { await b.controller.dispose() }
  })

  it('opens the key prompt only for a writable, unconnected key entry', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.requestKey('exa')
      face.requestKey('unknown')
      expect(b.snapshot().catalog.key).toBeUndefined()
      b.form.publish({ status: 'loading' })
      face.requestKey('amap')
      expect(b.snapshot().catalog.key).toBeUndefined()
      b.form.publish({ status: 'ready', writable: false, value: {}, revision: 1 })
      face.requestKey('amap')
      expect(b.snapshot().catalog.key).toBeUndefined()
      b.form.publish({ status: 'ready', writable: true, value: {}, revision: 2 })
      face.requestKey('amap')
      expect(b.snapshot().catalog.key).toMatchObject({
        id: 'amap', name: 'Amap', value: '', helpUrl: 'https://lbs.amap.com/api/mcp-server/create-project-and-key',
      })
      face.editCatalogKey('abc')
      expect(b.snapshot().catalog.key).toMatchObject({ value: 'abc' })
      face.cancelCatalogKey()
      expect(b.snapshot().catalog.key).toBeUndefined()
      face.editCatalogKey('ignored')
      b.form.publish({ status: 'ready', writable: true, revision: 3, value: { servers: { amap: { transport: 'streamable-http', url: 'x' } } } })
      face.requestKey('amap')
      expect(b.snapshot().catalog.key).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('refuses an empty key without writing', async () => {
    const b = fixture()
    try {
      await b.controller.inject().saveCatalogKey()
      expect(b.snapshot().catalog.key).toBeUndefined()
      b.controller.inject().requestKey('amap')
      await b.controller.inject().saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ invalid: true, saving: false })
      expect(b.setCredential).not.toHaveBeenCalled()
      expect(b.form.mutate).not.toHaveBeenCalled()
      b.form.publish({ status: 'loading' })
      await b.controller.inject().saveCatalogKey()
      b.form.publish({ status: 'ready', writable: false, revision: 1 })
      await b.controller.inject().saveCatalogKey()
      expect(b.setCredential).not.toHaveBeenCalled()
    } finally { await b.controller.dispose() }
  })

  it('stores the key, then writes the connector with its credential template', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.requestKey('amap')
      face.editCatalogKey(' secret-key ')
      await face.saveCatalogKey()
      expect(b.setCredential).toHaveBeenCalledWith('CONNECTOR_AMAP_KEY', 'secret-key')
      expect(b.form.mutate).toHaveBeenCalledWith([{
        op: 'set',
        path: ['servers', 'amap'],
        value: { transport: 'streamable-http', url: 'https://mcp.amap.com/mcp?key=${credential:CONNECTOR_AMAP_KEY}' },
      }], 4)
      expect(b.snapshot().catalog.key).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('reports a refused or throwing key store without writing a server', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.requestKey('amap')
      face.editCatalogKey('key')
      b.setCredential.mockResolvedValueOnce({ ok: false, error: new RemoteError('gateway/internal', 'refused', {}) })
      await face.saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ saving: false, failed: true, value: 'key' })
      expect(b.form.mutate).not.toHaveBeenCalled()
      b.setCredential.mockRejectedValueOnce(new Error('vault down'))
      face.requestKey('amap')
      face.editCatalogKey('key')
      await face.saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ failed: true })
    } finally { await b.controller.dispose() }
  })

  it('reports a connector write refusal after the key was stored', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      b.form.mutate.mockResolvedValueOnce(false)
      face.requestKey('amap')
      face.editCatalogKey('key')
      await face.saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ saving: false, failed: true })
      expect(b.snapshot().error).toEqual({ kind: 'write' })
      b.form.mutate.mockRejectedValueOnce(new Error('conflict'))
      face.requestKey('amap')
      face.editCatalogKey('key')
      await face.saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ failed: true })
    } finally { await b.controller.dispose() }
  })

  it('starts only one key save at a time', async () => {
    const b = fixture()
    const pending = Promise.withResolvers<RemoteResult<void>>()
    b.setCredential.mockImplementationOnce(async () => pending.promise)
    try {
      const face = b.controller.inject()
      face.requestKey('amap')
      face.editCatalogKey('key')
      const first = face.saveCatalogKey()
      expect(b.snapshot().catalog.key).toMatchObject({ saving: true })
      await face.saveCatalogKey()
      expect(b.setCredential).toHaveBeenCalledOnce()
      pending.resolve({ ok: true, value: undefined })
      await first
    } finally { await b.controller.dispose() }
  })

  it('opens the custom form from the catalog and labels a connected stream tile', async () => {
    const b = fixture()
    try {
      b.controller.inject().custom()
      expect(b.snapshot().add.open).toBe(true)
      b.controller.cancelAdd()
      b.source.push([{ name: 'exa', configured: true, status: connected }])
      await vi.waitFor(() => {
        const tile = b.snapshot().catalog.sections.flatMap(section => section.tiles).find(candidate => candidate.id === 'exa')!
        expect(tile).toMatchObject({ configured: true, connected: true, status: connected })
      })
    } finally { await b.controller.dispose() }
  })
  it('keeps configured failed and disabled catalog tiles distinct from healthy connections', async () => {
    const b = fixture({ servers: {
      github: { transport: 'streamable-http', url: 'https://example.test/mcp', enabled: false },
      square: { transport: 'streamable-http', url: 'https://example.test/square' },
    } })
    try {
      b.source.push([
        view('github', { state: 'disabled' }),
        view('square', { state: 'failed', reason: 'load', lastError: 'refused' }),
      ])
      await vi.waitFor(() => { expect(b.snapshot().catalog.recommended[0]?.status?.state).toBe('disabled') })
      const github = b.snapshot().catalog.recommended.find(tile => tile.id === 'github')!
      const square = b.snapshot().catalog.sections.flatMap(section => section.tiles).find(tile => tile.id === 'square')!
      expect(github).toMatchObject({ configured: true, connected: false, status: { state: 'disabled' } })
      expect(square).toMatchObject({ configured: true, connected: false, status: { state: 'failed' } })
    } finally { await b.controller.dispose() }
  })

  it('marks only runtime OAuth registrations as OAuth-managed and retains configured manager state', async () => {
    const unavailable: McpManagedServerStatus = { state: 'failed', reason: 'load', lastError: 'refused' }
    const b = fixture({ servers: {
      github: { transport: 'streamable-http', url: 'https://example.test/github' },
      notion: { transport: 'streamable-http', url: 'https://example.test/notion' },
    } })
    try {
      b.source.push([
        view('github', connected),
        view('notion', unavailable),
        view('figma', connected),
        view('exa', connected),
      ])
      await vi.waitFor(() => { expect(b.snapshot().catalog.recommended[0]?.connected).toBe(true) })
      const tiles = b.snapshot().catalog.recommended.concat(b.snapshot().catalog.sections.flatMap(section => section.tiles))
      const tileOf = (id: string) => tiles.find(tile => tile.id === id)!
      expect(tileOf('github')).toMatchObject({
        configured: true, oauthManaged: false, connected: true, status: connected,
      })
      expect(tileOf('notion')).toMatchObject({
        configured: true, oauthManaged: false, connected: false, status: unavailable,
      })
      expect(tileOf('figma')).toMatchObject({
        configured: true, oauthManaged: true, connected: true, status: connected,
      })
      expect(tileOf('exa')).toMatchObject({ configured: true, oauthManaged: false, connected: true })
      expect(tileOf('slack')).toMatchObject({ configured: false, oauthManaged: false, connected: false })
    } finally { await b.controller.dispose() }
  })
})

describe('ConnectorsCardController OAuth', () => {
  it('preserves the full browser start result and clears the prompt when the Host connects', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      await expect(face.startOAuth('github')).resolves.toEqual({ kind: 'browser', url: 'https://auth.example.test/start' })
      expect(b.oauthSignIn).toHaveBeenCalledWith({
        id: 'github', name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/',
        scopes: ['repo', 'read:org'], device: true,
      })
      expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'github', phase: 'browser', url: 'https://auth.example.test/start' })
      expect(b.snapshot().catalog.oauthAvailable).toBe(true)
      b.oauthStatus.mockResolvedValueOnce({ state: 'pending' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'browser' })
      b.oauthStatus.mockResolvedValueOnce({ state: 'connected' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('preserves device details and manual client metadata through continuation', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      const device: McpOAuthStart = {
        kind: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device',
        interval: 5, expiresAt: Date.now() + 60_000,
      }
      b.oauthSignIn.mockResolvedValueOnce(device)
      await expect(face.startOAuth('github')).resolves.toEqual(device)
      expect(b.snapshot().catalog.oauth).toMatchObject({
        id: 'github', phase: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device',
        interval: 5, expiresAt: device.kind === 'device' ? device.expiresAt : 0,
        setupUrl: 'https://github.com/settings/developers',
      })
      b.oauthSignIn.mockResolvedValueOnce({
        kind: 'needs-client', redirectUri: 'http://127.0.0.1:1234/callback',
        tokenEndpointAuthMethod: 'client_secret_post',
      })
      await face.startOAuth('notion')
      expect(b.snapshot().catalog.oauth).toMatchObject({
        phase: 'needs-client', clientId: '', clientSecret: '',
        redirectUri: 'http://127.0.0.1:1234/callback', tokenEndpointAuthMethod: 'client_secret_post',
      })
      face.editOAuthClientId('the-client')
      face.editOAuthClientSecret('the-secret')
      b.oauthSignIn.mockResolvedValueOnce({ kind: 'browser', url: 'https://auth.example.test/resumed' })
      await expect(face.startOAuth('notion', 'the-client', 'the-secret'))
        .resolves.toEqual({ kind: 'browser', url: 'https://auth.example.test/resumed' })
      expect(b.oauthSignIn).toHaveBeenLastCalledWith({
        id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp',
        clientId: 'the-client', clientSecret: 'the-secret',
      })
      expect(b.snapshot().catalog.oauth).toMatchObject({ clientId: 'the-client', clientSecret: 'the-secret' })
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('reports unsupported, rejected, temporary, and connected Host results without flattening them', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      const unsupported: McpOAuthStart = { kind: 'unsupported', message: 'Authorization metadata is missing.' }
      b.oauthSignIn.mockResolvedValueOnce(unsupported)
      await expect(face.startOAuth('github')).resolves.toEqual(unsupported)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'unsupported', message: unsupported.message })
      const rejected: McpOAuthStart = { kind: 'rejected', message: 'The server said no.' }
      b.oauthSignIn.mockResolvedValueOnce(rejected)
      await expect(face.startOAuth('github')).resolves.toEqual(rejected)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'rejected', message: rejected.message } })
      b.oauthSignIn.mockRejectedValueOnce(new Error('carrier lost'))
      await expect(face.startOAuth('github')).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'temporary', message: 'carrier lost' } })
      b.oauthSignIn.mockResolvedValueOnce({ kind: 'connected' })
      await expect(face.startOAuth('github')).resolves.toEqual({ kind: 'connected' })
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('starts a browser entry that declares neither scopes nor a device flow', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.editOAuthClientId('ignored-before-a-prompt')
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      await face.startOAuth('notion')
      expect(b.oauthSignIn).toHaveBeenCalledWith({
        id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp',
      })
      expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'notion', phase: 'browser' })
    } finally { await b.controller.dispose() }
  })

  it.each(['browser', 'device', 'needs-client'] as const)(
    'cancels and awaits a previous %s attempt before starting another connector',
    async (phase) => {
      vi.useFakeTimers()
      const b = fixture()
      try {
        const face = b.controller.inject()
        const first: McpOAuthStart = phase === 'browser'
          ? { kind: 'browser', url: 'https://auth.example.test/github' }
          : phase === 'device'
            ? {
              kind: 'device', userCode: 'ABCD-1234', verificationUri: 'https://example.test/device',
              interval: 5, expiresAt: Date.now() + 60_000,
            }
            : { kind: 'needs-client' }
        b.oauthSignIn.mockResolvedValueOnce(first)
        await face.startOAuth('github')
        expect(vi.getTimerCount()).toBe(phase === 'needs-client' ? 0 : 1)

        const cancellation = Promise.withResolvers<undefined>()
        const order: string[] = []
        b.oauthCancel.mockImplementationOnce(async (id) => {
          order.push(`cancel:${id}`)
          await cancellation.promise
        })
        b.oauthSignIn.mockImplementationOnce(async (request) => {
          order.push(`signIn:${request.id}`)
          return { kind: 'browser', url: 'https://auth.example.test/notion' }
        })
        const switching = face.startOAuth('notion')
        expect(order).toEqual(['cancel:github'])
        expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'github', phase: 'cancelling' })
        expect(vi.getTimerCount()).toBe(0)

        cancellation.resolve(undefined)
        await expect(switching).resolves.toEqual({ kind: 'browser', url: 'https://auth.example.test/notion' })
        expect(order).toEqual(['cancel:github', 'signIn:notion'])
        expect(b.oauthCancel.mock.invocationCallOrder[0]).toBeLessThan(b.oauthSignIn.mock.invocationCallOrder[1]!)
        expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'notion', phase: 'browser' })
        expect(vi.getTimerCount()).toBe(1)
      } finally {
        await b.controller.dispose()
        vi.useRealTimers()
      }
    },
  )

  it('keeps a failed switch cancellation visible and does not start the next connector', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      b.oauthCancel.mockRejectedValueOnce(new Error('cancel refused'))
      b.oauthSignIn.mockClear()
      await expect(face.startOAuth('notion')).resolves.toBeUndefined()
      expect(b.oauthCancel).toHaveBeenCalledWith('github')
      expect(b.oauthSignIn).not.toHaveBeenCalled()
      expect(b.snapshot().catalog.oauth).toMatchObject({
        id: 'github', phase: 'error', error: { kind: 'cancel-failed', message: 'cancel refused' },
      })
      expect(vi.getTimerCount()).toBe(0)

      b.oauthSignIn.mockResolvedValueOnce({ kind: 'browser', url: 'https://auth.example.test/notion' })
      await expect(face.startOAuth('notion')).resolves.toEqual({ kind: 'browser', url: 'https://auth.example.test/notion' })
      expect(b.oauthCancel).toHaveBeenLastCalledWith('github')
      expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'notion', phase: 'browser' })
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('rejects late start and status results after cancellation, replacement, or disposal', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      const firstStart = Promise.withResolvers<McpOAuthStart>()
      b.oauthSignIn.mockImplementationOnce(async () => firstStart.promise)
      const first = face.startOAuth('github')
      await face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      b.oauthSignIn.mockResolvedValueOnce({ kind: 'browser', url: 'https://auth.example.test/notion' })
      await face.startOAuth('notion')
      firstStart.resolve({ kind: 'browser', url: 'https://auth.example.test/late' })
      await expect(first).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toMatchObject({ id: 'notion', phase: 'browser' })

      const stalePoll = Promise.withResolvers<McpOAuthStatus>()
      b.oauthStatus.mockImplementationOnce(async () => stalePoll.promise)
      await vi.advanceTimersByTimeAsync(1_000)
      await face.cancelOAuth()
      stalePoll.resolve({ state: 'connected' })
      await vi.advanceTimersByTimeAsync(0)
      expect(b.snapshot().catalog.oauth).toBeUndefined()

      const disposedStart = Promise.withResolvers<McpOAuthStart>()
      b.oauthSignIn.mockImplementationOnce(async () => disposedStart.promise)
      const pending = face.startOAuth('github')
      await b.controller.dispose()
      expect(b.oauthCancel).toHaveBeenLastCalledWith('github')
      disposedStart.resolve({ kind: 'browser', url: 'https://auth.example.test/disposed' })
      await expect(pending).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('never overlaps status polls and retains the waiting prompt after a temporary failure', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('notion')
      const firstPoll = Promise.withResolvers<McpOAuthStatus>()
      b.oauthStatus.mockImplementationOnce(async () => firstPoll.promise)
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(b.oauthStatus).toHaveBeenCalledOnce()
      firstPoll.resolve({ state: 'pending' })
      await vi.advanceTimersByTimeAsync(0)
      b.oauthStatus.mockRejectedValueOnce(new Error('carrier lost'))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'browser', url: 'https://auth.example.test/start' })
      b.oauthStatus.mockResolvedValueOnce({ state: 'connected' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('refuses OAuth starts for other entries, without the package, and while one is in flight', async () => {
    const b = fixture()
    const pending = Promise.withResolvers<McpOAuthStart>()
    b.oauthSignIn.mockImplementationOnce(async () => pending.promise)
    try {
      const face = b.controller.inject()
      await expect(face.startOAuth('exa')).resolves.toBeUndefined()
      await expect(face.startOAuth('missing')).resolves.toBeUndefined()
      const first = face.startOAuth('github')
      await expect(face.startOAuth('github')).resolves.toBeUndefined()
      expect(b.oauthSignIn).toHaveBeenCalledOnce()
      pending.resolve({ kind: 'connected' })
      await first
    } finally { await b.controller.dispose() }
    const noOauth = fixture(undefined, {}, false)
    try {
      await expect(noOauth.controller.inject().startOAuth('github')).resolves.toBeUndefined()
      expect(noOauth.snapshot().catalog.oauthAvailable).toBe(false)
    } finally { await noOauth.controller.dispose() }
  })

  it('cancels while starting, awaits the Host, and ignores the late start result', async () => {
    const b = fixture()
    const pending = Promise.withResolvers<McpOAuthStart>()
    b.oauthSignIn.mockImplementationOnce(async () => pending.promise)
    try {
      const face = b.controller.inject()
      const starting = face.startOAuth('github')
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'starting', saving: true })
      const cancellation = Promise.withResolvers<undefined>()
      b.oauthCancel.mockImplementationOnce(async () => cancellation.promise)
      const cancelling = face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'cancelling', saving: false })
      cancellation.resolve(undefined)
      await cancelling
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      pending.resolve({ kind: 'browser', url: 'https://auth.example.test/late' })
      await expect(starting).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('keeps a failed cancellation visible and allows retry', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      b.oauthCancel.mockRejectedValueOnce(new Error('cancel refused'))
      await face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toMatchObject({
        phase: 'error', error: { kind: 'cancel-failed', message: 'cancel refused' },
      })
      expect(b.snapshot().error).toBeUndefined()
      await face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally { await b.controller.dispose() }
  })

  it('reports a terminal status error and a local device-code expiry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-25T12:00:00Z'))
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('notion')
      b.oauthStatus.mockResolvedValueOnce({ state: 'error', message: 'The browser flow failed.' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.snapshot().catalog.oauth).toMatchObject({
        phase: 'error', error: { kind: 'temporary', message: 'The browser flow failed.' },
      })
      b.oauthStatus.mockClear()
      b.oauthSignIn.mockResolvedValueOnce({
        kind: 'device', userCode: 'EXPIRED', verificationUri: 'https://example.test/device',
        interval: 1, expiresAt: Date.now() + 2_000,
      })
      await face.startOAuth('github')
      b.oauthStatus.mockResolvedValue({ state: 'pending' })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'expired' } })
      expect(b.oauthStatus).toHaveBeenCalledOnce()
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })

  it('disconnects a signed-in OAuth connector and reports a refusal', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      await face.disconnectOAuth('github')
      expect(b.oauthSignOut).toHaveBeenCalledWith('github')
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      b.oauthSignOut.mockRejectedValueOnce(new Error('the Host refused'))
      await face.disconnectOAuth('github')
      expect(b.snapshot().error).toEqual({ kind: 'action', message: 'the Host refused' })
    } finally { await b.controller.dispose() }
    const noOauth = fixture(undefined, {}, false)
    try {
      await noOauth.controller.inject().disconnectOAuth('github')
    } finally { await noOauth.controller.dispose() }
  })

  it('does not treat a settings-configured OAuth entry as grant-owned', async () => {
    const b = fixture({ servers: { github: { transport: 'streamable-http', url: 'https://example.test/github' } } })
    try {
      b.source.push([view('github', connected)])
      await vi.waitFor(() => { expect(b.snapshot().catalog.recommended[0]?.connected).toBe(true) })
      await b.controller.inject().disconnectOAuth('github')
      expect(b.oauthSignOut).not.toHaveBeenCalled()
      expect(b.snapshot().catalog.recommended[0]).toMatchObject({
        configured: true, oauthManaged: false, connected: true, status: connected,
      })
    } finally { await b.controller.dispose() }
  })

  it('disposes without an OAuth timer when no attempt is open', async () => {
    const b = fixture()
    await b.controller.dispose()
  })
  it('reports a temporary failure without a message and ignores a client-secret edit before a prompt', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.editOAuthClientSecret('ignored-before-a-prompt')
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      b.oauthSignIn.mockRejectedValueOnce(new Error(''))
      await expect(face.startOAuth('github')).resolves.toBeUndefined()
      const prompt = b.snapshot().catalog.oauth
      expect(prompt).toMatchObject({ phase: 'error', error: { kind: 'temporary' } })
      expect(prompt).not.toHaveProperty('error.message')
    } finally { await b.controller.dispose() }
  })

  it('reports a cancellation failure without a message and refuses cancel without an OAuth service', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      b.oauthCancel.mockRejectedValueOnce(new Error(''))
      await expect(face.cancelOAuth()).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'cancel-failed' } })
    } finally { await b.controller.dispose() }
    const noOAuth = fixture(undefined, {}, false)
    try {
      await expect(noOAuth.controller.inject().cancelOAuth()).resolves.toBeUndefined()
    } finally { await noOAuth.controller.dispose() }
  })

  it('warns when disposal cannot cancel its OAuth attempt', async () => {
    const b = fixture()
    const face = b.controller.inject()
    await face.startOAuth('github')
    b.oauthCancel.mockRejectedValueOnce(new Error('carrier gone'))
    await b.controller.dispose()
    expect(b.logger.warn).toHaveBeenCalledWith(expect.stringContaining('OAuth cancellation failed during disposal'))
  })
})

describe('ConnectorsCardController OAuth edges', () => {
  it('drops a start failure that settles after cancellation and reports one without a message', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      const late = Promise.withResolvers<McpOAuthStart>()
      b.oauthSignIn.mockImplementationOnce(async () => late.promise)
      const first = face.startOAuth('github')
      await face.cancelOAuth()
      late.reject(new Error('late refusal'))
      await expect(first).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      b.oauthSignIn.mockRejectedValueOnce(new Error(''))
      await expect(face.startOAuth('github')).resolves.toBeUndefined()
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'temporary' } })
      expect(b.snapshot().catalog.oauth).not.toHaveProperty('error.message')
    } finally { await b.controller.dispose() }
  })

  it('ignores a secret edit and a cancellation while no attempt is open', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      face.editOAuthClientSecret('secret')
      await face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toBeUndefined()
      expect(b.oauthCancel).not.toHaveBeenCalled()
    } finally { await b.controller.dispose() }
  })

  it('reports a failed cancellation without a message', async () => {
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      b.oauthCancel.mockRejectedValueOnce(new Error(''))
      await face.cancelOAuth()
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'error', error: { kind: 'cancel-failed' } })
      expect(b.snapshot().catalog.oauth).not.toHaveProperty('error.message')
    } finally { await b.controller.dispose() }
  })

  it.each(['rejects', 'resolves'] as const)('drops a cancellation that %s after disposal', async (outcome) => {
    const b = fixture()
    const face = b.controller.inject()
    await face.startOAuth('github')
    const cancellation = Promise.withResolvers<undefined>()
    b.oauthCancel.mockImplementationOnce(async () => cancellation.promise)
    const cancelling = face.cancelOAuth()
    await b.controller.dispose()
    if (outcome === 'rejects') cancellation.reject(new Error('late cancel refusal'))
    else cancellation.resolve(undefined)
    await cancelling
    expect(b.snapshot().catalog.oauth).toBeUndefined()
  })

  it('logs a cancellation the Host refuses during disposal', async () => {
    const b = fixture()
    await b.controller.inject().startOAuth('github')
    b.oauthCancel.mockRejectedValueOnce(new Error('host gone'))
    await b.controller.dispose()
    expect(b.logger.warn).toHaveBeenCalledWith('connectors: OAuth cancellation failed during disposal: host gone')
  })

  it('re-arms a status poll whose timer fires while an earlier poll is still in flight', async () => {
    vi.useFakeTimers()
    const b = fixture()
    try {
      const face = b.controller.inject()
      await face.startOAuth('github')
      const earlier = Promise.withResolvers<McpOAuthStatus>()
      b.oauthStatus.mockImplementationOnce(async () => earlier.promise)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.oauthStatus).toHaveBeenCalledOnce()
      await face.startOAuth('github')
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.oauthStatus).toHaveBeenCalledOnce()
      earlier.resolve({ state: 'connected' })
      await vi.advanceTimersByTimeAsync(0)
      expect(b.snapshot().catalog.oauth).toMatchObject({ phase: 'browser' })
      b.oauthStatus.mockResolvedValueOnce({ state: 'connected' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(b.oauthStatus).toHaveBeenCalledTimes(2)
      expect(b.snapshot().catalog.oauth).toBeUndefined()
    } finally {
      await b.controller.dispose()
      vi.useRealTimers()
    }
  })
})
