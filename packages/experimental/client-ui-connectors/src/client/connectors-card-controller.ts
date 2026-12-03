/** Browser state and actions for the MCP connectors card. */
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { McpProbeResult } from '@deepseek-ai/dsh-mcp-client/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { McpOAuthSignInRequest, McpOAuthStart, McpOAuthStatus, McpOAuthTokenEndpointAuthMethod } from '@deepseek-ai/dsh-mcp-oauth/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFormPathOp, SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  CATALOG_CATEGORIES, CONNECTOR_CATALOG, CONNECTOR_CATALOG_BY_ID, RECOMMENDED_ENTRIES,
  catalogEntry, catalogKey, catalogKeySecret, catalogKeyTemplate, catalogNoneServer,
  type CatalogAuthKind, type CatalogCategoryId, type CatalogEntry, type CatalogKeySpec,
} from './catalog.ts'

/** One server transport the manager accepts. */
export type ConnectorsTransport = 'stdio' | 'streamable-http'

/** One server entry as the MCP manager settings document stores it. */
export interface ConnectorsServerSettings {
  /** Which transport the instance uses. */
  readonly transport?: ConnectorsTransport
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

/** Credential storage calls the card makes for key-authenticated catalog entries. */
export interface ConnectorsCredentials {
  /**
   * Store one secret under a reference; no read path returns the value.
   * @param ref - credential reference name.
   * @param value - non-empty secret.
   */
  set(ref: string, value: string): Promise<RemoteResult<void>>
}

/** OAuth sign-in calls the catalog makes for OAuth-authenticated entries. */
export interface ConnectorsOAuth {
  /**
   * Start or resume sign-in for one connector.
   * @param request - connector identity and flow.
   * @returns how the attempt proceeds.
   */
  signIn(request: McpOAuthSignInRequest): Promise<McpOAuthStart>
  /**
   * Read the attempt's current state while the card polls.
   * @param id - connector id.
   * @returns the attempt state.
   */
  status(id: string): Promise<McpOAuthStatus>
  /**
   * Stop a pending attempt without touching a stored grant.
   * @param id - connector id.
   */
  cancel(id: string): Promise<void>
  /**
   * Withdraw one signed-in connector and delete its grant.
   * @param id - connector id.
   */
  signOut(id: string): Promise<void>
}

/** Everything the controller needs from its plugin context. */
export interface ConnectorsControllerOptions {
  /** Host-backed configuration form for the manager's entry. */
  readonly scope: SettingsFormScope<ConnectorsSettings>
  /** Manager Remote calls. */
  readonly host: ConnectorsHost
  /** Credential storage behind the catalog's key connectors. */
  readonly credentials: ConnectorsCredentials
  /** OAuth sign-in behind the catalog's OAuth connectors, when that package is mounted. */
  readonly oauth?: ConnectorsOAuth
  /** Optional diagnostic sink. */
  readonly logger?: ConnectorsLogger
}

/** One refused or failed card action. */
export type ConnectorsError =
  | { readonly kind: 'write' }
  | { readonly kind: 'action'; readonly message?: string }

/** Catalog filter: one category or every entry. */
export type ConnectorsCatalogFilter = 'all' | CatalogCategoryId

/** One catalog entry as the panel renders it. */
export interface CatalogTile {
  /** Catalog id, also the configured server name. */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** One-line description. */
  readonly about: string
  /** Catalog category. */
  readonly category: CatalogCategoryId
  /** How the connector signs in. */
  readonly auth: CatalogAuthKind
  /** Page where the reader registers a private OAuth application, when required. */
  readonly setupUrl?: string
  /** Whether a configured or registered server already exists for this catalog id. */
  readonly configured: boolean
  /** Whether OAuth owns this runtime registration instead of a settings entry. */
  readonly oauthManaged: boolean
  /** Whether the manager reports a healthy connection; configuration alone is not enough. */
  readonly connected: boolean
  /** Current manager status for a configured server. */
  readonly status?: McpManagedServerStatus
}

/** Why an OAuth prompt is showing an error. */
export type OAuthErrorKind = 'rejected' | 'temporary' | 'expired' | 'cancel-failed'

/** One localized OAuth failure with an optional Host diagnostic. */
export interface OAuthErrorState {
  /** Failure category that selects localized copy. */
  readonly kind: OAuthErrorKind
  /** Host or transport diagnostic, when one was reported. */
  readonly message?: string
}

/** Facts every OAuth phase shares. */
export interface OAuthPromptBase {
  /** Catalog id being connected. */
  readonly id: string
  /** Display name for the prompt heading. */
  readonly name: string
  /** Client-id draft for a server that refuses automatic registration. */
  readonly clientId: string
  /** Client-secret draft for a confidential manually registered client. */
  readonly clientSecret: string
  /** Provider page for registering a private OAuth application. */
  readonly setupUrl?: string
  /** Loopback callback URI the reader must register, when the provider requires it. */
  readonly redirectUri?: string
  /** Token endpoint authentication method the provider requires. */
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod
  /** Whether a start request is in flight. */
  readonly saving: boolean
}

/** One OAuth attempt the panel renders, discriminated by its phase. */
export type OAuthPrompt = OAuthPromptBase & (
  | { readonly phase: 'starting' }
  | { readonly phase: 'browser'; readonly url: string }
  | {
    readonly phase: 'device'
    readonly userCode: string
    readonly verificationUri: string
    /** Seconds between device-flow polls. */
    readonly interval: number
    /** Epoch milliseconds after which the device code stops being accepted. */
    readonly expiresAt: number
  }
  | { readonly phase: 'needs-client' }
  | { readonly phase: 'unsupported'; readonly message: string }
  | { readonly phase: 'error'; readonly error: OAuthErrorState }
  | { readonly phase: 'cancelling' }
)

/** One rendered category section. */
export interface CatalogSection {
  /** Category this section lists. */
  readonly category: CatalogCategoryId
  /** Tiles currently visible in the section. */
  readonly tiles: readonly CatalogTile[]
  /** Whether the section shows every entry. */
  readonly expanded: boolean
  /** Entries hidden behind the show-all action. */
  readonly hidden: number
}

/** Key prompt for one key-authenticated connector. */
export interface CatalogKeyState {
  /** Catalog id being connected. */
  readonly id: string
  /** Display name for the prompt heading. */
  readonly name: string
  /** Current key draft. */
  readonly value: string
  /** Whether a save is in flight. */
  readonly saving: boolean
  /** Whether the draft was refused as empty. */
  readonly invalid: boolean
  /** Whether the key or the server write failed. */
  readonly failed: boolean
  /** Page where the reader obtains a key. */
  readonly helpUrl?: string
}

/** Catalog snapshot the panel renders. */
export interface CatalogState {
  /** Current search text. */
  readonly query: string
  /** Selected category or `all`. */
  readonly filter: ConnectorsCatalogFilter
  /** Recommended entries on the root view. */
  readonly recommended: readonly CatalogTile[]
  /** Visible category sections. */
  readonly sections: readonly CatalogSection[]
  /** Open key prompt, when one is shown. */
  readonly key?: CatalogKeyState
  /** Open OAuth prompt, when one is shown. */
  readonly oauth?: OAuthPrompt
  /** Whether the OAuth sign-in package is mounted. */
  readonly oauthAvailable: boolean
}

/** Draft of one server the reader is adding. */
export interface ConnectorsDraft {
  /** Server name, unique among configured and registered servers. */
  readonly name: string
  /** Selected transport. */
  readonly transport: ConnectorsTransport
  /** stdio: executable used to start the server. */
  readonly command: string
  /** stdio: arguments, one per line. */
  readonly args: string
  /** stdio: `KEY=VALUE` environment lines; values may use credential templates. */
  readonly env: string
  /** stdio: working directory for the child process. */
  readonly cwd: string
  /** streamable-http: MCP endpoint URL. */
  readonly url: string
  /** streamable-http: `Name: value` header lines; values may use credential templates. */
  readonly headers: string
}

/** Field whose draft value the reader edits. */
export type ConnectorsDraftField = keyof ConnectorsDraft

/** Why the draft cannot be saved. */
export type ConnectorsDraftError =
  | 'name'
  | 'nameTaken'
  | 'command'
  | 'url'
  | 'urlInvalid'
  | 'env'
  | 'headers'

/** The add form as the card renders it. */
export interface ConnectorsAddState {
  /** Whether the add form is open. */
  readonly open: boolean
  /** Current draft values. */
  readonly draft: ConnectorsDraft
  /** Why the last save attempt was refused, when it was. */
  readonly invalid?: ConnectorsDraftError
  /** Whether a save is in flight. */
  readonly saving: boolean
}

/** One managed server as the card renders it. */
export interface ConnectorsRow {
  /** Server name, also the tool namespace. */
  readonly name: string
  /** Whether a plugin contributes the entry instead of the settings document. */
  readonly registered: boolean
  /** Whether the base composition supplies the entry; inherited servers cannot be deleted. */
  readonly inherited: boolean
  /** Whether the user layer alone supplies the entry; only these can be deleted. */
  readonly deletable: boolean
  /** Whether the entry asks for a running instance. */
  readonly enabled: boolean
  /** Transport from the entry, absent for plugin-contributed servers. */
  readonly transport?: ConnectorsTransport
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
  /** The add form's state. */
  readonly add: ConnectorsAddState
  /** The connector catalog and its filters. */
  readonly catalog: CatalogState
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
  /** Open an empty add form. */
  readonly openAdd: () => void
  /** Close the add form and drop its draft. */
  readonly cancelAdd: () => void
  /**
   * Replace one draft value.
   * @param field - draft field to replace.
   * @param value - new text.
   */
  readonly editDraft: (field: ConnectorsDraftField, value: string) => void
  /** Validate the draft and write the new server entry. */
  readonly saveAdd: () => Promise<void>
  /**
   * Delete one user-layer server entry.
   * @param name - configured server name.
   */
  readonly remove: (name: string) => Promise<void>
  /**
   * Replace the catalog search text.
   * @param query - new search text.
   */
  readonly setCatalogQuery: (query: string) => void
  /**
   * Select one catalog category or `all`.
   * @param filter - category id or `all`.
   */
  readonly setCatalogFilter: (filter: ConnectorsCatalogFilter) => void
  /**
   * Toggle one category between its preview and full list.
   * @param category - catalog category.
   */
  readonly expandCatalog: (category: CatalogCategoryId) => void
  /**
   * Connect a no-sign-in catalog entry.
   * @param id - catalog id.
   */
  readonly connect: (id: string) => Promise<void>
  /**
   * Open the key prompt for one key-authenticated entry.
   * @param id - catalog id.
   */
  readonly requestKey: (id: string) => void
  /**
   * Replace the key draft.
   * @param value - new draft text.
   */
  readonly editCatalogKey: (value: string) => void
  /** Close the key prompt and drop its draft. */
  readonly cancelCatalogKey: () => void
  /** Store the key and write the connector entry. */
  readonly saveCatalogKey: () => Promise<void>
  /**
   * Start or resume OAuth sign-in for one connector.
   * @param id - catalog id.
   * @param clientId - reader-supplied client id for a server without dynamic registration.
   * @param clientSecret - reader-supplied secret for a confidential manually registered client.
   * @returns the full Host start result, or undefined when no request was made.
   */
  readonly startOAuth: (id: string, clientId?: string, clientSecret?: string) => Promise<McpOAuthStart | undefined>
  /**
   * Replace the client-id draft for a server without dynamic registration.
   * @param value - new draft text.
   */
  readonly editOAuthClientId: (value: string) => void
  /**
   * Replace the client-secret draft for a confidential manually registered client.
   * @param value - new draft text.
   */
  readonly editOAuthClientSecret: (value: string) => void
  /**
   * Cancel the current OAuth attempt and wait for the Host to acknowledge it.
   * A failed cancellation remains visible for retry.
   */
  readonly cancelOAuth: () => Promise<void>
  /**
   * Withdraw one OAuth-owned runtime connector and delete its grant.
   * Settings-configured entries are ignored.
   * @param id - catalog id.
   */
  readonly disconnectOAuth: (id: string) => Promise<void>
  /** Open the custom-server add form. */
  readonly custom: () => void
}

/** Server-name grammar the manager accepts for a configured entry. */
const NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u
/** Endpoint grammar accepted for a streamable-http entry. */
const URL_PATTERN = /^https?:\/\/\S+$/u

/** An empty add draft. */
const EMPTY_DRAFT: ConnectorsDraft = {
  name: '', transport: 'stdio', command: '', args: '', env: '', cwd: '', url: '', headers: '',
}

/** Diagnostic text of an arbitrary thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}
function linesOf(text: string): string[] {
  return text.split(/\r?\n/gu).map(line => line.trim()).filter(line => line !== '')
}

/**
 * Parse `KEY=VALUE` or `Name: value` lines.
 * @param text - textarea contents.
 * @param separator - the character separating each key from its value.
 * @returns the pairs, or undefined when a line has no separator or no key.
 */
function pairsOf(text: string, separator: '=' | ':'): Record<string, string> | undefined {
  const pairs: Record<string, string> = {}
  for (const line of linesOf(text)) {
    const index = line.indexOf(separator)
    const key = index < 0 ? '' : line.slice(0, index).trim()
    if (index < 0 || key === '' || /\s/u.test(key)) return undefined
    pairs[key] = line.slice(index + 1).trim()
  }
  return pairs
}

/** Read one composition layer's server map without trusting its runtime value. */
function serversOf(value: unknown): Readonly<Record<string, ConnectorsServerSettings>> {
  if (typeof value !== 'object' || value === null) return {}
  const servers = (value as { servers?: unknown }).servers
  if (typeof servers !== 'object' || servers === null) return {}
  const result: Record<string, ConnectorsServerSettings> = {}
  for (const [name, entry] of Object.entries(servers)) {
    if (typeof entry === 'object' && entry !== null) result[name] = entry as ConnectorsServerSettings
  }
  return result
}

/** Project one settings entry and live status into a row. */
function rowOf(
  name: string,
  entry: ConnectorsServerSettings | undefined,
  layers: { readonly inherited: boolean; readonly deletable: boolean },
  status: McpManagedServerStatus | undefined,
  busy: 'restart' | 'probe' | undefined,
  probe: McpProbeResult | undefined,
): ConnectorsRow {
  return {
    name,
    registered: entry === undefined,
    inherited: layers.inherited,
    deletable: layers.deletable,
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

/**
 * Build the server entry one catalog connection writes.
 * @param entry - catalog entry.
 * @param key - key placement of a key-authenticated entry.
 * @param template - credential reference the manager resolves at request time.
 * @returns the manager server entry.
 */
export function catalogServerValue(entry: CatalogEntry, key: CatalogKeySpec, template: string): ConnectorsServerSettings {
  const headers = entry.headers ?? {}
  if (key.location === 'query') {
    const separator = entry.url.includes('?') ? '&' : '?'
    return {
      transport: 'streamable-http',
      url: `${entry.url}${separator}${encodeURIComponent(key.name)}=${template}`,
      ...Object.keys(headers).length === 0 ? {} : { headers },
    }
  }
  return {
    transport: 'streamable-http',
    url: entry.url,
    headers: { ...headers, [key.name]: `${key.prefix ?? ''}${template}` },
  }
}

/** Card state, the server-state stream, and the settings writes over one entry. */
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
  private draft: ConnectorsDraft = EMPTY_DRAFT
  private draftError: ConnectorsDraftError | undefined
  private addOpen = false
  private savingAdd = false
  private catalogQuery = ''
  private catalogFilter: ConnectorsCatalogFilter = 'all'
  private readonly catalogExpanded = new Set<CatalogCategoryId>()
  private catalogKey: CatalogKeyState | undefined
  private oauthPrompt: OAuthPrompt | undefined
  private oauthGeneration = 0
  private oauthTimer: ReturnType<typeof setTimeout> | undefined
  private oauthPollInFlight = false
  private disposed = false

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
    const entries = serversOf(snapshot.value)
    const base = serversOf(snapshot.base)
    const user = serversOf(snapshot.user)
    const names = [...new Set([...Object.keys(entries), ...this.statuses.keys()])].sort()
    return {
      available: snapshot.status === 'ready',
      writable: snapshot.status === 'ready' && snapshot.writable,
      rows: names.map(name => rowOf(
        name,
        entries[name],
        {
          inherited: Object.hasOwn(base, name),
          deletable: Object.hasOwn(user, name) && !Object.hasOwn(base, name),
        },
        this.statuses.get(name),
        this.busy.get(name),
        this.probes.get(name),
      )),
      add: {
        open: this.addOpen,
        draft: this.draft,
        saving: this.savingAdd,
        ...this.draftError === undefined ? {} : { invalid: this.draftError },
      },
      catalog: this.catalogProjection(entries),
      streamFailed: this.watchFailed,
      ...this.error === undefined ? {} : { error: this.error },
    }
  }

  private fail(error: ConnectorsError): void {
    this.error = error
    this.publish()
  }

  private catalogProjection(entries: Readonly<Record<string, ConnectorsServerSettings>>): CatalogState {
    const query = this.catalogQuery.trim().toLowerCase()
    const tileOf = (entry: CatalogEntry): CatalogTile => {
      const status = this.statuses.get(entry.id)
      const configured = Object.hasOwn(entries, entry.id)
      return {
        id: entry.id,
        name: entry.name,
        about: entry.about,
        category: entry.category,
        auth: entry.auth,
        ...entry.setupUrl === undefined ? {} : { setupUrl: entry.setupUrl },
        configured: configured || status !== undefined,
        oauthManaged: entry.auth === 'oauth' && !configured && status !== undefined,
        connected: status?.state === 'connected',
        ...status === undefined ? {} : { status },
      }
    }
    const matches = CONNECTOR_CATALOG.filter(entry => query === ''
      || `${entry.name} ${entry.about} ${entry.id}`.toLowerCase().includes(query))
    const visible = matches.filter(entry => this.catalogFilter === 'all' || entry.category === this.catalogFilter)
    const recommended = query === '' && this.catalogFilter === 'all'
      ? RECOMMENDED_ENTRIES.map(tileOf)
      : []
    const sections = CATALOG_CATEGORIES.flatMap((category): CatalogSection[] => {
      const tiles = visible.filter(entry => entry.category === category)
      if (tiles.length === 0) return []
      const expanded = this.catalogFilter === category || this.catalogExpanded.has(category)
      const shown = expanded ? tiles : tiles.slice(0, 3)
      return [{
        category, expanded, hidden: expanded ? 0 : Math.max(0, tiles.length - 3), tiles: shown.map(tileOf),
      }]
    })
    return {
      query: this.catalogQuery,
      filter: this.catalogFilter,
      recommended,
      sections,
      oauthAvailable: this.options.oauth !== undefined,
      ...this.catalogKey === undefined ? {} : { key: this.catalogKey },
      ...this.oauthPrompt === undefined ? {} : { oauth: this.oauthPrompt },
    }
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
      openAdd: () => { this.openAdd() },
      cancelAdd: () => { this.cancelAdd() },
      editDraft: (field, value) => { this.editDraft(field, value) },
      saveAdd: async () => { await this.saveAdd() },
      remove: async (name) => { await this.remove(name) },
      setCatalogQuery: (query) => { this.setCatalogQuery(query) },
      setCatalogFilter: (filter) => { this.setCatalogFilter(filter) },
      expandCatalog: (category) => { this.expandCatalog(category) },
      connect: async (id) => { await this.connect(id) },
      requestKey: (id) => { this.requestKey(id) },
      editCatalogKey: (value) => { this.editCatalogKey(value) },
      cancelCatalogKey: () => { this.cancelCatalogKey() },
      saveCatalogKey: async () => { await this.saveCatalogKey() },
      startOAuth: async (id, clientId, clientSecret) => await this.startOAuth(id, clientId, clientSecret),
      editOAuthClientId: (value) => { this.editOAuthClientId(value) },
      editOAuthClientSecret: (value) => { this.editOAuthClientSecret(value) },
      cancelOAuth: async () => { await this.cancelOAuth() },
      disconnectOAuth: async (id) => { await this.disconnectOAuth(id) },
      custom: () => { this.openAdd() },
    }
  }

