/**
 * Scripted WebSocket for the Feishu adapter spec: the Node global is replaced
 * with it, so the spec delivers pbbp2 frames and reads what the adapter sent
 * without a network.
 */

import { encodeFrame, type FeishuFrame } from '../src/feishu.ts'

/** One listener a socket registered; sockets without a payload ignore the event. */
type SocketListener = (event: { readonly data: ArrayBuffer }) => void

/** Scripted WebSocket the Feishu adapter spec installs as the Node global. */
export class FakeFeishuSocket {
  /** Sockets constructed since the last `reset()`, in order. */
  static readonly opened: FakeFeishuSocket[] = []
  /** Upcoming constructions that throw instead of opening a socket. */
  static failures = 0

  /** Every binary frame the adapter sent, in order. */
  readonly sent: Uint8Array[] = []
  /** Every close the adapter requested, in order. */
  readonly closed: Array<{ readonly code: number; readonly reason: string }> = []
  /** Payload type the adapter selected; `blob` until it does. */
  binaryType = 'blob'
  /** Standard `readyState`; 0 until the spec opens the socket. */
  readyState = 0
  /** Endpoint URL the adapter constructed this socket with. */
  readonly url: string
  private readonly listeners = new Map<string, SocketListener[]>()

  /**
   * @param url - endpoint the adapter asked the global constructor for.
   */
  constructor(url: string) {
    if (FakeFeishuSocket.failures > 0) {
      FakeFeishuSocket.failures -= 1
      throw new Error('fixture socket refused the URL')
    }
    this.url = url
    FakeFeishuSocket.opened.push(this)
  }

  /** Clear the recorded sockets and the pending construction failures. */
  static reset(): void {
    FakeFeishuSocket.opened.length = 0
    FakeFeishuSocket.failures = 0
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
   * @param data - frame bytes.
   */
  send(data: Uint8Array): void {
    this.sent.push(new Uint8Array(data))
  }

  /**
   * Close the socket and tell the adapter through its `close` listener.
   * @param code - close code.
   * @param reason - close reason.
   */
  close(code: number, reason: string): void {
    this.closed.push({ code, reason })
    this.readyState = 3
    this.emit('close')
  }

  /** Mark the socket open and fire its open event. */
  open(): void {
    this.readyState = 1
    this.emit('open')
  }

  /** Drop the connection the way a peer close does, without an adapter close call. */
  drop(): void {
    this.readyState = 3
    this.emit('close')
  }

  /**
   * Deliver one encoded pbbp2 frame.
   * @param frame - frame to encode.
   */
  receive(frame: FeishuFrame): void {
    this.receiveBytes(encodeFrame(frame))
  }

  /**
   * Deliver raw frame bytes.
   * @param bytes - wire bytes.
   */
  receiveBytes(bytes: Uint8Array): void {
    this.emit('message', { data: new Uint8Array(bytes).buffer })
  }

  /**
   * Fire one event.
   * @param type - event name.
   * @param event - event payload, when the event carries one.
   */
  emit(type: string, event: { readonly data: ArrayBuffer } = { data: new ArrayBuffer(0) }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}
