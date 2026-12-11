/** Desktop Host IPC guest port: request/response matching, failures, limits, and disposal. */
import { describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_GUEST_REQUEST_TIMEOUT_MS,
  DesktopIpcGuestPort,
  MAX_DESKTOP_GUEST_SCRIPT_CHARS,
  desktopIpcGuestPort,
  type DesktopHostProcess,
} from '../src/transport/desktop-ipc.ts'

/** Request fields the fake host records; the wire contract the Desktop main process receives. */
interface SentEnvelope {
  readonly type: string
  readonly requestId: number
  readonly script: string
}

/** Narrow one posted request envelope without trusting the fake's input type. */
function envelopeOf(message: unknown): SentEnvelope {
  if (typeof message !== 'object' || message === null) throw new Error('guest request is not an object')
  if (!('type' in message) || typeof message.type !== 'string') throw new Error('guest request has no type')
  if (!('requestId' in message) || typeof message.requestId !== 'number') throw new Error('guest request has no requestId')
  if (!('script' in message) || typeof message.script !== 'string') throw new Error('guest request has no script')
  return { type: message.type, requestId: message.requestId, script: message.script }
}

/** Successful response envelope for one request id; `result` may be `undefined`. */
function reply(requestId: number, result: unknown): unknown {
  return { type: 'freechat-guest-evaluate', requestId, result }
}

/** Failure response envelope for one request id. */
function failure(requestId: number, error: string): unknown {
  return { type: 'freechat-guest-evaluate', requestId, error }
}

/** Hand-built stand-in for the process members the port drives. */
class FakeHost implements DesktopHostProcess {
  connected = true
  /** Requests the port posted, in order. */
  readonly sent: SentEnvelope[] = []
  /** How one `send` behaves; a test replaces it to fail delivery. */
  onSend: (message: unknown) => boolean = () => true
  private readonly listeners = new Set<(message: unknown) => void>()

  /** Message listeners currently installed on this fake. */
  get listenerCount(): number {
    return this.listeners.size
  }

  send(message: unknown): boolean {
    this.sent.push(envelopeOf(message))
    return this.onSend(message)
  }

  on(_event: 'message', listener: (message: unknown) => void): void {
    this.listeners.add(listener)
  }

  removeListener(_event: 'message', listener: (message: unknown) => void): void {
    this.listeners.delete(listener)
  }

  /** Deliver one main-process message to every installed listener. */
  deliver(message: unknown): void {
    for (const listener of [...this.listeners]) listener(message)
  }
}

