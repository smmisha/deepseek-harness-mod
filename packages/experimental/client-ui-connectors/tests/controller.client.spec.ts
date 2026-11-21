/** Stream, row actions, and settings writes of the connectors card. */
import { describe, expect, it, vi } from 'vitest'
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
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

function fixture(settings: ConnectorsSettings | undefined = {}) {
  const form = stubConfigForm<ConnectorsSettings>()
  form.publish({ status: 'ready', writable: true, value: settings, revision: 4 })
  const source = stream()
  const watch = vi.fn(source.watch)
  const restart = vi.fn(async (): Promise<RemoteResult<void>> => ({ ok: true, value: undefined }))
  const probeCall = vi.fn(async (
    _name: string,
    _signal: AbortSignal,
  ): Promise<RemoteResult<McpProbeResult>> => ({ ok: true, value: success }))
  const host: ConnectorsHost = { watch, restart, probe: probeCall }
  const logger = { warn: vi.fn() }
  const controller = new ConnectorsCardController({ scope: form.scope, host, logger })
  const snapshot = () => controller.inject().hooks.connectors.getSnapshot()
  return { controller, form, host, watch, restart, probeCall, logger, source, snapshot }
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
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
  })

  it('marks a stream that ends without an abort as failed and ignores one that ends after disposal', async () => {
    const ended = fixture()
    try {
      ended.source.end()
      await vi.waitFor(() => { expect(ended.snapshot().streamFailed).toBe(true) })
    } finally { ended.controller.dispose() }

    const disposed = fixture()
    try {
      disposed.controller.dispose()
      disposed.source.end()
      await Promise.resolve()
      expect(disposed.snapshot().streamFailed).toBe(false)
    } finally { disposed.controller.dispose() }
  })

  it('ignores a frame and an error that arrive after disposal', async () => {
    const framed = fixture()
    try {
      framed.controller.dispose()
      framed.source.push([view('alpha', connected)])
      await Promise.resolve()
      expect(framed.snapshot().rows).toEqual([])
    } finally { framed.controller.dispose() }

    const failed = fixture()
    try {
      failed.controller.dispose()
      failed.source.fail(new Error('late'))
      await Promise.resolve()
      expect(failed.snapshot().streamFailed).toBe(false)
      expect(failed.logger.warn).not.toHaveBeenCalled()
    } finally { failed.controller.dispose() }
  })

  it('records an action failure without a message and leaves the previous stream state alone', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    try {
      b.restart.mockRejectedValueOnce('')
      await b.controller.inject().restart('alpha')
      expect(b.snapshot().error).toEqual({ kind: 'action' })
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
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
    } finally { b.controller.dispose() }
  })

  it('cancels an in-flight probe on disposal and drops its outcome', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<McpProbeResult>>()
    b.probeCall.mockImplementationOnce(async () => pending.promise)
    const running = b.controller.inject().probe('alpha')
    b.controller.dispose()
    pending.resolve({ ok: true, value: success })
    await running
    expect(b.snapshot().rows[0]?.probe).toBeUndefined()
    expect(b.snapshot().rows[0]?.busy).toBe('probe')
    b.controller.dispose()
    expect(b.form.listenerCount()).toBe(0)
  })

  it('drops a probe result that resolves after its signal aborted', async () => {
    const b = fixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const pending = Promise.withResolvers<RemoteResult<McpProbeResult>>()
    b.probeCall.mockImplementationOnce(async (_name, signal) => {
      b.controller.dispose()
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
        b.controller.dispose()
        throw new Error('late')
      })
      await b.controller.inject().probe('alpha')
      expect(b.snapshot().error).toBeUndefined()
    } finally { b.controller.dispose() }
  })

  it('has a host half that contributes nothing', () => {
    expect(applyHost).toBeTypeOf('function')
    applyHost()
  })
})
