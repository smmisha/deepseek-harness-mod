/** Browser state and actions for the browser action permissions card. */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  BrowserActionKind, BrowserGrantKind, BrowserGrantOutcome, BrowserGrantRequest, BrowserGrantView,
} from '@deepseek-ai/dsh-browser-use-permissions/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { BrowserPermissionsRemote } from './browser-permissions-port.ts'

/** Concrete action kinds the form offers, in card display order; the Host owns the same vocabulary. */
export const ACTION_KINDS: readonly BrowserActionKind[] = ['page', 'upload', 'download', 'script']

/** Wildcard grant kind that allows every action. */
export const ALL_KINDS: BrowserGrantKind = '*'

/** Expiry terms the form offers, in display order. */
export const TERMS: readonly BrowserGrantTerm[] = ['hour', 'today', 'week', 'forever']

/** Card-local refusal code the component localizes instead of rendering it as a Host diagnostic. */
export const SITE_REQUIRED = 'siteRequired'

/** Card-local refusal code for a submission that selected no action kind. */
export const KINDS_REQUIRED = 'kindsRequired'

/** Whether the card has read the grant list yet. */
export type BrowserPermissionsPhase = 'loading' | 'ready' | 'unavailable'

/** One expiry term the add form requests. */
export type BrowserGrantTerm = 'hour' | 'today' | 'week' | 'forever'

/** The add form as the card renders it. */
export interface BrowserPermissionsDraft {
  /** `*`, a hostname, or `*.hostname`. */
  readonly site: string
  /** Selected action kinds, or `['*']` for every action. */
  readonly kinds: readonly BrowserGrantKind[]
  /** Selected expiry term. */
  readonly term: BrowserGrantTerm
  /** Whether an add attempt is in flight. */
  readonly saving: boolean
  /** Card-local refusal code or a Host diagnostic, absent before the first refusal. */
  readonly error?: string
}

/** Everything the card renders. */
export interface BrowserPermissionsState {
  /** Whether the grant list is being read, ready, or unavailable. */
  readonly phase: BrowserPermissionsPhase
  /** Last read grant list, in the Host's order. */
  readonly grants: readonly BrowserGrantView[]
  /** The add form. */
  readonly draft: BrowserPermissionsDraft
  /** Last failed read or revoke: a Host diagnostic, or an empty message for the generic fallback. */
  readonly error?: string
}

/** Diagnostics sink for background read failures. */
export interface BrowserPermissionsLogger {
  /**
   * Record one failed background read.
   * @param message - diagnostic text.
   */
  warn(message: string): void
}

/** Everything the controller needs from its plugin context. */
export interface BrowserPermissionsControllerOptions {
  /** Remote calls of the permission store. */
  readonly remote: BrowserPermissionsRemote
  /** Optional diagnostic sink. */
  readonly logger?: BrowserPermissionsLogger
  /** Clock override for deterministic expiry computation; defaults to `Date.now`. */
  readonly now?: () => number
}

/** Registration-side face the card's slot entry injects. */
export interface BrowserPermissionsCardInjected {
  /** Card snapshot bound by the renderer as useBrowserPermissions. */
  readonly hooks: { readonly browserPermissions: SnapshotStore<BrowserPermissionsState> }
  /** Re-read the grant list. */
  refresh(): Promise<void>
  /**
   * Replace the site draft.
   * @param value - new draft text.
   */
  editSite(value: string): void
  /**
   * Toggle one action kind of the draft.
   * @param kind - concrete action kind or the `*` wildcard.
   */
  toggleKind(kind: BrowserGrantKind): void
  /**
   * Select the draft's expiry term.
   * @param term - expiry term.
   */
  editTerm(term: BrowserGrantTerm): void
  /** Validate the draft and store the grant. */
  add(): Promise<void>
  /**
   * Delete one stored grant.
   * @param id - grant identity.
   */
  revoke(id: string): Promise<void>
  /** Clear the add form. */
  resetForm(): void
}

/** The empty add form: the shortest expiry and no site or action kind. */
const EMPTY_DRAFT: BrowserPermissionsDraft = { site: '', kinds: [], term: 'hour', saving: false }

