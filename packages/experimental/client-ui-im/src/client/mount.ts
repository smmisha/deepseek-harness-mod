/** Plugins-page card listing and managing IM bridge connections. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-im/remote'
import { ImCard } from './ImCard.tsx'
import { ImCardController } from './im-card-controller.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'

/** Bundle package name that keys the card on its Plugins page. */
export const BUNDLE = '@deepseek-ai/dsh-im-bundle'

/** Services the card needs: the mounted bridge Remote, slots, and locale. */
export const inject = ['remote', 'slots', 'locale']

/**
 * Register the card's dictionaries, state, and Plugins-page contribution.
 * The returned state lives until the plugin fiber disposes.
 * @param ctx - browser plugin context.
 * @param contribution - generated Remote definitions of the IM bridge package.
 * @returns disposer withdrawing the Remote contribution with the card.
 */
export async function mountImCard(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'im: dictionaries')
  const unmountRemote = await ctx.remote.$mount(contribution)
  // The bridge namespace arrives with the Remote contribution mounted above.
  ctx.inject(['remote.im'], (child) => {
    const controller = new ImCardController({ remote: child.remote.im, logger: child.logger })
    child.effect(() => () => { controller.dispose() }, 'im: card state')
    child.slots.inject('plugins.bundle.config', () => child.slots.register({
      name: 'plugins.bundle.config', key: BUNDLE, locale: NS, inject: () => controller.inject(),
    }, ImCard))
  })
  return async () => { await unmountRemote() }
}