  /** Open an empty add form when the document accepts writes. */
  openAdd(): void {
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    this.addOpen = true
    this.draft = EMPTY_DRAFT
    this.draftError = undefined
    this.error = undefined
    this.publish()
  }

  /** Close the add form and drop its draft. */
  cancelAdd(): void {
    this.addOpen = false
    this.draft = EMPTY_DRAFT
    this.draftError = undefined
    this.publish()
  }

  /**
   * Replace one draft value and clear the previous validation refusal.
   * @param field - draft field to replace.
   * @param value - new text.
   */
  editDraft(field: ConnectorsDraftField, value: string): void {
    this.draft = { ...this.draft, [field]: value }
    this.draftError = undefined
    this.publish()
  }

  /**
   * Validate the draft and write the new server entry.
   * A refusal keeps the form open with the draft and a validation reason;
   * a failed write reports itself and relies on the Host's recovery read.
   */
  async saveAdd(): Promise<void> {
    if (!this.addOpen || this.savingAdd) return
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    const entry = this.validDraft(snapshot)
    if (entry === undefined) return
    this.savingAdd = true
    this.error = undefined
    this.publish()
    const ops: readonly SettingsFormPathOp[] = [{ op: 'set', path: ['servers', this.draft.name.trim()], value: entry }]
    try {
      if (await this.options.scope.mutate(ops, snapshot.revision)) {
        this.addOpen = false
        this.draft = EMPTY_DRAFT
        this.draftError = undefined
      } else {
        this.fail({ kind: 'write' })
      }
    } catch (_error) {
      this.fail({ kind: 'write' })
    } finally {
      this.savingAdd = false
      this.publish()
    }
  }

