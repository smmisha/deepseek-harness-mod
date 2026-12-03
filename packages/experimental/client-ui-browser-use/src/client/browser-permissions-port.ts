/**
 * Remote face of the browser permissions store as the card consumes it. The
 * generated `ctx.remote.browserPermissions` namespace exposes each unary Host
 * method as a `Promise<RemoteResult<Payload>>`; this interface states those
 * exact signatures so the controller can be built and tested without the
 * generated artifact.
 */
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  BrowserGrantOutcome, BrowserGrantRequest, BrowserGrantView,
} from '@deepseek-ai/dsh-browser-use-permissions/types'

/** The three Remote calls the card makes, matching the generated `remote.browserPermissions` namespace. */
export interface BrowserPermissionsRemote {
  /**
   * Read every stored grant.
   * @returns the gateway-wrapped grant list.
   */
  list(): Promise<RemoteResult<readonly BrowserGrantView[]>>
  /**
   * Ask the Host to store one site-scoped grant.
   * @param request - site, action kinds, and optional expiry.
   * @returns the stored grant, or the Host's refusal text.
   */
  grant(request: BrowserGrantRequest): Promise<RemoteResult<BrowserGrantOutcome>>
  /**
   * Delete one stored grant.
   * @param id - grant identity.
   */
  revoke(id: string): Promise<RemoteResult<void>>
}