describe('DesktopIpcGuestPort', () => {
  it('posts the script and resolves the matching result', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    expect(host.listenerCount).toBe(1)
    const evaluation = port.evaluate<{ ok: boolean }>('document.title')
    expect(host.sent).toEqual([{ type: 'freechat-guest-evaluate', requestId: 1, script: 'document.title' }])
    host.deliver(reply(1, { ok: true }))
    await expect(evaluation).resolves.toEqual({ ok: true })
    port.dispose()
    expect(host.listenerCount).toBe(0)
  })

  it('resolves a response that carries no result field as undefined', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const evaluation = port.evaluate<undefined>('void 0')
    host.deliver({ type: 'freechat-guest-evaluate', requestId: 1 })
    await expect(evaluation).resolves.toBeUndefined()
    port.dispose()
  })

  it('rejects with the failure text the main process reports', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const evaluation = port.evaluate('boom()')
    host.deliver(failure(1, 'guest script failed: boom'))
    await expect(evaluation).rejects.toThrow('guest script failed: boom')
    port.dispose()
  })

  it('ignores malformed and unmatched messages', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const evaluation = port.evaluate<string>('run()')
    const malformed: unknown[] = [
      null,
      'text',
      7,
      {},
      { type: 'other' },
      { type: 'freechat-guest-evaluate' },
      { type: 'freechat-guest-evaluate', requestId: '1' },
      { type: 'freechat-guest-evaluate', requestId: 1.5 },
      { type: 'freechat-guest-evaluate', requestId: 0 },
      { type: 'freechat-guest-evaluate', requestId: 99, result: 'unmatched' },
      { type: 'freechat-guest-evaluate', requestId: 1, error: 42 },
    ]
    for (const message of malformed) host.deliver(message)
    host.deliver(reply(1, 'done'))
    await expect(evaluation).resolves.toBe('done')
    port.dispose()
  })

  it('matches out-of-order responses and gives every request a distinct id', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const first = port.evaluate<string>('first()')
    const second = port.evaluate<string>('second()')
    expect(host.sent.map(envelope => envelope.requestId)).toEqual([1, 2])
    expect(host.sent.every(envelope => Number.isSafeInteger(envelope.requestId) && envelope.requestId > 0)).toBe(true)
    host.deliver(reply(2, 'B'))
    host.deliver(reply(1, 'A'))
    await expect(second).resolves.toBe('B')
    await expect(first).resolves.toBe('A')
    port.dispose()
  })

  it('times out a request that never gets a response', async () => {
    vi.useFakeTimers()
    try {
      const host = new FakeHost()
      const port = new DesktopIpcGuestPort(host)
      const settled = port.evaluate('slow()').then(() => 'resolved', (error: unknown) => error)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(DESKTOP_GUEST_REQUEST_TIMEOUT_MS)
      const error = await settled
      expect(error).toBeInstanceOf(Error)
      expect(error).toHaveProperty('message', expect.stringContaining('timed out'))
      expect(vi.getTimerCount()).toBe(0)
      port.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends a script at the main-process limit and refuses a longer one', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const evaluation = port.evaluate('x'.repeat(MAX_DESKTOP_GUEST_SCRIPT_CHARS))
    expect(host.sent).toHaveLength(1)
    host.deliver(reply(1, true))
    await expect(evaluation).resolves.toBe(true)
    await expect(port.evaluate('x'.repeat(MAX_DESKTOP_GUEST_SCRIPT_CHARS + 1))).rejects.toThrow('exceeds')
    expect(host.sent).toHaveLength(1)
    port.dispose()
  })

  it('refuses evaluations after disposal and releases its listener once', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    port.dispose()
    port.dispose()
    expect(host.listenerCount).toBe(0)
    await expect(port.evaluate('x')).rejects.toThrow('desktop freechat: guest port disposed')
  })

  it('rejects pending evaluations when disposed', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    const first = port.evaluate('a').then(() => 'resolved', (error: unknown) => error)
    const second = port.evaluate('b').then(() => 'resolved', (error: unknown) => error)
    port.dispose()
    for (const error of await Promise.all([first, second])) {
      expect(error).toHaveProperty('message', 'desktop freechat: guest port disposed')
    }
  })

  it('requires a connected channel that can send', () => {
    const disconnected = new FakeHost()
    disconnected.connected = false
    expect(() => new DesktopIpcGuestPort(disconnected)).toThrow('is not connected')
    expect(() => new DesktopIpcGuestPort({ connected: true, on: () => undefined, removeListener: () => undefined }))
      .toThrow('no process.send')
  })

  it('refuses a request when the channel disconnects after construction', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    host.connected = false
    await expect(port.evaluate('x')).rejects.toThrow('is not connected')
    port.dispose()
  })

  it('rejects when the channel refuses or throws on send', async () => {
    const host = new FakeHost()
    const port = new DesktopIpcGuestPort(host)
    host.onSend = () => false
    await expect(port.evaluate('a')).rejects.toThrow('refused the request')
    host.onSend = () => { throw new Error('channel closed') }
    await expect(port.evaluate('b')).rejects.toThrow('channel closed')
    host.onSend = () => { throw 'not an error' }
    await expect(port.evaluate('c')).rejects.toThrow('not an error')
    expect(host.sent).toHaveLength(3)
    port.dispose()
  })
})

/** Replace the current process's IPC members for one synchronous check. */
function withProcessChannel(
  connected: boolean | undefined,
  send: ((message: unknown) => boolean) | undefined,
  check: () => void,
): void {
  const properties = ['connected', 'send'] as const
  const saved = properties.map(property => ({ property, descriptor: Object.getOwnPropertyDescriptor(process, property) }))
  Object.defineProperty(process, 'connected', { configurable: true, writable: true, value: connected })
  Object.defineProperty(process, 'send', { configurable: true, writable: true, value: send })
  try {
    check()
  } finally {
    for (const { property, descriptor } of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(process, property)
      else Object.defineProperty(process, property, descriptor)
    }
  }
}

describe('desktopIpcGuestPort', () => {
  it('returns no port without a connected IPC channel that can send', () => {
    withProcessChannel(false, () => true, () => { expect(desktopIpcGuestPort()).toBeUndefined() })
    withProcessChannel(true, undefined, () => { expect(desktopIpcGuestPort()).toBeUndefined() })
  })

  it('returns and cleans up a port while the Desktop Host channel is connected', () => {
    const before = process.listenerCount('message')
    withProcessChannel(true, () => true, () => {
      const port = desktopIpcGuestPort()
      expect(port).toBeInstanceOf(DesktopIpcGuestPort)
      expect(process.listenerCount('message')).toBe(before + 1)
      port?.dispose()
    })
    expect(process.listenerCount('message')).toBe(before)
  })
})