  /**
   * Delete one user-layer server entry.
   * Inherited entries and plugin-registered servers are ignored.
   * @param name - configured server name.
   */
  async remove(name: string): Promise<void> {
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    if (!Object.hasOwn(serversOf(snapshot.user), name) || Object.hasOwn(serversOf(snapshot.base), name)) return
    this.error = undefined
    this.publish()
    const ops: readonly SettingsFormPathOp[] = [{ op: 'unset', path: ['servers', name] }]
    try {
      if (!await this.options.scope.mutate(ops, snapshot.revision)) this.fail({ kind: 'write' })
    } catch (_error) {
      this.fail({ kind: 'write' })
    }
  }

  /**
   * Replace the catalog search text.
   * @param query - new search text.
   */
  setCatalogQuery(query: string): void {
    this.catalogQuery = query
    this.publish()
  }

  /**
   * Select one catalog category or `all`.
   * @param filter - category id or `all`.
   */
  setCatalogFilter(filter: ConnectorsCatalogFilter): void {
    this.catalogFilter = filter
    this.publish()
  }

  /**
   * Toggle one category between its preview and full list.
   * @param category - catalog category.
   */
  expandCatalog(category: CatalogCategoryId): void {
    if (this.catalogExpanded.has(category)) this.catalogExpanded.delete(category)
    else this.catalogExpanded.add(category)
    this.publish()
  }

