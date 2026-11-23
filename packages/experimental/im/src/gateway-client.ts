/**
 * Shared Discord-style gateway socket lifecycle: hello/heartbeat, identify or
 * resume, dispatch callbacks, and reconnection with the package's growing wait.
 * Discord and QQ both speak this protocol, so their adapters own only their
 * event normalization, credentials, and REST sends.
 * @module @deepseek-ai/dsh-im/gateway-client
 */

import { retryDelay } from './retry.ts'

/** `readyState` of an open WebSocket. */
const SOCKET_OPEN = 1
/** Close code the client uses for a socket it abandons. */
const CLOSE_CODE = 4000
/** Close code an owner stop uses. */
const STOP_CODE = 1000
/** Opcode carrying one dispatched event. */
const OP_DISPATCH = 0
/** Opcode carrying a client heartbeat. */
const OP_HEARTBEAT = 1
/** Opcode asking the client to identify or resume. */
const OP_HELLO = 10
/** Opcode acknowledging a heartbeat. */
const OP_HEARTBEAT_ACK = 11
/** Opcode asking the client to reconnect. */
const OP_RECONNECT = 7
/** Opcode carrying an invalid session. */
const OP_INVALID_SESSION = 9
/** Opcode starting a fresh session. */
const OP_IDENTIFY = 2
/** Opcode resuming a session. */
const OP_RESUME = 6
/** Wait before reopening a dropped socket, in milliseconds. */
const RECONNECT_MS = 2000
/** Heartbeat interval used when hello names none, in milliseconds. */
const HEARTBEAT_FALLBACK_MS = 40_000

/** One gateway packet; `d` is the opcode-specific payload of untrusted JSON. */
export interface GatewayPacket {
  /** Gateway opcode. */
  readonly op: number
  /** Dispatch event name, present on dispatch packets. */
  readonly t?: string
  /** Sequence number, present on dispatch packets. */
  readonly s?: number
  /** Opcode-specific payload. */
  readonly d?: unknown
}

/** One socket event: only `message` carries a payload. */
interface SocketEvent {
  /** Text frame the gateway sent. */
  readonly data: string
}

/** The Node 24 global WebSocket surface this client drives. */
interface GatewaySocket {
  /** Standard `readyState`; 1 is open. */
  readonly readyState: number
  /**
   * Register one listener for a socket event with a payload.
   * @param type - event name.
   * @param listener - receives the event.
   */
  addEventListener(type: 'message', listener: (event: SocketEvent) => void): void
  /**
   * Register one listener for a socket event without a payload.
   * @param type - event name.
   * @param listener - receives nothing.
   */
  addEventListener(type: 'close' | 'error', listener: () => void): void
  /**
   * Send one text frame.
   * @param data - JSON text.
   */
  send(data: string): void
  /**
   * Close the socket.
   * @param code - close code.
   * @param reason - close reason.
   */
  close(code: number, reason: string): void
}

/**
 * Node 24's global WebSocket constructor; `@types/node` 22 does not declare the
 * global, so this module states the surface it drives.
 */
declare const WebSocket: new (url: string) => GatewaySocket

/** Payload of one dispatch or hello packet, read as a record. */
export interface GatewayPayload {
  /** Heartbeat interval the hello packet requests, in milliseconds. */
  readonly heartbeat_interval?: number
  /** Gateway session identity from READY. */
  readonly session_id?: string
  /** Dispatch-specific fields. */
  readonly [field: string]: unknown
}

/**
 * Read the payload of one packet as a record.
 * @param packet - the gateway packet.
 * @returns the payload record, or an empty record when the packet carries none.
 */
export function payloadOf(packet: GatewayPacket): GatewayPayload {
  const payload = packet.d
  return typeof payload === 'object' && payload !== null ? payload as GatewayPayload : {}
}

/** One live gateway client. */
export interface GatewayClient {
  /** Stop the socket, timers, and reconnection; idempotent. */
  stop(): void
}

