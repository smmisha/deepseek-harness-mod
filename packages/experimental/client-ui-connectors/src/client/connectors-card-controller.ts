/** Browser state and actions for the MCP connectors card. */
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFormPathOp, SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives'

/** One server entry as the MCP manager settings document stores it. */
export interface ConnectorsServerSettings {
  /** Which transport the instance uses. */
  readonly transport?: 'stdio' | 'streamable-http'
  /** stdio: executable used to start the server. */
  readonly command?: string
  /** stdio: arguments passed without shell interpolation. */
  readonly args?: readonly string[]
  /** stdio: extra child environment; values may use credential templates. */
  readonly env?: Readonly<Record<string, string>>
  /** stdio: working directory for the child process. */
  readonly cwd?: string
  /** streamable-http: MCP endpoint URL. */
  readonly url?: string
  /** streamable-http: extra request headers; values may use credential templates. */
  readonly headers?: Readonly<Record<string, string>>
  /** Durable intent: whether the entry asks for a running instance. */
  readonly enabled?: boolean
}

/** The MCP manager settings document the card reads and writes. */
export interface ConnectorsSettings {
  /** Managed servers keyed by server name. */
  readonly servers?: Readonly<Record<string, ConnectorsServerSettings>>
}

/** One frame of the manager's server-state stream: the complete list after an update. */
export interface ConnectorsWatchFrame {
  /** The complete server list after this update. */
  readonly value: readonly McpManagedServerView[]
}

/** Host calls the card makes; the manager already owns them. */
export interface ConnectorsHost {
  /**
   * Stream the managed server list; each iteration yields the complete list.
   * @param signal - subscription lifetime.
   * @returns the current list, then the complete list after each change.
   */
  watch(signal: AbortSignal): AsyncIterable<readonly McpManagedServerView[]>
  /**
   * Rebuild one server from its current entry.
   * @param name - configured or registered server name.
   */
  restart(name: string): Promise<RemoteResult<void>>
  /**
   * Probe one server without touching its live instance.
   * @param name - configured or registered server name.
   * @param signal - caller cancellation.
   */
  probe(name: string, signal: AbortSignal): Promise<RemoteResult<McpProbeResult>>
}

/** Diagnostics sink for stream failures. */
export interface ConnectorsLogger {
  /**
   * Record one failed background read.
   * @param message - diagnostic text.
   */
  warn(message: string): void
}

/** Everything the controller needs from its plugin context. */
export interface ConnectorsControllerOptions {
  /** Host-backed configuration form for the manager's entry. */
  readonly scope: SettingsFormScope<ConnectorsSettings>
  /** Manager Remote calls. */
  readonly host: ConnectorsHost
  /** Optional diagnostic sink. */
  readonly logger?: ConnectorsLogger
}

/** One refused or failed card action. */
export type ConnectorsError =
  | { readonly kind: 'write' }
  | { readonly kind: 'action'; readonly message?: string }

/** One managed server as the card renders it. */
export interface ConnectorsRow {
  /** Server name, also the tool namespace. */
  readonly name: string
  /** Whether a plugin contributes the entry instead of the settings document. */
  readonly registered: boolean
  /** Whether the entry asks for a running instance. */
  readonly enabled: boolean
  /** Transport from the entry, absent for plugin-contributed servers. */
  readonly transport?: 'stdio' | 'streamable-http'
  /** stdio command from the entry. */
  readonly command?: string
  /** streamable-http URL from the entry. */
  readonly url?: string
  /** Environment variable names only; values never leave the Host. */
  readonly envKeys: readonly string[]
  /** Header names only; values never leave the Host. */
  readonly headerKeys: readonly string[]
  /** Current manager status, absent before the first frame. */
  readonly status?: McpManagedServerStatus
  /** In-flight row action. */
  readonly busy?: 'restart' | 'probe'
  /** Last probe outcome for this row. */
  readonly probe?: McpProbeResult
}

/** What the card renders. */
export interface ConnectorsState {
  /** Whether the manager's settings entry is served to this client. */
  readonly available: boolean
  /** Whether the Host document accepts writes. */
  readonly writable: boolean
  /** Managed servers in name order. */
  readonly rows: readonly ConnectorsRow[]
  /** The last refused or failed action. */
  readonly error?: ConnectorsError
  /** Whether the server-state stream failed. */
  readonly streamFailed: boolean
}

/** Registration-side face the card's slot entry injects. */
export interface ConnectorsCardInjected {
  /** Card snapshot bound by the renderer as useConnectors. */
  readonly hooks: { readonly connectors: SnapshotStore<ConnectorsState> }
  /**
   * Save the entry's enabled flag.
   * @param name - configured server name.
   * @param enabled - new durable intent.
   */
  readonly toggle: (name: string, enabled: boolean) => Promise<void>
  /**
   * Rebuild one server from its current entry.
   * @param name - configured or registered server name.
   */
  readonly restart: (name: string) => Promise<void>
  /**
   * Probe one server without changing it.
   * @param name - configured or registered server name.
   */
  readonly probe: (name: string) => Promise<void>
}