  /**
   * Connect a no-sign-in catalog entry.
   * @param id - catalog id.
   */
  async connect(id: string): Promise<void> {
    const entry = CONNECTOR_CATALOG_BY_ID.get(id)
    if (entry === undefined || entry.auth !== 'none') return
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    if (Object.hasOwn(serversOf(snapshot.value), id)) return
    this.error = undefined
    this.publish()
    const value = catalogNoneServer(entry)
    try {
      if (!await this.options.scope.mutate([{ op: 'set', path: ['servers', id], value }], snapshot.revision)) {
        this.fail({ kind: 'write' })
      }
    } catch (_error) {
      this.fail({ kind: 'write' })
    }
  }

  /**
   * Open the key prompt for one key-authenticated entry.
   * @param id - catalog id.
   */
  requestKey(id: string): void {
    const entry = CONNECTOR_CATALOG_BY_ID.get(id)
    if (entry === undefined || entry.auth !== 'key') return
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    if (Object.hasOwn(serversOf(snapshot.value), id)) return
    this.error = undefined
    this.catalogKey = {
      id: entry.id,
      name: entry.name,
      value: '',
      saving: false,
      invalid: false,
      failed: false,
      helpUrl: catalogKey(entry).helpUrl,
    }
    this.publish()
  }

  /**
   * Replace the key draft.
   * @param value - new draft text.
   */
  editCatalogKey(value: string): void {
    if (this.catalogKey === undefined) return
    this.catalogKey = { ...this.catalogKey, value, invalid: false, failed: false }
    this.publish()
  }