/** Diagnostic text of an arbitrary thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

/** Build one draft, omitting an absent refusal under exactOptionalPropertyTypes. */
function draftOf(
  site: string,
  kinds: readonly BrowserGrantKind[],
  term: BrowserGrantTerm,
  saving: boolean,
  error?: string,
): BrowserPermissionsDraft {
  return { site, kinds, term, saving, ...error === undefined ? {} : { error } }
}

/** Epoch milliseconds of the next local midnight after `now`. */
function nextMidnight(now: number): number {
  const date = new Date(now)
  date.setHours(24, 0, 0, 0)
  return date.getTime()
}

/**
 * Compute the expiry instant one term requests.
 * @param term - selected term.
 * @param now - submission time in epoch milliseconds.
 * @returns the expiry instant, or undefined when the grant never expires.
 */
export function untilOf(term: BrowserGrantTerm, now: number): number | undefined {
  switch (term) {
    case 'hour': return now + 3_600_000
    case 'today': return nextMidnight(now)
    case 'week': return now + 7 * 86_400_000
    case 'forever': return undefined
  }
}

/**
 * Narrow a select value to an expiry term.
 * @param value - value of the selected option.
 * @returns the matching term; an unoffered value keeps `forever`.
 */
export function termOf(value: string): BrowserGrantTerm {
  switch (value) {
    case 'hour': return 'hour'
    case 'today': return 'today'
    case 'week': return 'week'
    default: return 'forever'
  }
}

/**
 * Toggle one form kind, keeping the concrete kinds in display order.
 * @param kinds - current selection.
 * @param kind - concrete action kind or the `*` wildcard.
 * @returns the next selection.
 */
function toggledKinds(kinds: readonly BrowserGrantKind[], kind: BrowserGrantKind): BrowserGrantKind[] {
  if (kind === ALL_KINDS) return kinds.includes(ALL_KINDS) ? [] : [ALL_KINDS]
  if (kinds.includes(ALL_KINDS)) return ACTION_KINDS.filter(candidate => candidate !== kind)
  const toggled = kinds.includes(kind) ? kinds.filter(candidate => candidate !== kind) : [...kinds, kind]
  return ACTION_KINDS.filter(candidate => toggled.includes(candidate))
}

/** Grant list, the add form, and the row actions of one browser permissions card. */
export class BrowserPermissionsController {
  private readonly store: SnapshotStore<BrowserPermissionsState>
  private readonly clock: () => number
  private phase: BrowserPermissionsPhase = 'loading'
  private grants: readonly BrowserGrantView[] = []
  private draft: BrowserPermissionsDraft = EMPTY_DRAFT
  private error: string | undefined
  private disposed = false

  /** @param options - the permission Remote calls, an optional diagnostics sink, and a clock. */
  constructor(private readonly options: BrowserPermissionsControllerOptions) {
    this.store = createSnapshotStore(this.projection())
    this.clock = options.now ?? Date.now
    void this.refresh()
  }

  /**
   * Build the registration face for the card's slot entry.
   * @returns the card snapshot and its actions.
   */
  inject(): BrowserPermissionsCardInjected {
    return {
      hooks: { browserPermissions: this.store },
      refresh: async () => { await this.refresh() },
      editSite: (value) => { this.editSite(value) },
      toggleKind: (kind) => { this.toggleKind(kind) },
      editTerm: (term) => { this.editTerm(term) },
      add: async () => { await this.add() },
      revoke: async (id) => { await this.revoke(id) },
      resetForm: () => { this.resetForm() },
    }
  }

  /**
   * Read the grant list.
   * A failed read marks the card unavailable; a successful one keeps the
   * open add form and replaces the listed grants.
   */
  async refresh(): Promise<void> {
    if (this.isDisposed()) return
    let result: RemoteResult<readonly BrowserGrantView[]>
    try {
      result = await this.options.remote.list()
    } catch (error) {
      if (this.isDisposed()) return
      const message = messageOf(error)
      this.options.logger?.warn(`browserPermissions: grant read failed: ${message}`)
      this.failUnavailable(message)
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.failUnavailable(result.error.message)
      return
    }
    this.phase = 'ready'
    this.grants = result.value
    this.error = undefined
    this.publish()
  }

