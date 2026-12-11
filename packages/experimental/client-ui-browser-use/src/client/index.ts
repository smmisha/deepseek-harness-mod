/** Browser entry for the browser permissions card. */
import type { Context } from '@deepseek-ai/cordis'
import browserPermissionsRemote from '@deepseek-ai/dsh-browser-use-permissions/remote'
import { mountBrowserPermissionsCard } from './mount.ts'

export { inject } from './mount.ts'
export type {
  BrowserGrantTerm, BrowserPermissionsCardInjected, BrowserPermissionsPhase, BrowserPermissionsState,
} from './browser-permissions-controller.ts'
export type { BrowserPermissionsKey } from './locales.ts'

/**
 * Mount the card under the browser use bundle's Plugins page.
 * @param ctx - browser plugin context.
 * @returns disposer withdrawing the Remote contribution with the card.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountBrowserPermissionsCard(ctx, browserPermissionsRemote)
}