  /** Close the key prompt and drop its draft. */
  cancelCatalogKey(): void {
    this.catalogKey = undefined
    this.publish()
  }

  /** Store the key, then write the connector entry through the settings form. */
  async saveCatalogKey(): Promise<void> {
    const key = this.catalogKey
    if (key === undefined || key.saving) return
    const entry = catalogEntry(key.id)
    const keySpec = catalogKey(entry)
    const snapshot = this.options.scope.getSnapshot()
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    const value = key.value.trim()
    if (value === '') {
      this.catalogKey = { ...key, invalid: true }
      this.publish()
      return
    }
    this.catalogKey = { ...key, saving: true, invalid: false, failed: false }
    this.error = undefined
    this.publish()
    const reference = catalogKeySecret(entry.id)
    let stored = false
    try {
      const result = await this.options.credentials.set(reference, value)
      stored = result.ok
    } catch (_error) {
      stored = false
    }
    if (!stored) {
      this.catalogKey = { ...key, saving: false, failed: true }
      this.publish()
      return
    }
    const server = catalogServerValue(entry, keySpec, catalogKeyTemplate(entry))
    try {
      if (await this.options.scope.mutate([{ op: 'set', path: ['servers', entry.id], value: server }], snapshot.revision)) {
        this.catalogKey = undefined
      } else {
        this.catalogKey = { ...key, saving: false, failed: true }
        this.fail({ kind: 'write' })
      }
    } catch (_error) {
      this.catalogKey = { ...key, saving: false, failed: true }
      this.fail({ kind: 'write' })
    } finally {
      this.publish()
    }
  }

