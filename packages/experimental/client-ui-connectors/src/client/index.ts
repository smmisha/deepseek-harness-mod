/** Browser entry for the MCP connectors card. */
import type { Context } from '@deepseek-ai/cordis'
import oauthRemote from '@deepseek-ai/dsh-mcp-oauth/remote'
import { mountConnectors } from './mount.ts'

export { inject } from './mount.ts'
export type { ConnectorsCardInjected, ConnectorsRow, ConnectorsState } from './connectors-card-controller.ts'
export type { ConnectorsKey } from './locales.ts'

/**
 * Mount the card under the connectors bundle's Plugins page.
 * @param ctx - browser plugin context.
 * @returns disposer withdrawing the OAuth Remote contribution with the card.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountConnectors(ctx, oauthRemote)
}
