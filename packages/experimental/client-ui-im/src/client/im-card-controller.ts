/** Browser state and actions for the IM bridge card. */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ImConnectOutcome, ImDecideSenderRequest, ImPlatformId, ImStatus, ImWorkspaceOutcome,
} from '@deepseek-ai/dsh-im/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ImRemote } from './im-port.ts'

/** Card-local refusal code the component localizes instead of rendering it as a Host diagnostic. */
export const FIELD_REQUIRED = 'fieldRequired'

/** Card-local refusal code for a workspace draft that cannot be an absolute directory. */
export const WORKSPACE_INVALID = 'workspaceInvalid'

/** Whether the card has read the bridge snapshot yet. */
export type ImCardPhase = 'loading' | 'ready' | 'unavailable'

/** The inline connect form as the card renders it. */
export interface ImSelection {
  /** Platform the form connects. */
  readonly platform: ImPlatformId
  /** Current field values keyed by the platform's field key. */
  readonly fields: Readonly<Record<string, string>>
  /** Card-local refusal code or a Host diagnostic, absent before the first refusal. */
  readonly error?: string
  /** Whether a connect attempt is in flight. */
  readonly saving: boolean
}

/** Everything the card renders. */
export interface ImCardState {
  /** Whether the snapshot is being read, ready, or unavailable. */
  readonly phase: ImCardPhase
  /** Last successful bridge snapshot. */
  readonly snapshot?: ImStatus
  /** Open inline connect form, when one is shown. */
  readonly selected?: ImSelection
  /** Last failed read or action: a card-local code or a Host diagnostic. */
  readonly error?: string
  /** Workspace directory the reader is editing; initialized from the snapshot. */
  readonly workspaceDraft?: string
  /** Whether the last workspace save was accepted. */
  readonly workspaceSaved: boolean
}

/** Diagnostics sink for background read failures. */
export interface ImCardLogger {
  /**
   * Record one failed background read.
   * @param message - diagnostic text.
   */
  warn(message: string): void
}

/** Everything the controller needs from its plugin context. */
export interface ImCardControllerOptions {
  /** Remote calls of the IM bridge. */
  readonly remote: ImRemote
  /** Optional diagnostic sink. */
  readonly logger?: ImCardLogger
}

/** Registration-side face the card's slot entry injects. */
export interface ImCardInjected {
  /** Card snapshot bound by the renderer as useIm. */
  readonly hooks: { readonly im: SnapshotStore<ImCardState> }
  /** Re-read the bridge snapshot. */
  refresh(): Promise<void>
  /**
   * Open the inline connect form for one available platform.
   * @param platform - platform identity.
   */
  openForm(platform: ImPlatformId): void
  /**
   * Replace one field value of the open form.
   * @param key - field key of the platform.
   * @param value - new text.
   */
  editField(key: string, value: string): void
  /** Close the inline connect form and drop its draft. */
  cancelForm(): void
  /** Validate the open form and start the platform connection. */
  connect(): Promise<void>
  /**
   * Stop one platform connection.
   * @param platform - platform identity.
   */
  disconnect(platform: ImPlatformId): Promise<void>
  /**
   * Approve or reject one pending sender.
   * @param senderId - platform sender identity.
   * @param approved - whether the sender may talk to the bridge.
   * @param platform - platform identity.
   */
  decide(senderId: string, approved: boolean, platform: ImPlatformId): Promise<void>
  /**
   * Replace the workspace draft.
   * @param value - new draft text.
   */
  editWorkspace(value: string): void
  /** Validate and persist the workspace draft. */
  saveWorkspace(): Promise<void>
}

/** Diagnostic text of an arbitrary thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

/** Whether a trimmed directory is absolute on POSIX or Windows; the Host remains the authority. */
function isAbsoluteDirectory(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/u.test(value)
}

/** Build one selection, omitting an absent refusal under exactOptionalPropertyTypes. */
function selectionOf(
  platform: ImPlatformId,
  fields: Readonly<Record<string, string>>,
  saving: boolean,
  error?: string,
): ImSelection {
  return { platform, fields, saving, ...error === undefined ? {} : { error } }
}

