/**
 * Client-safe IM bridge vocabulary: platform descriptors, connection state, and
 * sender decisions crossing the Remote between the Host bridge and its card.
 * @module @deepseek-ai/dsh-im/types
 */

/** Platforms the bridge knows; only `telegram` connects before later tasks. */
export type ImPlatformId = 'telegram' | 'discord' | 'slack' | 'qq' | 'dingtalk' | 'feishu' | 'wecom' | 'weixin'

/** One credential field a platform connection asks for. */
export interface ImFieldSpec {
  /** Stable field key; the card localizes its label from this key. */
  readonly key: string
  /** Secret fields are stored in the credential vault and never read back. */
  readonly secret: boolean
}

/** One platform the card lists. */
export interface ImPlatformInfo {
  /** Platform identity. */
  readonly id: ImPlatformId
  /** Required connection fields. */
  readonly fields: readonly ImFieldSpec[]
  /** Whether its adapter ships in this build. */
  readonly available: boolean
}

/** Connection lifecycle as the card displays it. */
export type ImConnectionState = 'off' | 'connecting' | 'ready' | 'reconnecting' | 'error'

/** One sender who asked to talk to the bridge. */
export interface ImSenderView {
  /** Platform sender id. */
  readonly senderId: string
  /** Display name the platform reported, when it did. */
  readonly name: string
  /** Request time in epoch milliseconds. */
  readonly requestedAt: number
}

/** One sign-in QR code the card displays for a platform without static credentials. */
export interface ImQrCode {
  /** Image source the card renders, as the platform returned it. */
  readonly image: string
  /** When the code stops being accepted, in epoch milliseconds. */
  readonly expiresAt: number
}

/** One platform connection as the card displays it. */
export interface ImConnectionView {
  /** Platform identity. */
  readonly platform: ImPlatformId
  /** Current lifecycle state. */
  readonly state: ImConnectionState
  /** Account the connected credentials belong to. */
  readonly account?: string
  /** Failure text for the `error` state. */
  readonly error?: string
  /** Sign-in code while the platform waits for the owner to scan it. */
  readonly qr?: ImQrCode
  /** Senders waiting for the owner's decision. */
  readonly pending: readonly ImSenderView[]
  /** Senders allowed to talk to the bridge. */
  readonly approved: readonly ImSenderView[]
}

/** Complete bridge snapshot. */
export interface ImStatus {
  /** Platforms the card lists, in display order. */
  readonly platforms: readonly ImPlatformInfo[]
  /** Connections the owner configured. */
  readonly connections: readonly ImConnectionView[]
  /** Session workspace the bridge creates IM Sessions in. */
  readonly workspaceDir: string
}

/** Outcome of one connect attempt. */
export type ImConnectOutcome =
  | { readonly ok: true; readonly account: string }
  | { readonly ok: false; readonly message: string }

/** One connect request from the card. */
export interface ImConnectRequest {
  /** Platform identity. */
  readonly platform: ImPlatformId
  /** Field values; secret fields may arrive here once and are never returned. */
  readonly fields: Readonly<Record<string, string>>
}

/** One sender decision from the card. */
export interface ImDecideSenderRequest {
  /** Platform identity. */
  readonly platform: ImPlatformId
  /** Platform sender id. */
  readonly senderId: string
  /** Whether the sender may talk to the bridge. */
  readonly approved: boolean
}

/** One workspace change from the card. */
export interface ImWorkspaceRequest {
  /** Absolute directory, or an empty string to restore the default. */
  readonly workspaceDir: string
}

/** Outcome of one workspace change. */
export type ImWorkspaceOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string }


/** Diagnostic sink an adapter reports through. */
export interface ImAdapterLogger {
  /**
   * Record one adapter warning with platform context already included.
   * @param message - diagnostic text without secrets.
   */
  warn(message: string): void
}

