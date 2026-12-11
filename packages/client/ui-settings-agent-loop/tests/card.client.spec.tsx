// @vitest-environment jsdom
/** The agent-loop page as the Plugins page renders it: its one-liner and its one field. */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsFieldState, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import { AgentLoopCard, type AgentLoopCardProps } from '../src/client/AgentLoopCard.tsx'
import type { AgentLoopCardState } from '../src/client/agent-loop-card-controller.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en) => en[key]

const settled: SettingsFormShell = { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }

function field(text: string, rest: Partial<SettingsFieldState> = {}): SettingsFieldState {
  return { text, overridden: false, invalid: false, ...rest }
}

function renderCard(state: Partial<AgentLoopCardState> = {}, view: 'summary' | 'page' = 'page') {
  const store = createSnapshotStore<AgentLoopCardState>({
    ...settled, maxParallelToolCalls: field('10'), maxReasoningSeconds: field('0'), maxReasoningTokens: field('0'), ...state,
  })
  const actions = { edit: vi.fn(), resetField: vi.fn(), save: vi.fn(), discard: vi.fn() }
  const props = { ...actions, view, t, useAgentLoopCard: bindSnapshotSelector(store) } as AgentLoopCardProps
  render(<AgentLoopCard {...props} />)
  return actions
}

describe('AgentLoopCard', () => {
  it('renders its fields only in the page view', () => {
    renderCard({}, 'summary')

    expect(document.body.textContent).toBe(en.description)
    expect(screen.queryByLabelText(en.maxParallel)).toBeNull()
    expect(screen.queryByLabelText(en.maxReasoningSeconds)).toBeNull()
    expect(screen.queryByLabelText(en.maxReasoningTokens)).toBeNull()
  })

  it('stages and saves every field it owns', () => {
    const actions = renderCard({ dirty: true })

    fireEvent.change(screen.getByLabelText(en.maxParallel), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText(en.maxReasoningSeconds), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText(en.maxReasoningTokens), { target: { value: '900' } })
    fireEvent.click(screen.getByRole('button', { name: en.save }))

    expect(actions.edit).toHaveBeenCalledWith('maxParallelToolCalls', '2')
    expect(actions.edit).toHaveBeenCalledWith('maxReasoningSeconds', '30')
    expect(actions.edit).toHaveBeenCalledWith('maxReasoningTokens', '900')
    expect(actions.save).toHaveBeenCalledOnce()
  })

  it('stages a reset for each field it owns', () => {
    const actions = renderCard({
      maxParallelToolCalls: field('2', { overridden: true }),
      maxReasoningSeconds: field('30', { overridden: true }),
      maxReasoningTokens: field('900', { overridden: true }),
    })

    const resets = screen.getAllByRole('button', { name: en.reset })
    for (const reset of resets) fireEvent.click(reset)

    expect(actions.resetField).toHaveBeenCalledWith('maxParallelToolCalls')
    expect(actions.resetField).toHaveBeenCalledWith('maxReasoningSeconds')
    expect(actions.resetField).toHaveBeenCalledWith('maxReasoningTokens')
  })

  it('shows the invalid hint under a ceiling and keeps the save unavailable', () => {
    renderCard({ maxReasoningTokens: field('ten thousand', { invalid: true }) })

    expect(screen.getByLabelText(en.maxReasoningTokens).getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(en.invalidNumber)).toBeDefined()
  })

  it('says the plugin is not loaded while its namespace is unavailable, and disables the fields while the document is read-only', () => {
    renderCard({ available: false })
    expect(screen.getByRole('status').textContent).toBe(en.unavailable)
    cleanup()

    renderCard({ writable: false })
    expect(screen.getByRole('status').textContent).toBe(en.readOnly)
    expect(screen.getByLabelText(en.maxParallel)).toHaveProperty('disabled', true)
    expect(screen.getByLabelText(en.maxReasoningSeconds)).toHaveProperty('disabled', true)
    expect(screen.getByLabelText(en.maxReasoningTokens)).toHaveProperty('disabled', true)
  })
})