/** Transport lifetime shared by every socket adapter. */
export interface GatewayLifetime {
  /** Lifetime signal for sends and gateway calls. */
  readonly signal: AbortSignal
  /**
   * Stop the transport; idempotent.
   * @returns after the stop callbacks ran.
   */
  stop(): Promise<void>
}

/** Wiring one socket transport into the adapter's environment. */
export interface GatewayLifetimeOptions {
  /** Adapter environment whose signal stops the transport. */
  readonly env: { readonly signal: AbortSignal }
  /** Start the background handshake once the lifetime is wired. */
  start(signal: AbortSignal): void
  /** Release the adapter's socket client on stop. */
  onStop(): void
  /** Reason recorded on the aborted lifetime. */
  readonly reason: string
}

/**
 * Wire one socket transport lifetime: abort the adapter environment, stop the
 * client, and run the handshake only while the transport is live.
 * @param options - environment, start callback, stop callback, and abort reason.
 * @returns the lifetime signal and its stop function.
 */
export function gatewayLifetime(options: GatewayLifetimeOptions): GatewayLifetime {
  const controller = new AbortController()
  let stopped = false
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = true
      controller.abort(new Error(options.reason))
      options.onStop()
    }
    return Promise.resolve()
  }
  options.env.signal.addEventListener('abort', () => { void stop() }, { once: true })
  if (options.env.signal.aborted) void stop()
  else options.start(controller.signal)
  return { signal: controller.signal, stop }
}

/** Everything one gateway client needs. */
export interface GatewayClientOptions {
  /** Gateway socket address. */
  readonly url: string
  /** Optional address to resume on after a drop; falls back to `url`. */
  readonly reconnectUrl?: () => string | undefined
  /** Bearer token the identify and resume payloads carry. */
  readonly token: string
  /** Prefix the token needs on the wire (`QQBot ` for QQ, empty for Discord). */
  readonly tokenPrefix: string
  /** Gateway intents the identify payload requests. */
  readonly intents: number
  /** Client properties the identify payload reports. */
  readonly properties: Readonly<Record<string, string>>
  /** Extra identify fields beyond the shared token, intents, and properties. */
  readonly identifyExtra?: Readonly<Record<string, unknown>>
  /** Connection lifetime; aborting stops the client. */
  readonly signal: AbortSignal
  /** Diagnostic sink for a failed dispatch handler. */
  readonly logger: { warn(message: string): void }
  /** Label used in dispatch warning text. */
  readonly subject: string
  /**
   * Accept one READY packet.
   * @param payload - the READY payload.
   */
  onReady(payload: GatewayPayload): void
  /** Accept one RESUMED packet. */
  onResumed(): void
  /**
   * Accept one dispatch event.
   * @param name - dispatch event name.
   * @param payload - dispatch payload.
   */
  onDispatch(name: string, payload: GatewayPayload): void
  /**
   * Report a reconnect the socket is about to attempt.
   * @param reason - why the socket closed or could not open.
   */
  onReconnect(reason: string): void
}

/**
 * Open one gateway client and keep it connected until stopped.
 * @param options - socket address, credentials, and event callbacks.
 * @returns the client whose `stop` releases the socket and timers.
 */