/** Diagnostic text of an arbitrary thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

/** Project one settings entry and live status into a row. */
function rowOf(
  name: string,
  entry: ConnectorsServerSettings | undefined,
  status: McpManagedServerStatus | undefined,
  busy: 'restart' | 'probe' | undefined,
  probe: McpProbeResult | undefined,
): ConnectorsRow {
  return {
    name,
    registered: entry === undefined,
    enabled: entry?.enabled ?? true,
    ...entry?.transport === undefined ? {} : { transport: entry.transport },
    ...entry?.command === undefined ? {} : { command: entry.command },
    ...entry?.url === undefined ? {} : { url: entry.url },
    envKeys: Object.keys(entry?.env ?? {}),
    headerKeys: Object.keys(entry?.headers ?? {}),
    ...status === undefined ? {} : { status },
    ...busy === undefined ? {} : { busy },
    ...probe === undefined ? {} : { probe },
  }
}

/** Card state, the server-state stream, and the enabled-flag writes over one settings entry. */
export class ConnectorsCardController {
  private readonly store: SnapshotStore<ConnectorsState>
  private readonly streamAbort = new AbortController()
  private readonly probeAborts = new Set<AbortController>()
  private readonly statuses = new Map<string, McpManagedServerStatus>()
  private readonly busy = new Map<string, 'restart' | 'probe'>()
  private readonly probes = new Map<string, McpProbeResult>()
  private readonly unsubscribe: () => void
  private watchFailed = false
  private error: ConnectorsError | undefined

  /** @param options - the manager's settings form, Remote calls, and diagnostics sink. */
  constructor(private readonly options: ConnectorsControllerOptions) {
    this.store = createSnapshotStore(this.projection())
    this.unsubscribe = options.scope.subscribe(() => { this.publish() })
    void this.consume(this.streamAbort.signal)
  }

  private async consume(signal: AbortSignal): Promise<void> {
    try {
      for await (const list of this.options.host.watch(signal)) {
        if (signal.aborted) return
        this.statuses.clear()
        for (const view of list) this.statuses.set(view.name, view.status)
        this.watchFailed = false
        this.publish()
      }
      if (!signal.aborted) this.failStream()
    } catch (error) {
      if (signal.aborted) return
      this.options.logger?.warn(`connectors: server state stream failed: ${messageOf(error)}`)
      this.failStream()
    }
  }

  private failStream(): void {
    this.watchFailed = true
    this.publish()
  }

  private publish(): void {
    this.store.set(this.projection())
  }

  private projection(): ConnectorsState {
    const snapshot = this.options.scope.getSnapshot()
    const entries = snapshot.value?.servers ?? {}
    const names = [...new Set([...Object.keys(entries), ...this.statuses.keys()])].sort()
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.status === 'ready' && snapshot.writable,
      rows: names.map(name => rowOf(name, entries[name], this.statuses.get(name), this.busy.get(name), this.probes.get(name))),
      streamFailed: this.watchFailed,
      ...this.error === undefined ? {} : { error: this.error },
    }
  }

  private fail(error: ConnectorsError): void {
    this.error = error
    this.publish()
  }

  private failAction(error: unknown): void {
    const message = messageOf(error)
    this.fail(message === '' ? { kind: 'action' } : { kind: 'action', message })
  }

  /**
   * Build the registration face for the card's slot entry.
   * @returns the card snapshot and its row actions.
   */
  inject(): ConnectorsCardInjected {
    return {
      hooks: { connectors: this.store },
      toggle: async (name, enabled) => { await this.toggle(name, enabled) },
      restart: async (name) => { await this.restart(name) },
      probe: async (name) => { await this.probe(name) },
    }
  }

  /**
   * Save one entry's enabled flag through the manager's settings document.
   * Registered servers, an unavailable form, and a read-only document are ignored.
   * @param name - configured server name.
   * @param enabled - new durable intent.
   */
  async toggle(name: string, enabled: boolean): Promise<void> {
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    if (snapshot.value?.servers?.[name] === undefined) return
    this.error = undefined
    this.publish()
    const ops: readonly SettingsFormPathOp[] = [{ op: 'set', path: ['servers', name, 'enabled'], value: enabled }]
    try {
      if (!await this.options.scope.mutate(ops, snapshot.revision)) this.fail({ kind: 'write' })
    } catch (_error) {
      this.fail({ kind: 'write' })
    }
  }

  /**
   * Rebuild one server from its current entry.
   * @param name - configured or registered server name.
   */
  async restart(name: string): Promise<void> {
    if (this.busy.has(name)) return
    this.error = undefined
    this.busy.set(name, 'restart')
    this.publish()
    try {
      const result = await this.options.host.restart(name)
      if (!result.ok) this.fail({ kind: 'action', message: result.error.message })
    } catch (error) {
      this.failAction(error)
    } finally {
      this.busy.delete(name)
      this.publish()
    }
  }

  /**
   * Probe one server without touching its live instance.
   * @param name - configured or registered server name.
   */
  async probe(name: string): Promise<void> {
    if (this.busy.has(name)) return
    const abort = new AbortController()
    this.probeAborts.add(abort)
    this.error = undefined
    this.busy.set(name, 'probe')
    this.publish()
    try {
      const result = await this.options.host.probe(name, abort.signal)
      if (abort.signal.aborted) return
      if (result.ok) this.probes.set(name, result.value)
      else this.fail({ kind: 'action', message: result.error.message })
    } catch (error) {
      if (!abort.signal.aborted) this.failAction(error)
    } finally {
      this.probeAborts.delete(abort)
      this.busy.delete(name)
      if (!abort.signal.aborted) this.publish()
    }
  }

  /** Stop the server-state stream, cancel probes in flight, and release the settings subscription. */
  dispose(): void {
    this.streamAbort.abort()
    for (const abort of this.probeAborts) abort.abort()
    this.probeAborts.clear()
    this.unsubscribe()
  }
}
