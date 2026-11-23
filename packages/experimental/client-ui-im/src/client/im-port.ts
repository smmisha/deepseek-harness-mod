/**
 * Remote face of the IM bridge as the card consumes it. The generated
 * `ctx.remote.im` namespace exposes each unary Host method as a
 * `Promise<RemoteResult<Payload>>`; this interface states those exact
 * signatures so the controller can be built and tested without the generated
 * artifact.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ImConnectOutcome, ImConnectRequest, ImDecideSenderRequest, ImPlatformId, ImStatus,
  ImWorkspaceOutcome, ImWorkspaceRequest,
} from '@deepseek-ai/dsh-im/types'

/** The five Remote calls the card makes, matching the generated `remote.im` namespace. */
export interface ImRemote {
  /**
   * Read the current bridge snapshot.
   * @returns the gateway-wrapped bridge snapshot.
   */
  status(): Promise<RemoteResult<ImStatus>>
  /**
   * Validate, store, and start one platform connection.
   * @param request - platform and submitted field values.
   * @returns the account, or the Host's refusal text.
   */
  connect(request: ImConnectRequest): Promise<RemoteResult<ImConnectOutcome>>
  /**
   * Stop and forget one platform connection.
   * @param platform - platform identity.
   */
  disconnect(platform: ImPlatformId): Promise<RemoteResult<void>>
  /**
   * Approve or reject one sender.
   * @param request - platform, sender, and decision.
   */
  decideSender(request: ImDecideSenderRequest): Promise<RemoteResult<void>>
  /**
   * Persist the Session workspace the bridge creates IM Sessions in.
   * @param request - absolute directory, or an empty string to restore the default.
   * @returns whether the Host accepted the value.
   */
  setWorkspace(request: ImWorkspaceRequest): Promise<RemoteResult<ImWorkspaceOutcome>>
}
