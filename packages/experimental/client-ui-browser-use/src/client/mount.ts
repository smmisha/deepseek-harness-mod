/** Plugins-page card listing and managing browser action permissions. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-browser-use-permissions/remote'
import { BrowserPermissionsCard } from './BrowserPermissionsCard.tsx'
import { BrowserPermissionsController } from './browser-permissions-controller.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'

/** Bundle package name that keys the card on its Plugins page. */
export const BUNDLE = '@deepseek-ai/dsh-browser-use-bundle'

/** Services the card needs: the mounted permission Remote, slots, and locale. */
export const inject = ['remote', 'slots', 'locale']

/**
 * Register the card's dictionaries, state, and Plugins-page contribution.
 * The returned state lives until the plugin fiber disposes.
 * @param ctx - browser plugin context.
 * @param contribution - generated Remote definitions of the permission package.
 * @returns disposer withdrawing the Remote contribution with the card.
 */
export async function mountBrowserPermissionsCard(
  ctx: Context,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'browserPermissions: dictionaries')
  const unmountRemote = await ctx.remote.$mount(contribution)
  // The permission namespace arrives with the Remote contribution mounted above.
  ctx.inject(['remote.browserPermissions'], (child) => {
    const controller = new BrowserPermissionsController({
      remote: child.remote.browserPermissions,
      logger: child.logger,
    })
    child.effect(() => () => { controller.dispose() }, 'browserPermissions: card state')
    child.slots.inject('plugins.bundle.config', () => child.slots.register({
      name: 'plugins.bundle.config', key: BUNDLE, locale: NS, inject: () => controller.inject(),
    }, BrowserPermissionsCard))
  })
  return async () => { await unmountRemote() }
}
