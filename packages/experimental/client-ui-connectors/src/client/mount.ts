/** Plugins-page card listing and managing MCP servers through the existing manager. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { TypertRemoteContribution, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-mcp-oauth/remote'
import { ConnectorsCard } from './ConnectorsCard.tsx'
import { oauthController } from './oauth-controller.ts'
import {
  ConnectorsCardController, type ConnectorsHost, type ConnectorsSettings,
} from './connectors-card-controller.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'

/** Bundle package name that keys the card on its Plugins page. */
export const BUNDLE = '@deepseek-ai/dsh-connectors-bundle'

/** Loader row id whose settings document owns the managed servers. */
export const MCP_MANAGER_ROW = 'mcp-manager'

/** Services the card needs: the mounted manager Remote plus slots, locale, and the settings form. */
export const inject = ['remote', 'slots', 'locale', 'configForms']

/**
 * Register the card's dictionaries, state, and Plugins-page contribution.
 * The returned state lives until the plugin fiber disposes.
 * @param ctx - browser plugin context.
 * @param oauthRemote - generated Remote definitions of the OAuth sign-in package.
 * @returns disposer withdrawing the OAuth Remote contribution with the card.
 */
export async function mountConnectors(ctx: Context, oauthRemote: TypertRemoteContribution): Promise<() => Promise<void>> {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'connectors: dictionaries')
  const unmountRemote = await ctx.remote.$mount(oauthRemote)
  // The manager and credential namespaces arrive after the Remote contribution mounts.
  ctx.inject(['remote.mcpManager', 'remote.credentials'], (child) => {
    const manager = child.remote.mcpManager
    const credentials = child.remote.credentials
    const host: ConnectorsHost = {
      watch: signal => manager.watch(signal),
      restart: name => manager.restart(name),
      probe: (name, signal) => manager.probe(name, signal),
    }
    const oauth = child.get('remote.mcpOAuth') as TypertRemoteNamespaceMap['mcpOAuth'] | undefined
    const controller = new ConnectorsCardController({
      scope: child.configForms.get<ConnectorsSettings>(MCP_MANAGER_ROW),
      host,
      credentials: { set: (ref, value) => credentials.set(ref, value) },
      ...oauth === undefined ? {} : { oauth: oauthController(oauth) },
      logger: child.logger,
    })
    child.effect(() => async () => { await controller.dispose() }, 'connectors: card state')
    child.slots.inject('plugins.bundle.config', () => child.slots.register({
      name: 'plugins.bundle.config', key: BUNDLE, locale: NS, inject: () => controller.inject(),
    }, ConnectorsCard))
  })
  return async () => { await unmountRemote() }
}
