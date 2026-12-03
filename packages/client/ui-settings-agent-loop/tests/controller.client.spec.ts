import { describe, expect, it, vi } from 'vitest'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { stubConfigForm, type StubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { AgentLoopCardController, type AgentLoopSettings } from '../src/client/agent-loop-card-controller.ts'

/** Make the stub behave like a Host that accepts every write. */
function acceptWrites<T>(host: StubConfigForm<T>): void {
  const section = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().value as object })
  const layer = (): Record<string, unknown> => ({ ...host.scope.getSnapshot().user as object })
  host.set.mockImplementation((field: string, value: unknown) => {
    host.publish({ value: { ...section(), [field]: value } as T, user: { ...layer(), [field]: value } })
  })
  host.mutate.mockImplementation((ops: readonly SettingsPathOpView[]) => {
    const value = { ...section() }
    const user = { ...layer() }
    for (const op of ops) {
      const field = op.path[0]!
      if (op.op === 'set') {
        value[field] = op.value
        user[field] = op.value
      } else {
        Reflect.deleteProperty(user, field)
        value[field] = (host.scope.getSnapshot().base as Record<string, unknown> | undefined)?.[field]
      }
    }
    host.publish({ value: value as T, user })
    return Promise.resolve(true)
  })
  host.unset.mockImplementation((field: string) => {
    const user = Object.fromEntries(Object.entries(layer()).filter(([key]) => key !== field))
    const base = host.scope.getSnapshot().base as Record<string, unknown> | undefined
    host.publish({ value: { ...section(), [field]: base?.[field] } as T, user })
  })
}

/** The card plugin's context, scripted down to the namespaces a card reaches. */
describe('AgentLoopCardController', () => {
  it('saves every field it owns', async () => {
    const host = stubConfigForm<AgentLoopSettings>()
    acceptWrites(host)
    const controller = new AgentLoopCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { maxParallelToolCalls: 10, maxReasoningSeconds: 0, maxReasoningTokens: 0 },
      base: { maxParallelToolCalls: 10, maxReasoningSeconds: 0, maxReasoningTokens: 0 },
      user: {},
    })
    const face = controller.inject()

    face.edit('maxParallelToolCalls', '4')
    face.edit('maxReasoningSeconds', '30')
    face.edit('maxReasoningTokens', '900')
    face.save()
    await vi.waitFor(() => {
      expect(host.mutate).toHaveBeenCalledWith([
        { op: 'set', path: ['maxParallelToolCalls'], value: 4 },
        { op: 'set', path: ['maxReasoningSeconds'], value: 30 },
        { op: 'set', path: ['maxReasoningTokens'], value: 900 },
      ], undefined)
    })

    expect(face.hooks.agentLoopCard.getSnapshot()).toMatchObject({
      dirty: false,
      maxParallelToolCalls: { text: '4', overridden: true },
      maxReasoningSeconds: { text: '30', overridden: true },
      maxReasoningTokens: { text: '900', overridden: true },
    })
  })

  it('saves an emptied ceiling as the inherited default', async () => {
    const host = stubConfigForm<AgentLoopSettings>()
    acceptWrites(host)
    const controller = new AgentLoopCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { maxParallelToolCalls: 10, maxReasoningSeconds: 30, maxReasoningTokens: 0 },
      base: { maxParallelToolCalls: 10, maxReasoningSeconds: 0, maxReasoningTokens: 0 },
      user: { maxReasoningSeconds: 30 },
    })
    const face = controller.inject()

    face.edit('maxReasoningSeconds', '')
    face.save()

    await vi.waitFor(() => { expect(host.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['maxReasoningSeconds'] }], undefined) })
    expect(face.hooks.agentLoopCard.getSnapshot()).toMatchObject({
      dirty: false,
      maxReasoningSeconds: { text: '0', overridden: false },
    })
  })

  it('keeps a non-numeric ceiling staged and refuses the save', async () => {
    const host = stubConfigForm<AgentLoopSettings>()
    acceptWrites(host)
    const controller = new AgentLoopCardController(host.scope)
    host.publish({
      status: 'ready',
      writable: true,
      value: { maxParallelToolCalls: 10, maxReasoningSeconds: 0, maxReasoningTokens: 0 },
      base: { maxParallelToolCalls: 10, maxReasoningSeconds: 0, maxReasoningTokens: 0 },
      user: {},
    })
    const face = controller.inject()

    face.edit('maxReasoningTokens', 'ten thousand')
    face.save()
    await Promise.resolve()

    expect(host.mutate).not.toHaveBeenCalled()
    expect(face.hooks.agentLoopCard.getSnapshot()).toMatchObject({
      dirty: true,
      invalid: true,
      maxReasoningTokens: { text: 'ten thousand', invalid: true },
    })
  })

  it('reports a read-only document so the card can disable its controls', () => {
    const host = stubConfigForm<AgentLoopSettings>()
    const controller = new AgentLoopCardController(host.scope)

    host.publish({ status: 'ready', writable: false, value: { maxParallelToolCalls: 10 } })

    expect(controller.inject().hooks.agentLoopCard.getSnapshot().writable).toBe(false)
  })
})