  /**
   * Replace the site draft and drop the previous refusal.
   * @param value - new draft text.
   */
  editSite(value: string): void {
    this.draft = draftOf(value, this.draft.kinds, this.draft.term, this.draft.saving)
    this.publish()
  }

  /**
   * Toggle one action kind of the draft and drop the previous refusal.
   * @param kind - concrete action kind or the `*` wildcard.
   */
  toggleKind(kind: BrowserGrantKind): void {
    this.draft = draftOf(this.draft.site, toggledKinds(this.draft.kinds, kind), this.draft.term, this.draft.saving)
    this.publish()
  }

  /**
   * Select the draft's expiry term and drop the previous refusal.
   * @param term - expiry term.
   */
  editTerm(term: BrowserGrantTerm): void {
    this.draft = draftOf(this.draft.site, this.draft.kinds, term, this.draft.saving)
    this.publish()
  }

  /** Clear the add form. */
  resetForm(): void {
    this.draft = EMPTY_DRAFT
    this.publish()
  }

  /**
   * Validate the draft and store the grant.
   * An empty site or an empty kind selection keeps the form open with a
   * localized refusal; a Host refusal keeps it open with the Host message;
   * success clears the form and re-reads the grant list.
   */
  async add(): Promise<void> {
    if (this.draft.saving) return
    const site = this.draft.site.trim()
    if (site === '') {
      this.refuse(SITE_REQUIRED)
      return
    }
    if (this.draft.kinds.length === 0) {
      this.refuse(KINDS_REQUIRED)
      return
    }
    const until = untilOf(this.draft.term, this.clock())
    const request: BrowserGrantRequest = {
      site,
      kinds: [...this.draft.kinds],
      ...until === undefined ? {} : { until },
    }
    this.draft = draftOf(site, this.draft.kinds, this.draft.term, true)
    this.error = undefined
    this.publish()
    let result: RemoteResult<BrowserGrantOutcome>
    try {
      result = await this.options.remote.grant(request)
    } catch (error) {
      this.refuse(messageOf(error))
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.refuse(result.error.message)
      return
    }
    if (!result.value.ok) {
      this.refuse(result.value.message)
      return
    }
    this.draft = EMPTY_DRAFT
    await this.refresh()
  }

  /**
   * Delete one stored grant.
   * @param id - grant identity.
   */
  async revoke(id: string): Promise<void> {
    let result: RemoteResult<void>
    try {
      result = await this.options.remote.revoke(id)
    } catch (error) {
      this.failAction(messageOf(error))
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.failAction(result.error.message)
      return
    }
    await this.refresh()
  }

  /** Stop publishing: results that settle after disposal are dropped. */
  dispose(): void {
    this.disposed = true
  }

  /** Whether this controller has disposed; the call keeps the flag out of TypeScript flow narrowing. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** Drop the stale grant list, mark the card unavailable, and publish the failed read. */
  private failUnavailable(message: string): void {
    this.phase = 'unavailable'
    this.grants = []
    this.error = message === '' ? undefined : message
    this.publish()
  }

  /** Keep the add form open and record its refusal. */
  private refuse(message: string): void {
    if (this.isDisposed()) return
    this.draft = draftOf(this.draft.site, this.draft.kinds, this.draft.term, false, message)
    this.publish()
  }

  /* jscpd:ignore-start -- two snapshot controllers share only this dispose guard; their state and actions differ. */
  /** Record one failed action; an empty diagnostic leaves the card's generic fallback. */
  private failAction(message: string): void {
    if (this.isDisposed()) return
    this.error = message
    this.publish()
  }

  /** Publish the current projection; late publications after disposal are dropped. */
  private publish(): void {
    if (this.isDisposed()) return
    this.store.set(this.projection())
  }
  /* jscpd:ignore-end */

  /** Project the controller fields into the rendered state. */
  private projection(): BrowserPermissionsState {
    const error = this.error
    return {
      phase: this.phase,
      grants: this.grants,
      draft: this.draft,
      ...error === undefined ? {} : { error },
    }
  }
}
