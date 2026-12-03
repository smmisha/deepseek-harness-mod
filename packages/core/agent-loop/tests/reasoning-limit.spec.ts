/** Reasoning-phase ceilings configured on the agent-loop driver. */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type TurnEndReason } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, textResponse, type SpeechStream } from './mock-adapter.ts'

afterEach(() => { vi.useRealTimers() })

/** Boot the loop over the mock adapter with the reasoning ceilings under test. */
async function harness(
  adapter: MockAdapter,
  limits: { maxReasoningSeconds?: number; maxReasoningTokens?: number } = {},
) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [], ...limits })
  ctx.llm.registerAdapter(['mock'], adapter)
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

/** Wait for the agent's next transition to idle after a waking send. */
function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  const settled = Promise.withResolvers<undefined>()
  return { promise: settled.promise, resolve: () => { settled.resolve(undefined) } }
}

function reasoningStart(): StreamChunk {
  return { type: 'block-start', index: 0, blockType: 'reasoning' }
}

function reasoningDelta(text: string): StreamChunk {
  return { type: 'reasoning-delta', index: 0, text }
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text },
    { type: 'block-end', index: 1, block: { type: 'text', text } },
  ]
}

function turnReasons(agent: Agent): TurnEndReason[] {
  return agent.session.snapshotEvents().flatMap(event => event.type === 'turn/end' ? [event.data.reason] : [])
}

function assistantMessages(agent: Agent) {
  return agent.session.snapshotEvents().flatMap(event => event.type === 'assistant/message' ? [event] : [])
}

/** The events the loop settles for the interrupted attempt. */
function assistantSettlements(agent: Agent) {
  return agent.session.snapshotEvents().flatMap(event =>
    event.type === 'assistant/message' || event.type === 'assistant/attempt' ? [event] : [])
}

