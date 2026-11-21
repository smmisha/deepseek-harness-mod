/** Browser entry for the MCP connectors card. */
import type { Context } from '@deepseek-ai/cordis'
import { mountConnectors } from './mount.ts'

export { inject } from './mount.ts'
export type { ConnectorsCardInjected, ConnectorsRow, ConnectorsState } from './connectors-card-controller.ts'
export type { ConnectorsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { connectors: import('./locales.ts').ConnectorsKey }
}

/**
 * Mount the card under the connectors bundle's Plugins page.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: Context): void {
  mountConnectors(ctx)
}
