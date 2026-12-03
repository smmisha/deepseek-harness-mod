/** Browser entry for the IM bridge card. */
import type { Context } from '@deepseek-ai/cordis'
import imRemote from '@deepseek-ai/dsh-im/remote'
import { mountImCard } from './mount.ts'

export { inject } from './mount.ts'
export type { ImCardInjected, ImCardState, ImSelection } from './im-card-controller.ts'
export type { ImKey } from './locales.ts'

/**
 * Mount the card under the IM bundle's Plugins page.
 * @param ctx - browser plugin context.
 * @returns disposer withdrawing the Remote contribution with the card.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountImCard(ctx, imRemote)
}