/** Bridge snapshot, the open connect form, and the workspace draft of one IM card. */
export class ImCardController {
  private readonly store: SnapshotStore<ImCardState>
  private phase: ImCardPhase = 'loading'
  private snapshot: ImStatus | undefined
  private selected: ImSelection | undefined
  private error: string | undefined
  private workspaceDraft: string | undefined
  private workspaceSaved = false
  private disposed = false
  private pollTimer: ReturnType<typeof setInterval> | undefined

  /** @param options - the bridge Remote calls and an optional diagnostics sink. */
  constructor(private readonly options: ImCardControllerOptions) {
    this.store = createSnapshotStore(this.projection())
    void this.refresh()
  }

  /**
   * Build the registration face for the card's slot entry.
   * @returns the card snapshot and its actions.
   */
  inject(): ImCardInjected {
    return {
      hooks: { im: this.store },
      refresh: async () => { await this.refresh() },
      openForm: (platform) => { this.openForm(platform) },
      editField: (key, value) => { this.editField(key, value) },
      cancelForm: () => { this.cancelForm() },
      connect: async () => { await this.connect() },
      disconnect: async (platform) => { await this.disconnect(platform) },
      decide: async (senderId, approved, platform) => { await this.decide(senderId, approved, platform) },
      editWorkspace: (value) => { this.editWorkspace(value) },
      saveWorkspace: async () => { await this.saveWorkspace() },
    }
  }

  /**
   * Read the bridge snapshot.
   * A failed read marks the card unavailable; a successful one keeps the open
   * form only while its platform still exists.
   */
  async refresh(): Promise<void> {
    if (this.isDisposed()) return
    let result: RemoteResult<ImStatus>
    try {
      result = await this.options.remote.status()
    } catch (error) {
      if (this.isDisposed()) return
      const message = messageOf(error)
      this.options.logger?.warn(`im: status read failed: ${message}`)
      this.failUnavailable(message)
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.failUnavailable(result.error.message)
      return
    }
    this.phase = 'ready'
    this.snapshot = result.value
    this.error = undefined
    this.workspaceDraft ??= result.value.workspaceDir
    const selected = this.selected
    if (selected !== undefined && !result.value.platforms.some(platform => platform.id === selected.platform)) {
      this.selected = undefined
    }
    this.publish()
    this.schedulePoll()
  }

  /** Poll while a QR sign-in or a transport reconnect can still change the snapshot. */
  private schedulePoll(): void {
    const snapshot = this.snapshot
    /* v8 ignore next -- refresh publishes a snapshot before scheduling the poll. */
    if (snapshot === undefined) return
    const active = snapshot.connections.some(connection => connection.qr !== undefined
      || connection.state === 'connecting' || connection.state === 'reconnecting')
    if (!active) {
      this.stopPoll()
      return
    }
    if (this.pollTimer !== undefined) return
    this.pollTimer = setInterval(() => { void this.refresh() }, 2000)
  }

  /** Stop the status poll. */
  private stopPoll(): void {
    if (this.pollTimer === undefined) return
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }

  /**
   * Open the inline connect form for one available platform.
   * @param platform - platform identity.
   */
  openForm(platform: ImPlatformId): void {
    const info = this.snapshot?.platforms.find(candidate => candidate.id === platform)
    if (info === undefined || !info.available) return
    const fields: Record<string, string> = {}
    for (const field of info.fields) fields[field.key] = ''
    this.selected = selectionOf(platform, fields, false)
    this.error = undefined
    this.publish()
  }

  /**
   * Replace one field value of the open form and clear its previous refusal.
   * @param key - field key of the platform.
   * @param value - new text.
   */
  editField(key: string, value: string): void {
    const selected = this.selected
    if (selected === undefined) return
    this.selected = selectionOf(selected.platform, { ...selected.fields, [key]: value }, selected.saving)
    this.publish()
  }

  /** Close the inline connect form and drop its draft. */
  cancelForm(): void {
    this.selected = undefined
    this.publish()
  }