  /**
   * Start or resume OAuth sign-in for one connector.
   * A different open attempt is cancelled and acknowledged by the Host before this start;
   * a failed cancellation keeps that attempt visible and makes no new request.
   * @param id - catalog id.
   * @param clientId - reader-supplied client id for a server without dynamic registration.
   * @param clientSecret - reader-supplied secret for a confidential manually registered client.
   * @returns the full Host start result, or undefined when no current request was made.
   */
  async startOAuth(id: string, clientId?: string, clientSecret?: string): Promise<McpOAuthStart | undefined> {
    const entry = CONNECTOR_CATALOG_BY_ID.get(id)
    if (entry === undefined || entry.auth !== 'oauth' || this.options.oauth === undefined || this.disposed) return undefined
    if (this.oauthPrompt?.saving === true || this.oauthPrompt?.phase === 'cancelling') return undefined
    if (this.oauthPrompt !== undefined && this.oauthPrompt.id !== id) {
      if (!await this.cancelOAuthAttempt()) return undefined
    }
    const previous = this.oauthPrompt?.id === id ? this.oauthPrompt : undefined
    const generation = ++this.oauthGeneration
    const base: OAuthPromptBase = {
      id,
      name: entry.name,
      clientId: clientId ?? previous?.clientId ?? '',
      clientSecret: clientSecret ?? previous?.clientSecret ?? '',
      ...entry.setupUrl === undefined ? {} : { setupUrl: entry.setupUrl },
      saving: true,
    }
    this.oauthPrompt = { ...base, phase: 'starting' }
    this.stopOAuthPoll()
    this.publish()
    try {
      const start = await this.options.oauth.signIn({
        id,
        name: entry.name,
        url: entry.url,
        ...entry.scopes === undefined ? {} : { scopes: entry.scopes },
        ...base.clientId === '' ? {} : { clientId: base.clientId },
        ...base.clientSecret === '' ? {} : { clientSecret: base.clientSecret },
        ...entry.oauthFlow === 'device' ? { device: true } : {},
      })
      return this.applyOAuthStart(entry, base, start, generation)
    } catch (error) {
      /* v8 ignore next -- a newer attempt owns the prompt before this rejection lands. */
      if (!this.isCurrentOAuth(id, generation)) return undefined
      const message = messageOf(error)
      this.oauthPrompt = {
        ...base, phase: 'error', saving: false,
        error: { kind: 'temporary', ...message === '' ? {} : { message } },
      }
      this.publish()
      return undefined
    }
  }