export function openGatewayClient(options: GatewayClientOptions): GatewayClient {
  let socket: GatewaySocket | undefined
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatAcked = true
  let sequence: number | undefined
  let sessionId: string | undefined
  let stopped = false
  let openFailures = 0

  const sendPacket = (target: GatewaySocket, packet: Record<string, unknown>): void => {
    if (target.readyState === SOCKET_OPEN) target.send(JSON.stringify(packet))
  }

  const startHeartbeat = (target: GatewaySocket, interval: number): void => {
    clearTimeout(heartbeatTimer)
    heartbeatAcked = true
    const beat = (): void => {
      if (!heartbeatAcked) {
        target.close(CLOSE_CODE, 'Heartbeat lost')
        return
      }
      heartbeatAcked = false
      sendPacket(target, { op: OP_HEARTBEAT, d: sequence ?? null })
      const timer = setTimeout(beat, interval)
      timer.unref()
      heartbeatTimer = timer
    }
    const timer = setTimeout(beat, interval)
    timer.unref()
    heartbeatTimer = timer
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearTimeout(heartbeatTimer)
    clearTimeout(reconnectTimer)
    options.signal.removeEventListener('abort', stop)
    socket?.close(STOP_CODE, 'stop')
  }

  const handlePacket = (target: GatewaySocket, resume: boolean, raw: string): void => {
    let packet: GatewayPacket
    try {
      packet = JSON.parse(raw) as GatewayPacket
    } catch (_malformed) {
      return
    }
    if (typeof packet.s === 'number') sequence = packet.s
    if (packet.op === OP_HELLO) {
      startHeartbeat(target, Number(payloadOf(packet).heartbeat_interval) || HEARTBEAT_FALLBACK_MS)
      const packetToSend = resume && sessionId !== undefined
        ? { op: OP_RESUME, d: { token: `${options.tokenPrefix}${options.token}`, session_id: sessionId, seq: sequence ?? null } }
        : {
          op: OP_IDENTIFY,
          d: {
            token: `${options.tokenPrefix}${options.token}`,
            intents: options.intents,
            properties: options.properties,
            ...options.identifyExtra,
          },
        }
      sendPacket(target, packetToSend)
      return
    }
    if (packet.op === OP_HEARTBEAT) {
      sendPacket(target, { op: OP_HEARTBEAT, d: sequence ?? null })
      return
    }
    if (packet.op === OP_HEARTBEAT_ACK) {
      heartbeatAcked = true
      return
    }
    if (packet.op === OP_RECONNECT) {
      target.close(CLOSE_CODE, 'Reconnect requested')
      return
    }
    if (packet.op === OP_INVALID_SESSION) {
      if (packet.d !== true) {
        sessionId = undefined
        sequence = undefined
      }
      target.close(CLOSE_CODE, 'Invalid session')
      return
    }
    if (packet.op !== OP_DISPATCH) return
    if (packet.t === 'READY') {
      sessionId = payloadOf(packet).session_id
      options.onReady(payloadOf(packet))
      return
    }
    if (packet.t === 'RESUMED') {
      options.onResumed()
      return
    }
    if (packet.t === undefined) return
    try {
      options.onDispatch(packet.t, payloadOf(packet))
    } catch (error: unknown) {
      options.logger.warn(`${options.subject} event was not delivered: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const scheduleReconnect = (): void => {
    /* v8 ignore next -- stop() clears this timer before it can reopen a stopped client. */
    const timer = setTimeout(() => { if (!stopped) open(sessionId !== undefined) }, RECONNECT_MS)
    timer.unref()
    reconnectTimer = timer
  }

  const open = (resume: boolean): void => {
    let target: GatewaySocket
    const address = resume ? options.reconnectUrl?.() ?? options.url : options.url
    try {
      target = new WebSocket(address)
    } catch (error: unknown) {
      /* v8 ignore next 2 -- aborting the client clears its pending retry before this runs. */
      if (stopped) return
      options.onReconnect(`could not open a socket: ${error instanceof Error ? error.message : String(error)}`)
      const delay = retryDelay(openFailures)
      openFailures += 1
      clearTimeout(reconnectTimer)
      /* v8 ignore next -- a stopped client clears this retry timer. */
      const timer = setTimeout(() => { if (!stopped) open(resume) }, delay)
      timer.unref()
      reconnectTimer = timer
      return
    }
    openFailures = 0
    socket = target
    target.addEventListener('message', (event) => {
      if (stopped) return
      handlePacket(target, resume, event.data)
    })
    target.addEventListener('close', () => {
      clearTimeout(heartbeatTimer)
      if (stopped) return
      options.onReconnect(`${options.subject} gateway closed`)
      scheduleReconnect()
    })
    target.addEventListener('error', () => {
      // A socket error is followed by `close`, which owns reconnection.
    })
  }

  options.signal.addEventListener('abort', stop, { once: true })
  if (options.signal.aborted) stop()
  else open(false)
  return { stop }
}