  /**
   * Validate the open form and start the platform connection.
   * An empty field keeps the form open with a localized refusal; a Host
   * refusal keeps it open with the Host's message; success closes it.
   */
  async connect(): Promise<void> {
    const selected = this.selected
    if (selected === undefined || selected.saving) return
    const fields: Record<string, string> = {}
    let missing = false
    for (const [key, value] of Object.entries(selected.fields)) {
      const trimmed = value.trim()
      if (trimmed === '') missing = true
      fields[key] = trimmed
    }
    if (missing) {
      this.selected = selectionOf(selected.platform, selected.fields, false, FIELD_REQUIRED)
      this.publish()
      return
    }
    this.selected = selectionOf(selected.platform, fields, true)
    this.publish()
    let result: RemoteResult<ImConnectOutcome>
    try {
      result = await this.options.remote.connect({ platform: selected.platform, fields })
    } catch (error) {
      this.refuseSelection(selected.platform, messageOf(error))
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.refuseSelection(selected.platform, result.error.message)
      return
    }
    if (!result.value.ok) {
      this.refuseSelection(selected.platform, result.value.message)
      return
    }
    this.selected = undefined
    await this.refresh()
  }

  /**
   * Stop one platform connection.
   * @param platform - platform identity.
   */
  async disconnect(platform: ImPlatformId): Promise<void> {
    let result: RemoteResult<void>
    try {
      result = await this.options.remote.disconnect(platform)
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

  /**
   * Approve or reject one pending sender.
   * @param senderId - platform sender identity.
   * @param approved - whether the sender may talk to the bridge.
   * @param platform - platform identity.
   */
  async decide(senderId: string, approved: boolean, platform: ImPlatformId): Promise<void> {
    const request: ImDecideSenderRequest = { platform, senderId, approved }
    let result: RemoteResult<void>
    try {
      result = await this.options.remote.decideSender(request)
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

  /**
   * Replace the workspace draft and drop the previous outcome.
   * @param value - new draft text.
   */
  editWorkspace(value: string): void {
    this.workspaceDraft = value
    this.workspaceSaved = false
    this.error = undefined
    this.publish()
  }

  /**
   * Validate and persist the workspace draft.
   * A draft that cannot be absolute is refused locally; a Host refusal keeps
   * its message; success reports the saved feedback and re-reads the bridge.
   */
  async saveWorkspace(): Promise<void> {
    const directory = (this.workspaceDraft ?? '').trim()
    if (directory !== '' && !isAbsoluteDirectory(directory)) {
      this.error = WORKSPACE_INVALID
      this.publish()
      return
    }
    let result: RemoteResult<ImWorkspaceOutcome>
    try {
      result = await this.options.remote.setWorkspace({ workspaceDir: directory })
    } catch (error) {
      this.failAction(messageOf(error))
      return
    }
    if (this.isDisposed()) return
    if (!result.ok) {
      this.failAction(result.error.message)
      return
    }
    if (!result.value.ok) {
      this.failAction(result.value.message)
      return
    }
    // An empty submission restores the Host default, which the refresh publishes.
    this.workspaceDraft = directory === '' ? undefined : directory
    this.workspaceSaved = true
    this.error = undefined
    await this.refresh()
  }

  /** Stop publishing: results that settle after disposal are dropped. */
  dispose(): void {
    this.disposed = true
    this.stopPoll()
  }

  /** Whether this controller has disposed; the call keeps the flag out of TypeScript flow narrowing. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** Drop the stale snapshot, mark the card unavailable, and publish the failed read. */
  private failUnavailable(message: string): void {
    this.phase = 'unavailable'
    this.snapshot = undefined
    this.error = message === '' ? undefined : message
    this.publish()
  }

  /** Keep the open form for one platform and record its refusal. */
  private refuseSelection(platform: ImPlatformId, message: string): void {
    if (this.isDisposed()) return
    const selected = this.selected
    if (selected === undefined || selected.platform !== platform) return
    this.selected = selectionOf(platform, selected.fields, false, message)
    this.publish()
  }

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

  /** Project the controller fields into the rendered state. */
  private projection(): ImCardState {
    const snapshot = this.snapshot
    const selected = this.selected
    const error = this.error
    const workspaceDraft = this.workspaceDraft
    return {
      phase: this.phase,
      workspaceSaved: this.workspaceSaved,
      ...snapshot === undefined ? {} : { snapshot },
      ...selected === undefined ? {} : { selected },
      ...error === undefined ? {} : { error },
      ...workspaceDraft === undefined ? {} : { workspaceDraft },
    }
  }
}
