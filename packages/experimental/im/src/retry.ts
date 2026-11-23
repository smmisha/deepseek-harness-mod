/**
 * Retry policy for IM transports: growing waits between attempts, a bounded send
 * retry that gives up on a platform refusal, and cancellation through the
 * connection's abort signal.
 * @module @deepseek-ai/dsh-im/retry
 */

/** Waits between attempts, in milliseconds: short at first, then a steady long-outage pace. */
export const RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 5_000, 15_000, 30_000]

/** Attempts one send gets, including the first. */
const MAX_ATTEMPTS = 4

/**
 * Pick the wait after one failed attempt.
 * @param attempt - zero-based failure number; values outside the table are clamped.
 * @returns the wait in milliseconds.
 */
export function retryDelay(attempt: number): number {
  const index = Math.min(Math.max(attempt, 0), RETRY_DELAYS_MS.length - 1)
  // The clamp keeps the index in range, so the lookup always has a delay.
  return RETRY_DELAYS_MS[index] as number
}

/**
 * Wait without holding the process open.
 * @param ms - how long to wait, in milliseconds.
 * @returns a promise that settles after the wait.
 */
export function retryWait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

/** A platform refusal that retrying cannot fix, such as a rejected token or a malformed message. */
export class PermanentSendError extends Error {
  /**
   * Build one permanent refusal.
   * @param message - the platform's failure text.
   */
  constructor(message: string) {
    super(message)
    this.name = 'PermanentSendError'
  }
}

/**
 * Run one outbound operation, retrying transient failures with growing waits.
 * @param operation - one send attempt.
 * @param signal - connection lifetime; aborting it rejects with the abort reason.
 * @returns the first successful result.
 */
export async function withRetry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      return await operation()
    } catch (error: unknown) {
      if (error instanceof PermanentSendError) throw error
      if (attempt >= MAX_ATTEMPTS) throw error
      signal?.throwIfAborted()
      await waitAfterFailure(attempt, signal)
    }
  }
}

/**
 * Wait the policy delay after one failed attempt.
 * @param attempt - one-based failed attempt number.
 * @param signal - connection lifetime, when the caller supplied one.
 */
async function waitAfterFailure(attempt: number, signal: AbortSignal | undefined): Promise<void> {
  const delay = retryDelay(attempt - 1)
  if (signal === undefined) {
    await retryWait(delay)
    return
  }
  await abortableWait(delay, signal)
}

/**
 * Wait the policy delay, rejecting as soon as the connection aborts.
 * @param ms - how long to wait, in milliseconds.
 * @param signal - connection lifetime.
 */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    /**
     * Settle the wait with the abort reason.
     */
    function onAbort(): void {
      clearTimeout(timer)
      // Abort reasons this adapter produces are Errors: it aborts with its stop reason.
      reject(signal.reason as Error)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