  /** Publish one current Host start result and arm polling for a pending attempt. */
  private applyOAuthStart(
    entry: CatalogEntry,
    base: OAuthPromptBase,
    start: McpOAuthStart,
    generation: number,
  ): McpOAuthStart | undefined {
    if (!this.isCurrentOAuth(entry.id, generation)) return undefined
    switch (start.kind) {
      case 'connected':
        this.oauthPrompt = undefined
        this.stopOAuthPoll()
        this.publish()
        return start
      case 'browser':
        this.oauthPrompt = { ...base, phase: 'browser', saving: false, url: start.url }
        this.startOAuthPoll(entry.id, generation)
        this.publish()
        return start
      case 'device':
        this.oauthPrompt = {
          ...base, phase: 'device', saving: false,
          userCode: start.userCode, verificationUri: start.verificationUri,
          interval: start.interval, expiresAt: start.expiresAt,
        }
        this.startOAuthPoll(entry.id, generation, Math.max(1, start.interval) * 1_000)
        this.publish()
        return start
      case 'needs-client':
        this.oauthPrompt = {
          ...base, phase: 'needs-client', saving: false,
          ...start.redirectUri === undefined ? {} : { redirectUri: start.redirectUri },
          ...start.tokenEndpointAuthMethod === undefined ? {} : { tokenEndpointAuthMethod: start.tokenEndpointAuthMethod },
        }
        this.publish()
        return start
      case 'unsupported':
        this.oauthPrompt = { ...base, phase: 'unsupported', saving: false, message: start.message }
        this.publish()
        return start
      case 'rejected':
        this.oauthPrompt = {
          ...base, phase: 'error', saving: false,
          error: { kind: 'rejected', message: start.message },
        }
        this.publish()
        return start
    }
  }

  /**
   * Replace the client-id draft for a server without dynamic registration.
   * @param value - new draft text.
   */
  editOAuthClientId(value: string): void {
    if (this.oauthPrompt === undefined) return
    this.oauthPrompt = { ...this.oauthPrompt, clientId: value }
    this.publish()
  }

  /**
   * Replace the client-secret draft for a confidential manually registered client.
   * @param value - new draft text.
   */
  editOAuthClientSecret(value: string): void {
    if (this.oauthPrompt === undefined) return
    this.oauthPrompt = { ...this.oauthPrompt, clientSecret: value }
    this.publish()
  }

  /** Cancel the current OAuth attempt, wait for the Host, and retain a visible failure. */
  async cancelOAuth(): Promise<void> {
    await this.cancelOAuthAttempt()
  }

  /** Cancel one current attempt and report whether the Host acknowledged it. */
  private async cancelOAuthAttempt(): Promise<boolean> {
    const prompt = this.oauthPrompt
    if (prompt === undefined || prompt.phase === 'cancelling' || this.options.oauth === undefined || this.disposed) return false
    const generation = ++this.oauthGeneration
    this.stopOAuthPoll()
    this.oauthPrompt = { ...prompt, phase: 'cancelling', saving: false }
    this.publish()
    try {
      await this.options.oauth.cancel(prompt.id)
    } catch (error) {
      /* v8 ignore next -- a newer attempt owns the prompt before this refusal lands. */
      if (!this.isCurrentOAuth(prompt.id, generation)) return false
      const message = messageOf(error)
      this.oauthPrompt = {
        ...prompt, phase: 'error', saving: false,
        error: { kind: 'cancel-failed', ...message === '' ? {} : { message } },
      }
      this.publish()
      return false
    }
    /* v8 ignore next -- a newer attempt owns the prompt before this cancellation settles. */
    if (!this.isCurrentOAuth(prompt.id, generation)) return false
    this.oauthPrompt = undefined
    this.publish()
    return true
  }

  /**
   * Withdraw one OAuth-owned runtime connector and delete its grant.
   * Settings-configured entries are ignored because their settings entry owns the server.
   * @param id - catalog id.
   */
  async disconnectOAuth(id: string): Promise<void> {
    if (this.options.oauth === undefined || this.disposed) return
    if (Object.hasOwn(serversOf(this.options.scope.getSnapshot().value), id)) return
    if (this.oauthPrompt?.id === id) {
      ++this.oauthGeneration
      this.stopOAuthPoll()
      this.oauthPrompt = undefined
      this.publish()
    }
    try {
      await this.options.oauth.signOut(id)
    } catch (error) {
      this.fail({ kind: 'action', message: messageOf(error) })
    }
  }

  /** Whether one asynchronous OAuth result still belongs to the visible attempt. */
  private isCurrentOAuth(id: string, generation: number): boolean {
    return !this.disposed && generation === this.oauthGeneration && this.oauthPrompt?.id === id
  }

  /** Whether one attempt still needs status polling. */
  private canPollOAuth(id: string, generation: number): boolean {
    const phase = this.oauthPrompt?.phase
    return this.isCurrentOAuth(id, generation) && (phase === 'browser' || phase === 'device')
  }