describe('reasoning limits', () => {
  it('stops a call whose reasoning exceeds the seconds ceiling and keeps the partial prefix as interrupted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const delivered = deferred()
    const release = deferred()
    let closed = false
    const stream: SpeechStream = (async function* () {
      try {
        yield reasoningStart()
        yield reasoningDelta('weighing options')
        delivered.resolve()
        await release.promise
        yield reasoningDelta(' still weighing')
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        closed = true
      }
    })()
    const ctx = await harness(new MockAdapter([stream]), { maxReasoningSeconds: 5 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-seconds'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await delivered.promise
    vi.setSystemTime(Date.now() + 6_000)
    release.resolve()
    await waitForIdle(ctx, agent)

    expect(closed).toBe(true)
    expect(turnReasons(agent)).toEqual([{ kind: 'reasoning-limit', limit: 'seconds', value: 5 }])
    const [message] = assistantMessages(agent)
    expect(message?.data.interrupted).toBe(true)
    expect(message?.data.message.content).toEqual([
      { type: 'reasoning', text: 'weighing options still weighing' },
    ])
  })

  it('stops a call whose estimated reasoning tokens reach the token ceiling', async () => {
    const stream: SpeechStream = (async function* () {
      yield reasoningStart()
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
      yield reasoningDelta('12345678')
      yield reasoningDelta('abcdefghijklmnopqrstuvwxyz123456')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const ctx = await harness(new MockAdapter([stream]), { maxReasoningTokens: 10 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-tokens'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'reasoning-limit', limit: 'tokens', value: 10 }])
    const [message] = assistantMessages(agent)
    expect(message?.data.usage).toEqual({ inputTokens: 3, outputTokens: 2 })
    expect(message?.data.message.content).toEqual([
      { type: 'reasoning', text: '12345678abcdefghijklmnopqrstuvwxyz123456' },
    ])
  })

  it('carries adapter replay state on the interrupted settlement', async () => {
    const replayState = { response: { id: 'response-1' } }
    const stream: SpeechStream = (async function* () {
      yield reasoningStart()
      yield { type: 'finish', reason: { kind: 'stop' }, replayState }
      yield reasoningDelta('late reasoning')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const ctx = await harness(new MockAdapter([stream]), { maxReasoningTokens: 1 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-replay'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'reasoning-limit', limit: 'tokens', value: 1 }])
    const [message] = assistantMessages(agent)
    expect(message?.data.message.source).toMatchObject({ replayState })
  })

  it('leaves the call untouched when both ceilings are disabled', async () => {
    const chunks: StreamChunk[] = [
      reasoningStart(),
      reasoningDelta('a'.repeat(400)),
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'a'.repeat(400) } },
      ...textChunks('done'),
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const ctx = await harness(new MockAdapter([chunks]))
    const agent = await ctx.agentLoop.create(SessionId('reasoning-disabled'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'completed' }])
    const [message] = assistantMessages(agent)
    expect(message?.data.interrupted).toBeUndefined()
    expect(message?.data.message.content).toEqual([
      { type: 'reasoning', text: 'a'.repeat(400) },
      { type: 'text', text: 'done' },
    ])
  })

  it('counts visible text as reasoning-free', async () => {
    const chunks: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'long visible answer' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'long visible answer' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const ctx = await harness(new MockAdapter([chunks]), { maxReasoningTokens: 1, maxReasoningSeconds: 1 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-text'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'completed' }])
    expect(assistantMessages(agent)[0]?.data.interrupted).toBeUndefined()
  })

  it('treats a tool-call delta as visible output and never as reasoning', async () => {
    const callId = ToolCallId('c1')
    const chunks: StreamChunk[] = [
      reasoningStart(),
      reasoningDelta('abc'),
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'abc' } },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: callId, name: 'echo', argumentsDelta: '{"text":"ping"}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'echo', arguments: '{"text":"ping"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const ctx = await harness(new MockAdapter([chunks, textResponse('done')]), { maxReasoningTokens: 1, maxReasoningSeconds: 1 })
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echo back',
      parameters: { text: { type: 'string' } },
      async execute(args) {
        return [{ type: 'text', text: `echo: ${args.text}` }]
      },
    }))
    const agent = await ctx.agentLoop.create(SessionId('reasoning-tool-delta'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'completed' }])
    expect(assistantMessages(agent)[0]?.data.interrupted).toBeUndefined()
    expect(assistantMessages(agent)[0]?.data.message.content).toContainEqual(expect.objectContaining({ type: 'tool-call' }))
  })

  it('resets the reasoning clock for each model call in a turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const firstDelivered = deferred()
    const firstRelease = deferred()
    const secondDelivered = deferred()
    const secondRelease = deferred()
    const call = (delivered: ReturnType<typeof deferred>, release: ReturnType<typeof deferred>): SpeechStream =>
      (async function* () {
        yield reasoningStart()
        yield reasoningDelta('first thought')
        delivered.resolve()
        await release.promise
        yield* textChunks('answer')
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    const ctx = await harness(
      new MockAdapter([call(firstDelivered, firstRelease), call(secondDelivered, secondRelease)]),
      { maxReasoningSeconds: 5 },
    )
    const agent = await ctx.agentLoop.create(SessionId('reasoning-per-call'), { provider: 'mock', model: 'mock' })
    let steps = 0
    ctx.on('session/event', (_session, event) => { if (event.type === 'step/end') steps++ })
    ctx.on('agent/turn-stopping', ({ agent: subject }) => {
      if (steps < 2) subject.steer(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }))
    })

    send(agent, 'go')
    await firstDelivered.promise
    vi.setSystemTime(Date.now() + 3_000)
    firstRelease.resolve()
    await secondDelivered.promise
    vi.setSystemTime(Date.now() + 3_000)
    secondRelease.resolve()
    await waitForIdle(ctx, agent)

    expect(steps).toBe(2)
    expect(turnReasons(agent)).toEqual([{ kind: 'completed' }])
    expect(assistantMessages(agent)).toHaveLength(2)
  })

  it('records an attempt rather than a message when only whitespace reasoning streamed', async () => {
    const stream: SpeechStream = (async function* () {
      yield reasoningStart()
      yield reasoningDelta('    ')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const ctx = await harness(new MockAdapter([stream]), { maxReasoningTokens: 1 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-empty'), { provider: 'mock', model: 'mock' })

    send(agent, 'go')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([{ kind: 'reasoning-limit', limit: 'tokens', value: 1 }])
    expect(assistantMessages(agent)).toEqual([])
    expect(assistantSettlements(agent).map(event => event.type)).toEqual(['assistant/attempt'])
  })

  it('serves the next request in the same session after a reasoning stop', async () => {
    const stream: SpeechStream = (async function* () {
      yield reasoningStart()
      yield reasoningDelta('over the budget')
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
    const ctx = await harness(new MockAdapter([stream, textResponse('second')]), { maxReasoningTokens: 1 })
    const agent = await ctx.agentLoop.create(SessionId('reasoning-next'), { provider: 'mock', model: 'mock' })

    send(agent, 'first')
    await waitForIdle(ctx, agent)
    send(agent, 'second')
    await waitForIdle(ctx, agent)

    expect(turnReasons(agent)).toEqual([
      { kind: 'reasoning-limit', limit: 'tokens', value: 1 },
      { kind: 'completed' },
    ])
    const messages = assistantMessages(agent)
    expect(messages.at(-1)?.data.message.content).toEqual([{ type: 'text', text: 'second' }])
  })
})
