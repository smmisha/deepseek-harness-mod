/**
 * Scriptable stand-in for the `ws` client the WeCom adapter opens. The spec
 * replaces the `ws` module with this class, so frames and socket events arrive
 * synchronously and no network connection is ever opened.
 */

/** One listener the adapter registered on a fake socket. */
type SocketListener = (...args: readonly unknown[]) => void

/** Scripted `ws` socket: the adapter drives it, and the spec pushes events back. */
export class WecomFakeSocket {
  /** Every socket constructed since the last reset, in construction order. */
  static readonly instances: WecomFakeSocket[] = []
  /** When set, the next construction throws it instead of opening a socket. */
  static failure: unknown = undefined

  /** Socket state: 0 connecting, 1 open, 3 closed. */
  readyState = 0
  /** Endpoint the adapter opened. */
  readonly url: string
  /** Frames the adapter sent, in order. */
  readonly sent: string[] = []
  /** Close codes the adapter requested, in order. */
  readonly closed: number[] = []
  /** Whether the adapter terminated the socket instead of closing it. */
  terminated = false
  private readonly listeners = new Map<string, SocketListener[]>()

  /**
   * @param url - endpoint the adapter asked for.
   */
  constructor(url: string) {
    if (WecomFakeSocket.failure !== undefined) {
      const failure = WecomFakeSocket.failure
      WecomFakeSocket.failure = undefined
      throw failure
    }
    this.url = url
    WecomFakeSocket.instances.push(this)
  }

  /**
   * Register one listener.
   * @param type - event name.
   * @param listener - listener called when the event fires.
   * @returns this socket, as the `ws` client does.
   */
  on(type: string, listener: SocketListener): this {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
    return this
  }

  /**
   * Record one frame the adapter sent.
   * @param data - serialized frame.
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

  /** Drop the connection the way a terminated socket does. */
  terminate(): void {
    this.terminated = true
    this.close(1006)
  }

  /** Mark the socket open and fire its open event. */
  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  /**
   * Push one parsed frame to the adapter.
   * @param frame - frame to serialize.
   */
  receive(frame: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(frame)))
  }

  /**
   * Push one raw text frame to the adapter.
   * @param data - frame text.
   */
  raw(data: string): void {
    this.emit('message', Buffer.from(data))
  }

  /**
   * Report one socket failure.
   * @param error - failure value.
   */
  fail(error: unknown): void {
    this.emit('error', error)
  }

  /**
   * Fire one socket event.
   * @param type - event name.
   * @param args - event arguments.
   */
  emit(type: string, ...args: readonly unknown[]): void {
    for (const listener of this.listeners.get(type) ?? []) listener(...args)
  }

  /** Forget every socket constructed so far and drop a pending construction failure. */
  static reset(): void {
    WecomFakeSocket.instances.length = 0
    WecomFakeSocket.failure = undefined
  }
}
