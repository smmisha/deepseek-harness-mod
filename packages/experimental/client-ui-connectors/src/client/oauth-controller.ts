/** Adapt the generated OAuth Remote envelope to the controller's business calls. */
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-mcp-oauth/remote'
import type { ConnectorsOAuth } from './connectors-card-controller.ts'

/** Generated OAuth namespace mounted by the connectors plugin. */
type OAuthRemote = TypertRemoteNamespaceMap['mcpOAuth']

/**
 * Return one Remote business value or throw its structured failure.
 * @param result - generated unary Remote result.
 * @returns the Host business value.
 */
function unwrap<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw result.error
  return result.value
}

/**
 * Convert generated envelope-returning methods into the controller's raw-value seam.
 * @param remote - mounted OAuth namespace.
 * @returns business-facing OAuth calls with failures raised to the controller.
 */
export function oauthController(remote: OAuthRemote): ConnectorsOAuth {
  return {
    signIn: async request => unwrap(await remote.signIn(request)),
    status: async id => unwrap(await remote.status(id)),
    cancel: async (id) => { unwrap(await remote.cancel(id)) },
    signOut: async (id) => { unwrap(await remote.signOut(id)) },
  }
}
