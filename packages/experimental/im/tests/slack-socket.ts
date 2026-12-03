/**
 * Scriptable stand-in for the global `WebSocket` client, shared by the
 * socket-mode adapter specs. Each spec installs it with `vi.stubGlobal` and
 * restores the real global afterwards.
 */

/** One listener an adapter registered on a socket. */
type SocketListener = (event: { readonly data?: string | undefined }) => void

/** A fake socket: the adapter drives it, and the spec pushes events back. */
export class FakeSocket {
  /** Socket state: 0 connecting, 1 open, 3 closed. */
  readyState = 0
  /** URL the adapter opened. */
  readonly url: string
  /** Frames the adapter sent, in order. */
  readonly sent: string[] = []
  /** Close codes the adapter closed with, in order. */
  readonly closed: number[] = []
  /** Every socket created since the last reset, in construction order. */
  static readonly instances: FakeSocket[] = []
  /** When set, the next construction fails the way an unusable URL does. */
  static failNext = false
  private readonly listeners = new Map<string, SocketListener[]>()

  /**
   * @param url - endpoint the adapter asked for.
   */
  constructor(url: string) {
    if (FakeSocket.failNext) {
      FakeSocket.failNext = false
      throw new Error('fake socket refused the URL')
    }
    this.url = url
    FakeSocket.instances.push(this)
  }

  /**
   * Register one listener.
   * @param type - event type.
   * @param listener - listener to call when that event fires.
   */
  addEventListener(type: string, listener: SocketListener): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  /**
   * Record one frame the adapter sends.
   * @param data - frame body.
   */
  send(data: string): void {
    this.sent.push(data)
  }

  /**
   * Close the socket and fire its close event.
   * @param code - close code.
   */
  close(code = 1000): void {
    this.closed.push(code)
    this.readyState = 3
    this.emit('close')
  }

  /**
   * Fire one event at the registered listeners.
   * @param type - event type.
   * @param data - message body, for `message` events.
   */
  emit(type: string, data?: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }

  /** Mark the socket open and fire its open event. */
  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  /**
   * Push one JSON frame to the adapter.
   * @param frame - frame to serialize.
   */
  receive(frame: unknown): void {
    this.emit('message', JSON.stringify(frame))
  }

  /** Forget every socket created so far and drop a pending construction failure. */
  static reset(): void {
    FakeSocket.instances.length = 0
    FakeSocket.failNext = false
  }
}
