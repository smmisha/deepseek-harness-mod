/**
 * IM bridge service: the `im` Remote the Plugins-page card talks to, wiring
 * durable state, platform adapters, Sessions, credentials, and permission
 * presets into one bridge runtime.
 * @module @deepseek-ai/dsh-im
 */

import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { dingtalkAdapter } from './dingtalk.ts'
import { discordAdapter } from './discord.ts'
import { feishuAdapter } from './feishu.ts'
import { qqAdapter } from './qq.ts'
import { slackAdapter } from './slack.ts'
import { telegramAdapter } from './telegram.ts'
import { wecomAdapter } from './wecom.ts'
import { weixinAdapter } from './weixin.ts'
import { IM_PERMISSION_PRESET, ImBridge } from './bridge.ts'
import { openImStore } from './state.ts'
import type { ImAdapter } from './types.ts'
import type {
  ImConnectOutcome, ImConnectRequest, ImDecideSenderRequest, ImPlatformId, ImPlatformInfo, ImStatus,
  ImWorkspaceOutcome, ImWorkspaceRequest,
} from './types.ts'

export type {
  ImConnectOutcome, ImConnectRequest, ImDecideSenderRequest, ImFieldSpec, ImPlatformId, ImPlatformInfo,
  ImSenderView, ImStatus, ImWorkspaceOutcome, ImWorkspaceRequest,
} from './types.ts'

/** Platforms the card lists, in DS Bot display order, with their adapters. */
const PLATFORM_ADAPTERS: readonly (readonly [ImPlatformId, ImAdapter])[] = [
  ['telegram', telegramAdapter],
  ['weixin', weixinAdapter],
  ['feishu', feishuAdapter],
  ['dingtalk', dingtalkAdapter],
  ['wecom', wecomAdapter],
  ['qq', qqAdapter],
  ['discord', discordAdapter],
  ['slack', slackAdapter],
]

/** Plugin configuration. */
export interface Config {
  /** Session workspace override; empty uses `<dsh home>/im/workspace`. */
  workspaceDir: string
  /** Whether stored connections reconnect when the plugin mounts. */
  autoConnect: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** IM bridge owner for the Plugins page. */
    im: ImBridgeService
  }
}

/** What initialization resolves once the store is open. */
interface BridgeReady {
  readonly bridge: ImBridge
  readonly close: () => Promise<void>
}

/** IM bridge service backing the generated `ctx.remote.im` namespace. */
export default class ImBridgeService extends TypertRemoteService {
  static inject = ['sessionController', 'credentials', 'agents', 'permissionPresets', 'storageDomain']
  static Config = z.object({
    workspaceDir: z.string().default(''),
    autoConnect: z.boolean().default(true),
  })

  private readonly ready: Promise<BridgeReady>

  /**
   * @param ctx - owning Host context.
   * @param config - resolved plugin configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'im', { namespace: 'im' })
    this.ready = this.initialize(ctx)
    ctx.effect(() => async () => { await this.dispose() }, 'im: bridge lifetime')
  }

  /**
   * Report the card snapshot.
   * @returns platforms, connections, sender decisions, and the workspace.
   */
  @Remote
  async status(): Promise<ImStatus> {
    return (await this.ready).bridge.status()
  }

  /**
   * Validate, store, and start one platform connection.
   * @param request - platform and submitted fields.
   * @returns the account or the failure text.
   */
  @Remote
  async connect(request: ImConnectRequest): Promise<ImConnectOutcome> {
    return await (await this.ready).bridge.connect(request)
  }

  /**
   * Stop and forget one platform connection.
   * @param platform - platform identity.
   */
  @Remote
  async disconnect(platform: ImPlatformId): Promise<void> {
    await (await this.ready).bridge.disconnect(platform)
  }

  /**
   * Approve or reject one sender.
   * @param request - platform, sender, and decision.
   */
  @Remote
  async decideSender(request: ImDecideSenderRequest): Promise<void> {
    await (await this.ready).bridge.decideSender(request)
  }

  /**
   * Persist the Session workspace the bridge creates IM Sessions in.
   * @param request - absolute directory, or '' to restore the default.
   * @returns whether the value was accepted.
   */
  @Remote
  async setWorkspace(request: ImWorkspaceRequest): Promise<ImWorkspaceOutcome> {
    const value = request.workspaceDir.trim()
    if (value !== '' && !isAbsolute(value)) {
      return { ok: false, message: 'The workspace must be an absolute directory.' }
    }
    await (await this.ready).bridge.setWorkspaceDir(value)
    return { ok: true }
  }

  /** Open the store and start stored connections. */
  private async initialize(ctx: Context): Promise<BridgeReady> {
    const opened = await openImStore(ctx)
    const bridge = new ImBridge({
      adapters: adaptersOf(),
      store: opened.store,
      sessions: {
        create: request => ctx.sessionController.create(request),
        prompt: async (request, signal) => ctx.sessionController.prompt(request, signal),
        wait: async (request, signal) => ctx.sessionController.wait(request, signal),
        cancel: request => ctx.sessionController.cancel(request),
      },
      credentials: {
        set: async (ref, value) => { await ctx.credentials.set(credentialRef(ref), value) },
        resolve: ref => ctx.credentials.resolve(credentialRef(ref)),
      },
      setPermissionPreset: (sessionId) => {
        const agent = ctx.agents.get(brandString<SessionId>(sessionId))
        if (agent === undefined) throw new Error('the IM Session did not stay active for its permission preset')
        ctx.permissionPresets.set(agent.session, IM_PERMISSION_PRESET)
      },
      logger: { warn: (message) => { ctx.logger.warn(message) } },
      defaultWorkspace: this.config.workspaceDir !== '' ? this.config.workspaceDir : defaultWorkspace(),
      platforms: platformInfos(),
      fetch: (input, init) => fetch(input, init),
    })
    if (this.config.autoConnect) void bridge.autoConnect()
    return { bridge, close: opened.close }
  }

  /** Stop transports and close the store. */
  private async dispose(): Promise<void> {
    const ready = await this.ready
    await ready.bridge.dispose()
    await ready.close()
  }
}

/** Default workspace under the harness home. */
function defaultWorkspace(): string {
  return join(resolveDshHome(), 'im', 'workspace')
}

/** Adapters this build ports. */
function adaptersOf(): ReadonlyMap<ImPlatformId, ImAdapter> {
  return new Map(PLATFORM_ADAPTERS)
}

/** Every listed platform with its availability and fields. */
function platformInfos(): readonly ImPlatformInfo[] {
  return PLATFORM_ADAPTERS.map(([id, adapter]) => ({ id, fields: adapter.fields, available: true }))
}