  /** Arm one status poll after the previous call settles. */
  private startOAuthPoll(id: string, generation: number, delay = 1_000): void {
    this.stopOAuthPoll()
    this.scheduleOAuthPoll(id, generation, delay)
  }

  /** Schedule the next non-overlapping status poll. */
  private scheduleOAuthPoll(id: string, generation: number, delay: number): void {
    /* v8 ignore next -- the timer is cleared on disposal and on every newer generation. */
    if (!this.canPollOAuth(id, generation)) return
    this.oauthTimer = setTimeout(() => {
      this.oauthTimer = undefined
      /* v8 ignore next -- a poll settles before its own next timer, so the timer never overlaps one. */
      if (this.oauthPollInFlight) this.scheduleOAuthPoll(id, generation, delay)
      else void this.pollOAuth(id, generation, delay)
    }, delay)
  }

  /** Stop any OAuth polling timer. */
  private stopOAuthPoll(): void {
    if (this.oauthTimer === undefined) return
    clearTimeout(this.oauthTimer)
    this.oauthTimer = undefined
  }

  /** Poll the Host once, retain waiting state on temporary failures, and schedule the next read. */
  private async pollOAuth(id: string, generation: number, delay: number): Promise<void> {
    /* v8 ignore next -- a timer only arms while the OAuth package is mounted. */
    if (this.options.oauth === undefined || this.oauthPollInFlight || !this.canPollOAuth(id, generation)) return
    this.oauthPollInFlight = true
    let repeat = false
    try {
      const prompt = this.oauthPrompt
      if (prompt?.phase === 'device' && prompt.expiresAt <= Date.now()) {
        this.oauthPrompt = {
          ...prompt, phase: 'error', saving: false,
          error: { kind: 'expired' },
        }
        this.stopOAuthPoll()
        this.publish()
      } else {
        const status = await this.options.oauth.status(id)
        const current = this.oauthPrompt
        if (current === undefined || !this.canPollOAuth(id, generation)) return
        if (status.state === 'connected') {
          this.oauthPrompt = undefined
          this.stopOAuthPoll()
        } else if (status.state === 'error') {
          this.oauthPrompt = {
            ...current, phase: 'error', saving: false,
            error: { kind: 'temporary', message: status.message },
          }
          this.stopOAuthPoll()
        } else {
          repeat = true
        }
        this.publish()
      }
    } catch {
      repeat = this.canPollOAuth(id, generation)
    } finally {
      this.oauthPollInFlight = false
    }
    if (repeat) this.scheduleOAuthPoll(id, generation, delay)
  }

  /** Validate the draft into a server entry, recording the first refusal. */
  private validDraft(snapshot: ReturnType<SettingsFormScope<ConnectorsSettings>['getSnapshot']>): ConnectorsServerSettings | undefined {
    const name = this.draft.name.trim()
    const entries = serversOf(snapshot.value)
    if (!NAME_PATTERN.test(name)) { this.refuse('name'); return undefined }
    if (Object.hasOwn(entries, name) || this.statuses.has(name)) { this.refuse('nameTaken'); return undefined }
    if (this.draft.transport === 'streamable-http') {
      const url = this.draft.url.trim()
      if (url === '') { this.refuse('url'); return undefined }
      if (!URL_PATTERN.test(url)) { this.refuse('urlInvalid'); return undefined }
      const headers = pairsOf(this.draft.headers, ':')
      if (headers === undefined) { this.refuse('headers'); return undefined }
      return Object.keys(headers).length === 0 ? { transport: 'streamable-http', url } : { transport: 'streamable-http', url, headers }
    }
    const command = this.draft.command.trim()
    if (command === '') { this.refuse('command'); return undefined }
    const env = pairsOf(this.draft.env, '=')
    if (env === undefined) { this.refuse('env'); return undefined }
    const args = linesOf(this.draft.args)
    const cwd = this.draft.cwd.trim()
    return {
      transport: 'stdio',
      command,
      ...args.length === 0 ? {} : { args },
      ...Object.keys(env).length === 0 ? {} : { env },
      ...cwd === '' ? {} : { cwd },
    }
  }

  /** Record why the draft cannot be saved and republish it. */
  private refuse(error: ConnectorsDraftError): void {
    this.draftError = error
    this.publish()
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

  /** Stop reads, cancel an open OAuth attempt, and release the settings subscription. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    ++this.oauthGeneration
    this.stopOAuthPoll()
    const oauthId = this.oauthPrompt?.id
    this.oauthPrompt = undefined
    this.publish()
    this.streamAbort.abort()
    for (const abort of this.probeAborts) abort.abort()
    this.probeAborts.clear()
    this.unsubscribe()
    if (oauthId !== undefined && this.options.oauth !== undefined) {
      try {
        await this.options.oauth.cancel(oauthId)
      } catch (error) {
        this.options.logger?.warn(`connectors: OAuth cancellation failed during disposal: ${messageOf(error)}`)
      }
    }
  }
}
