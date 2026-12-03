/** Shared gateway client: heartbeat, identify/resume, dispatch, reconnect, and stop. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openGatewayClient, type GatewayClientOptions } from '../src/gateway-client.ts'
import { FakeSocket } from './discord-socket.ts'

/** One client over scripted callbacks. */
function client(patch: Partial<GatewayClientOptions> = {}) {
  const controller = new AbortController()
  const statuses: string[] = []
  const events: string[] = []
  const warnings: string[] = []
  const instance = openGatewayClient({
    url: 'wss://gateway.example',
    token: 'token',
    tokenPrefix: '',
    intents: 1,
    properties: { browser: 'test' },
    signal: controller.signal,
    logger: { warn: (message) => { warnings.push(message) } },
    subject: 'Test',
    onReady: () => { statuses.push('ready') },
    onResumed: () => { statuses.push('resumed') },
    onDispatch: (name) => { events.push(name) },
    onReconnect: (reason) => { statuses.push(reason) },
    ...patch,
  })
  return { instance, controller, statuses, events, warnings }
}

beforeEach(() => { vi.useFakeTimers(); FakeSocket.reset() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('identifies, resumes, heartbeats, and ignores packets without a dispatch name', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const b = client({ tokenPrefix: 'QQBot ', identifyExtra: { shard: [0, 1] } })
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 10, d: { heartbeat_interval: 40_000 } })
  expect(socket.frames[0]).toMatchObject({ op: 2, d: { token: 'QQBot token', intents: 1, shard: [0, 1] } })
  socket.emitPacket({ op: 11 })
  vi.advanceTimersByTime(40_000)
  expect(socket.frames.some(frame => frame['op'] === 1)).toBe(true)
  socket.emitPacket({ op: 0, t: 'READY', s: 1, d: { session_id: 'session' } })
  expect(b.statuses).toEqual(['ready'])
  socket.emitPacket({ op: 7 })
  expect(socket.closes.at(-1)).toMatchObject({ code: 4000 })
  vi.advanceTimersByTime(2_000)
  const resumed = FakeSocket.opened.at(-1)!
  expect(resumed).not.toBe(socket)
  resumed.emitPacket({ op: 10, d: {} })
  expect(resumed.frames[0]).toMatchObject({ op: 6, d: { token: 'QQBot token', session_id: 'session' } })
  resumed.emitPacket({ op: 0, t: 'RESUMED', s: 2, d: {} })
  expect(b.statuses).toContain('resumed')
  resumed.emitPacket({ op: 0, s: 3, d: 'not a record' })
  b.instance.stop()
})

it('reports a dispatch handler failure for Error and non-Error rejections', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  let thrown: unknown = new Error('broken handler')
  const b = client({ onDispatch: () => { throw thrown } })
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 0, t: 'ONE', s: 1, d: {} })
  thrown = 'broken text'
  socket.emitPacket({ op: 0, t: 'TWO', s: 2, d: {} })
  expect(b.warnings).toEqual([
    'Test event was not delivered: broken handler',
    'Test event was not delivered: broken text',
  ])
})

it('retries a socket the constructor refused and reports the reason', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.failures = 1
  const b = client()
  expect(FakeSocket.opened).toHaveLength(0)
  expect(b.statuses[0]).toContain('could not open a socket: fixture socket refused')
  vi.advanceTimersByTime(250)
  expect(FakeSocket.opened).toHaveLength(1)
  b.instance.stop()
})

it('reports a non-Error socket refusal as text', () => {
  function refusingSocket(): never { throw 'offline' }
  vi.stubGlobal('WebSocket', refusingSocket)
  const b = client()
  expect(b.statuses[0]).toContain('could not open a socket: offline')
})

it('ignores a dispatch payload that is not a record and a non-dispatch opcode', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const b = client()
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 5, d: {} })
  socket.emitPacket({ op: 0, t: 'TEXT', s: 1, d: 'payload' })
  expect(b.events).toEqual(['TEXT'])
})

it('ignores a frame that arrives after stop and stops an already-aborted client', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const b = client()
  const socket = FakeSocket.opened[0]!
  b.instance.stop()
  socket.emitRaw(JSON.stringify({ op: 0, t: 'AFTER', d: {} }))
  expect(b.events).toEqual([])
  FakeSocket.reset()
  const controller = new AbortController()
  controller.abort()
  client({ signal: controller.signal })
  expect(FakeSocket.opened).toHaveLength(0)
})

it('stops before the reconnect timer reopens a socket', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const b = client()
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 7 })
  vi.advanceTimersByTime(1_000)
  b.controller.abort()
  expect(socket.closes.at(-1)).toMatchObject({ code: 1000 })
  vi.advanceTimersByTime(5_000)
  expect(FakeSocket.opened).toHaveLength(1)
  b.instance.stop()
})

it('ignores a malformed frame, a heartbeat after loss, and a socket error while open', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  const b = client()
  const socket = FakeSocket.opened[0]!
  socket.emitRaw('not json')
  socket.emitPacket({ op: 10, d: {} })
  socket.emitPacket({ op: 1 })
  socket.emit('error')
  socket.emitPacket({ op: 11 })
  socket.emitPacket({ op: 0, t: 'HEARTBEAT', d: {} })
  socket.readyState = 0
  vi.advanceTimersByTime(40_000)
  vi.advanceTimersByTime(40_000)
  expect(b.statuses.some(status => status.includes('gateway closed'))).toBe(true)
})

it('closes a socket whose heartbeat was never acknowledged', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  client()
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 10, d: { heartbeat_interval: 100 } })
  vi.advanceTimersByTime(100)
  vi.advanceTimersByTime(100)
  expect(socket.closes[0]).toMatchObject({ code: 4000, reason: 'Heartbeat lost' })
})

it('resets or keeps a session on an invalid-session packet', () => {
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.useFakeTimers()
  FakeSocket.reset()
  client()
  const socket = FakeSocket.opened[0]!
  socket.emitPacket({ op: 0, t: 'READY', d: { session_id: 'session' } })
  socket.emitPacket({ op: 9, d: false })
  expect(socket.closes.at(-1)).toMatchObject({ reason: 'Invalid session' })
  vi.advanceTimersByTime(2_000)
  const resumed = FakeSocket.opened.at(-1)!
  resumed.emitPacket({ op: 10, d: {} })
  expect(resumed.frames[0]).toMatchObject({ op: 2 })
  vi.advanceTimersByTime(5_000)
  // A later invalid session with `true` keeps the session for the next resume.
  const current = FakeSocket.opened.at(-1)!
  current.emitPacket({ op: 0, t: 'READY', d: { session_id: 'kept' } })
  current.emitPacket({ op: 9, d: true })
  vi.advanceTimersByTime(2_000)
  const resumedAgain = FakeSocket.opened.at(-1)!
  resumedAgain.emitPacket({ op: 10, d: {} })
  expect(resumedAgain.frames[0]).toMatchObject({ op: 6, d: { session_id: 'kept', seq: null } })
})
