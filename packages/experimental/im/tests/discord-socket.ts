/**
 * Scripted WebSocket for the Discord and QQ adapter specs: the Node global is
 * replaced with it, so the specs emit gateway packets and read what the adapter
 * sent without a network.
 */

/** One event listener the adapter registered on a fake socket. */
type SocketListener = (event: { readonly data: string }) => void

/** Scripted WebSocket the platform adapter specs install as the Node global. */
export class FakeSocket {
  /** Sockets constructed since the last `reset()`, in order. */
  static readonly opened: FakeSocket[] = []
  /** Upcoming constructions that throw instead of opening a socket. */
  static failures = 0

  /** Every packet the adapter sent, in order. */
  readonly frames: Record<string, unknown>[] = []
  /** Every close the adapter requested, in order. */
  readonly closes: Array<{ readonly code: number; readonly reason: string }> = []
  /** Standard `readyState`; the specs set it to simulate a socket that is not open. */
  readyState = 1
  /** Gateway URL the adapter constructed this socket with. */
  readonly url: string
  private readonly listeners = new Map<string, SocketListener[]>()

  /**
   * @param url - URL the adapter asked the global constructor for.
   */
  constructor(url: string) {
    if (FakeSocket.failures > 0) {
      FakeSocket.failures -= 1
      throw new Error('fixture socket refused')
    }
    this.url = url
    FakeSocket.opened.push(this)
  }

  /** Clear the recorded sockets and the pending construction failures. */
  static reset(): void {
    FakeSocket.opened.length = 0
    FakeSocket.failures = 0
  }

  /**
   * Register one listener.
   * @param type - event name.
   * @param listener - receives the event.
   */
  addEventListener(type: string, listener: SocketListener): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  /**
   * Record one frame the adapter sent.
   * @param raw - JSON text of the frame.
   */
  send(raw: string): void {
    this.frames.push(JSON.parse(raw) as Record<string, unknown>)
  }

  /**
   * Close the socket and tell the adapter through its `close` listener.
   * @param code - close code.
   * @param reason - close reason.
   */
  close(code: number, reason: string): void {
    this.closes.push({ code, reason })
    this.readyState = 3
    this.emit('close')
  }

  /**
   * Emit one gateway packet.
   * @param packet - packet body.
   */
  emitPacket(packet: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(packet) })
  }

  /**
   * Emit one raw text frame.
   * @param data - frame text.
   */
  emitRaw(data: string): void {
    this.emit('message', { data })
  }

  /**
   * Emit one socket event.
   * @param type - event name.
   * @param event - event payload.
   */
  emit(type: string, event: { readonly data: string } = { data: '' }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}