/** Durable adapter state (poll cursors and similar) scoped to one connection. */
export interface ImAdapterState {
  /**
   * Read one stored adapter value.
   * @param key - adapter-owned key.
   * @returns the stored string, or undefined.
   */
  get(key: string): string | undefined
  /**
   * Store one adapter value for the next start.
   * @param key - adapter-owned key.
   * @param value - string value.
   */
  set(key: string, value: string): Promise<void>
}

/** One adapter environment: platform I/O plus the Host services it may use. */
export interface ImAdapterEnv {
  /** Fetch implementation for the platform API; adapters never use the global directly. */
  readonly fetch: typeof fetch
  /** Diagnostic sink. */
  readonly logger: ImAdapterLogger
  /** Durable adapter state. */
  readonly state: ImAdapterState
  /** Connection lifetime; the adapter stops its transport when aborted. */
  readonly signal: AbortSignal
}

/** One inbound platform message normalized for the bridge. */
export interface ImInboundMessage {
  /** Platform chat identity; stable for the chat lifetime. */
  readonly chatId: string
  /** Direct chat or group. */
  readonly chatKind: 'direct' | 'group'
  /** Human-readable chat name when the platform reports one. */
  readonly chatTitle?: string
  /** Platform sender identity. */
  readonly senderId: string
  /** Sender display name. */
  readonly senderName: string
  /** Platform message identity, used for replies and deduplication. */
  readonly messageId: string
  /** Text content; attachments are not ported in this task. */
  readonly text: string
  /** Whether a group message addressed the bot explicitly. */
  readonly mentioned: boolean
}

/** Outcomes the adapter reports back to the bridge. */
export interface ImAdapterHandlers {
  /**
   * Deliver one normalized inbound message.
   * @param message - normalized message.
   * @returns after the bridge accepted or refused it.
   */
  onMessage(message: ImInboundMessage): Promise<void>
  /**
   * Report a transport state transition.
   * @param state - ready or transiently reconnecting.
   * @param error - failure text for a reconnect, without secrets.
   */
  onStatus(state: 'ready' | 'reconnecting', error?: string): void
  /**
   * Show or clear the sign-in QR code the owner must scan.
   * @param qr - the code to display, or undefined once it no longer applies.
   */
  onQr?(qr?: ImQrCode): void
  /**
   * Report the account the platform signed in, after a QR login.
   * @param account - display name the connection now stores.
   */
  onAccount?(account: string): void
}

/** Result of one outbound send. */
export interface ImSendResult {
  /** Platform message identity of the last sent part. */
  readonly messageId?: string
}

/** One live transport the bridge sends through. */
export interface ImTransport {
  /**
   * Send Markdown text, chunked by the adapter to its platform limit.
   * @param text - Markdown output of the assistant.
   * @returns the last platform message identity, when known.
   */
  send(text: string): Promise<ImSendResult>
  /**
   * Replace one already sent message body when the platform supports it.
   * @param messageId - platform message identity.
   * @param text - new Markdown body.
   */
  edit?(messageId: string, text: string): Promise<void>
  /** Show a typing indicator when the platform supports it. */
  typing?(): Promise<void>
  /** Stop the transport and release its listeners; idempotent. */
  stop(): Promise<void>
}

/** One platform adapter. */
export interface ImAdapter {
  /** Platform identity. */
  readonly id: ImPlatformId
  /** Required fields of a connection. */
  readonly fields: readonly ImFieldSpec[]
  /**
   * Validate credentials without starting the transport.
   * @param fields - non-secret and secret field values.
   * @param env - adapter environment.
   * @returns the account the credentials belong to.
   */
  check(fields: Readonly<Record<string, string>>, env: ImAdapterEnv): Promise<{ account: string }>
  /**
   * Start the transport and deliver inbound messages through the handlers.
   * @param fields - non-secret and secret field values.
   * @param env - adapter environment.
   * @param handlers - inbound and status callbacks.
   * @returns the live transport.
   */
  connect(
    fields: Readonly<Record<string, string>>,
    env: ImAdapterEnv,
    handlers: ImAdapterHandlers,
  ): Promise<ImTransport>
}
