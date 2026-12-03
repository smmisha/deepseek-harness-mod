import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationMatch, ConversationNodeDefinition, TurnReasoningLimitNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { chatNode, lastTurnStep, turnNoticeAnchor } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Turn stopped by the loop's reasoning-phase ceiling. */
    'turn-reasoning-limit': TurnReasoningLimitNode
  }
}

interface TurnReasoningLimitState {
  readonly turn: number
  readonly seq: number
  readonly time: number
  readonly limit: 'seconds' | 'tokens'
  readonly value: number
}

function stateFrom(match: ConversationMatch): TurnReasoningLimitState | undefined {
  if (match.event.type !== 'turn/end' || match.event.data.reason.kind !== 'reasoning-limit') return undefined
  const { turn, reason } = match.event.data
  return { turn, seq: match.event.seq, time: match.event.time, limit: reason.limit, value: reason.value }
}

/** Notice Definition for a turn the loop's reasoning ceiling stopped. */
export const turnReasoningLimitDefinition: ConversationNodeDefinition<TurnReasoningLimitState> = {
  kind: 'turn-reasoning-limit',
  target: 'chat',
  match: (event) => {
    if (event.type === 'turn/end' && event.data.reason.kind === 'reasoning-limit') {
      return { id: String(event.data.turn), role: 'start' }
    }
    return null
  },
  start: (_context, match) => {
    const state = stateFrom(match)
    if (state === undefined) throw new Error('turn-reasoning-limit start requires a reasoning-limit turn/end')
    return state
  },
  update: context => context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    const node: TurnReasoningLimitNode = {
      kind: 'turn-reasoning-limit',
      seq: state.seq,
      time: state.time,
      turn: state.turn,
      step: lastTurnStep(context),
      limit: state.limit,
      value: state.value,
    }
    return chatNode(context, 'turn-reasoning-limit', turnNoticeAnchor(context, state.seq), node, { groupTree: 'turn' })
  },
}

/**
 * Register the reasoning-limit turn-end notice contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerTurnReasoningLimitConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(turnReasoningLimitDefinition)
}
