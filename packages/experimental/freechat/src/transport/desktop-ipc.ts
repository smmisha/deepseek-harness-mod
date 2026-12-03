/**
 * Desktop Host IPC implementation of {@link GuestPort}. The Desktop app embeds
 * the signed-in chat page in its own Chat tab; the Electron main process
 * evaluates a script there and returns its JSON result. This port posts one
 * request per evaluation over the Host's child-process IPC channel and resolves
 * the matching response, so the bridge needs no external browser.
 */

import type { GuestPort } from '../types.ts'

/** Largest script the Desktop main process accepts; longer scripts are refused before they are sent. */
export const MAX_DESKTOP_GUEST_SCRIPT_CHARS = 512 * 1024

/** Budget for one script evaluation; a main process that never answers fails the request instead of holding the turn. */
export const DESKTOP_GUEST_REQUEST_TIMEOUT_MS = 30_000

/** Wire tag shared by both directions of the Desktop Host channel. */
const MESSAGE_TYPE = 'freechat-guest-evaluate'

/** The `process` members that carry the Desktop Host IPC channel. */
export interface DesktopHostProcess {
  /** Whether the IPC channel to the Desktop main process is open; a disconnected channel cannot serve a request. */
  readonly connected?: boolean | undefined
  /**
   * Post one request envelope to the Desktop main process.
   * @param message - request envelope to deliver.
   * @returns whether the channel queued the message.
   */
  readonly send?: ((message: unknown) => boolean) | undefined
  /**
   * Subscribe to messages from the Desktop main process.
   * @param event - event name; only `message` is subscribed.
   * @param listener - receives each raw message payload.
   */
  on(event: 'message', listener: (message: unknown) => void): void
  /**
   * Remove one message listener.
   * @param event - event name; only `message` is removed.
   * @param listener - the listener previously passed to `on`.
   */
  removeListener(event: 'message', listener: (message: unknown) => void): void
}

/** Request envelope posted to the Desktop main process. */
interface DesktopGuestRequest {
  readonly type: typeof MESSAGE_TYPE
  readonly requestId: number
  readonly script: string
}

/** Decoded response envelope: the guest result, possibly `undefined`, or the failure text. */
type DesktopGuestResponse =
  | { readonly requestId: number; readonly error: string }
  | { readonly requestId: number; readonly result: unknown }

/** One evaluation waiting for its response. */
interface PendingRequest {
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * Decode one main-process message.
 * @param value - raw `message` payload of the IPC channel.
 * @returns the response when the payload matches the protocol, otherwise `undefined`.
 */
function parseResponse(value: unknown): DesktopGuestResponse | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (!('type' in value) || value.type !== MESSAGE_TYPE) return undefined
  if (!('requestId' in value)) return undefined
  const requestId = value.requestId
  if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || requestId <= 0) return undefined
  if ('error' in value) {
    const error = value.error
    return typeof error === 'string' ? { requestId, error } : undefined
  }
  return { requestId, result: 'result' in value ? value.result : undefined }
}

/**
 * Guest port for the Desktop app's embedded Chat tab. One instance owns one
 * `message` listener and the requests it sent; every request takes the next id
 * from a counter that never repeats, and matching by that id lets responses
 * arrive in any order.
 */
export class DesktopIpcGuestPort implements GuestPort {
  private readonly host: DesktopHostProcess
  private readonly send: (message: unknown) => boolean
  private readonly listener: (message: unknown) => void
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private disposed = false

  /**
   * Bind one connected Desktop Host IPC channel.
   * @param host - process whose `send` and `message` members reach the Desktop main process; defaults to the current process.
   * @throws Error when the channel has no `send` or is already disconnected.
   */
  constructor(host: DesktopHostProcess = process) {
    const send = host.send
    if (typeof send !== 'function') throw new Error('freechat: the desktop Host IPC channel has no process.send')
    if (host.connected !== true) throw new Error('freechat: the desktop Host IPC channel is not connected')
    this.host = host
    this.send = message => send.call(host, message)
    this.listener = (message) => { this.receive(message) }
    host.on('message', this.listener)
  }

  /**
   * Evaluate one script in the Desktop Chat tab.
   * @param script - exact script text for the embedded page; the Desktop main process enforces the same length limit.
   * @returns the script's JSON result, which may be `undefined`.
   */
  evaluate<T>(script: string): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('desktop freechat: guest port disposed'))
    if (this.host.connected !== true) {
      return Promise.reject(new Error('freechat: the desktop Host IPC channel is not connected'))
    }
    if (script.length > MAX_DESKTOP_GUEST_SCRIPT_CHARS) {
      return Promise.reject(new Error(`freechat: the guest script exceeds ${MAX_DESKTOP_GUEST_SCRIPT_CHARS} characters`))
    }
    const requestId = this.nextId
    this.nextId += 1
    const request: DesktopGuestRequest = { type: MESSAGE_TYPE, requestId, script }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`freechat: the desktop guest script timed out after ${DESKTOP_GUEST_REQUEST_TIMEOUT_MS} ms`))
      }, DESKTOP_GUEST_REQUEST_TIMEOUT_MS)
      timer.unref()
      this.pending.set(requestId, { resolve: (result) => { resolve(result as T) }, reject, timer })
      let delivered: boolean
      try {
        delivered = this.send(request)
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (!delivered) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(new Error('freechat: the desktop Host IPC channel refused the request'))
      }
    })
  }

  /** Remove the listener and reject every evaluation still waiting for a response. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.host.removeListener('message', this.listener)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('desktop freechat: guest port disposed'))
    }
    this.pending.clear()
  }

  /** Deliver one main-process message to the evaluation waiting for its id. */
  private receive(value: unknown): void {
    const response = parseResponse(value)
    if (response === undefined) return
    const pending = this.pending.get(response.requestId)
    if (pending === undefined) return
    this.pending.delete(response.requestId)
    clearTimeout(pending.timer)
    if ('error' in response) pending.reject(new Error(response.error))
    else pending.resolve(response.result)
  }
}

/**
 * Open the Desktop Host IPC guest port when the current process runs as the
 * Desktop Host with a live IPC channel.
 * @returns a connected port, or `undefined` outside the Desktop app.
 */
export function desktopIpcGuestPort(): DesktopIpcGuestPort | undefined {
  if (!process.connected) return undefined
  if (typeof process.send !== 'function') return undefined
  return new DesktopIpcGuestPort(process)
}
