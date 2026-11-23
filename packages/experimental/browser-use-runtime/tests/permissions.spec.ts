/**
 * Behavior pins for the browser action guard: the classification vocabulary,
 * navigation host tracking, the payment heuristic, and the ordered
 * grant/approval sequence that decides whether a page-changing call runs.
 */

import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { unsupportedModel, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  authorizeBrowserAction,
  classifyBrowserAction,
  looksLikePayment,
  pageUrlOf,
} from '../src/permissions.ts'
import type {
  BrowserActionGuardOptions,
  BrowserApprovalOutcome,
  BrowserApprovalPort,
  BrowserApprovalQuestion,
  BrowserPermissionPort,
} from '../src/permissions.ts'

/** Operations the guard treats as read or navigation, pinned independently of the module's private set. */
const READ_OPERATIONS = [
  'navigate_page', 'new_page', 'close_page', 'select_page', 'list_pages', 'take_snapshot', 'take_screenshot',
  'wait_for', 'list_network_requests', 'get_network_request', 'list_console_messages', 'get_console_message',
  'performance_start_trace', 'performance_stop_trace', 'performance_analyze_insight',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

/** An approval capability that records each question and returns a fixed outcome. */
function approver(outcome: BrowserApprovalOutcome, asked: BrowserApprovalQuestion[] = []): BrowserApprovalPort {
  return {
    request: async (question) => {
      asked.push(question)
      return outcome
    },
  }
}

/** A grant store that records each lookup and returns a fixed decision. */
function permission(allows: boolean, lookups: string[] = []): BrowserPermissionPort {
  return {
    allows: (host, kind) => {
      lookups.push(`${host}/${kind}`)
      return allows
    },
  }
}

/** One live Agent plus the guard options the provider supplies around it. */
async function fixture(options: {
  service?: BrowserPermissionPort
  approval?: BrowserApprovalPort
  host?: string
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const fiber = ctx.plugin(() => {})
  const session = Session.create(SessionId('browser-action'))
  const agent: Agent = {
    id: session.id, session, ctx: fiber.ctx, options: {}, status: 'idle',
    model: unsupportedModel(),
    inbox: unsupportedInbox(), send() {}, followup() {}, inject() {}, cancel() {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(undefined),
  }
  ctx.agents.register(agent)
  const hosts = new Map<Agent, string>()
  if (options.host !== undefined) hosts.set(agent, options.host)
  if (options.approval !== undefined) ctx.provide('approval', options.approval)
  const authors = (name: string, args: unknown = {}): BrowserActionGuardOptions => ({
    ctx,
    agent,
    exec: { name, arguments: args, callId: ToolCallId(`call-${name}`), signal: new AbortController().signal },
    service: options.service,
    hostFor: owner => hosts.get(owner),
    rememberHost: (owner, host) => { hosts.set(owner, host) },
  })
  return {
    ctx,
    agent,
    hosts,
    authorize: (name: string, args?: unknown) => authorizeBrowserAction(authors(name, args)),
    options: authors,
  }
}

describe('classifyBrowserAction', () => {
  it('leaves every read and navigation operation unguarded, with or without the server namespace', () => {
    for (const operation of READ_OPERATIONS) {
      expect(classifyBrowserAction(operation, {})).toBeUndefined()
      expect(classifyBrowserAction(`mcp__browser-fixture__${operation}`, {})).toBeUndefined()
    }
  })

  it('maps pointer and form operations to the page kind', () => {
    for (const operation of ['click', 'fill', 'fill_form', 'press_key', 'hover']) {
      expect(classifyBrowserAction(operation, {})).toBe('page')
    }
    expect(classifyBrowserAction('mcp__browser-fixture__click', {})).toBe('page')
  })

  it('maps file and script operations to their own kinds', () => {
    expect(classifyBrowserAction('upload_file', {})).toBe('upload')
    expect(classifyBrowserAction('download_file', {})).toBe('download')
    expect(classifyBrowserAction('download', {})).toBe('download')
    expect(classifyBrowserAction('evaluate_script', {})).toBe('script')
  })

  it('fails closed for an operation outside the known vocabulary', () => {
    expect(classifyBrowserAction('mcp__browser-fixture__experimental_op', {})).toBe('page')
  })
})

describe('pageUrlOf', () => {
  it('reads the host from a direct or nested navigation URL, lowercased', () => {
    expect(pageUrlOf('navigate_page', { url: 'https://Example.COM:8443/dashboard?tab=1' })).toBe('example.com')
    expect(pageUrlOf('mcp__browser-fixture__new_page', { url: 'http://sub.example.test/' })).toBe('sub.example.test')
    expect(pageUrlOf('navigate_page', { params: { url: 'https://nested.example/path' } })).toBe('nested.example')
    expect(pageUrlOf('navigate_page', { url: { url: 'https://wrapped.example/' } })).toBe('wrapped.example')
  })

  it('reports no host for other operations, missing text, and unusable URLs', () => {
    expect(pageUrlOf('take_snapshot', { url: 'https://example.com/' })).toBeUndefined()
    expect(pageUrlOf('navigate_page', {})).toBeUndefined()
    expect(pageUrlOf('navigate_page', null)).toBeUndefined()
    expect(pageUrlOf('navigate_page', 'https://example.com/')).toBeUndefined()
    expect(pageUrlOf('navigate_page', { url: '/relative' })).toBeUndefined()
    expect(pageUrlOf('navigate_page', { url: 'not a url' })).toBeUndefined()
    expect(pageUrlOf('navigate_page', { url: 'ftp://example.com/file' })).toBeUndefined()
    expect(pageUrlOf('navigate_page', { wrapper: { inner: { url: 'https://too.deep/' } } })).toBeUndefined()
  })
})

describe('looksLikePayment', () => {
  it('detects payment wording in the operations that can spend money', () => {
    expect(looksLikePayment('click', { element: 'Pay now' })).toBe(true)
    expect(looksLikePayment('mcp__browser-fixture__fill', { value: '4111 card number' })).toBe(true)
    expect(looksLikePayment('fill_form', { fields: [{ value: '付款' }] })).toBe(true)
    expect(looksLikePayment('evaluate_script', { script: 'await checkout()' })).toBe(true)
  })

  it('ignores payment wording in other operations and in arguments without strings', () => {
    expect(looksLikePayment('navigate_page', { url: 'https://pay.example.com/' })).toBe(false)
    expect(looksLikePayment('click', {})).toBe(false)
    expect(looksLikePayment('click', { index: 1, element: null })).toBe(false)
    expect(looksLikePayment('click', { element: 'Submit' })).toBe(false)
  })

  it('stops scanning arguments past the bounded nesting depth', () => {
    expect(looksLikePayment('click', { a: { b: { c: { d: { word: 'pay' } } } } })).toBe(false)
  })
})

describe('authorizeBrowserAction', () => {
  it('lets read and navigation calls through without a grant or a prompt', async () => {
    const lookups: string[] = []
    const asked: BrowserApprovalQuestion[] = []
    const { authorize, agent, hosts } = await fixture({
      service: permission(false, lookups), approval: approver('allowed-once', asked),
    })
    await expect(authorize('take_snapshot')).resolves.toBeUndefined()
    await expect(authorize('mcp__browser-fixture__navigate_page', { url: 'https://Example.com/dashboard' })).resolves.toBeUndefined()
    expect(hosts.get(agent)).toBe('example.com')
    expect(lookups).toEqual([])
    expect(asked).toEqual([])
  })

  it('refuses a payment intent without consulting a grant or asking for approval', async () => {
    const lookups: string[] = []
    const asked: BrowserApprovalQuestion[] = []
    const { authorize } = await fixture({
      service: permission(false, lookups), approval: approver('allowed-once', asked),
    })
    await expect(authorize('click', { element: 'Buy now' })).rejects.toThrow(/payments themselves/)
    expect(lookups).toEqual([])
    expect(asked).toEqual([])
  })

  it('allows a page action when the composition has no grant store', async () => {
    const { authorize } = await fixture({ approval: approver('rejected') })
    await expect(authorize('click', { element: 'Submit' })).resolves.toBeUndefined()
  })

  it('allows a page action a stored grant covers', async () => {
    const lookups: string[] = []
    const asked: BrowserApprovalQuestion[] = []
    const { authorize } = await fixture({
      service: permission(true, lookups), approval: approver('rejected', asked), host: 'example.com',
    })
    await expect(authorize('fill', { value: 'Ada' })).resolves.toBeUndefined()
    expect(lookups).toEqual(['example.com/page'])
    expect(asked).toEqual([])
  })

  it('fails closed without a prompt when no approval service is composed', async () => {
    const { authorize } = await fixture({ service: permission(false) })
    await expect(authorize('click', { element: 'Submit' }))
      .rejects.toThrow('Nothing was done: the browser action is not permitted.')
  })

  it('asks for one-shot approval with the page host and proceeds only when it is granted', async () => {
    const lookups: string[] = []
    const asked: BrowserApprovalQuestion[] = []
    const { authorize, agent } = await fixture({
      service: permission(false, lookups), approval: approver('allowed-once', asked),
    })
    await expect(authorize('click', { element: 'Submit' })).resolves.toBeUndefined()
    expect(lookups).toEqual(['/page'])
    expect(asked).toHaveLength(1)
    expect(asked[0]?.agent).toBe(agent)
    expect(asked[0]).toMatchObject({
      toolName: 'click',
      callId: ToolCallId('call-click'),
      reason: 'Allow page on this page?',
      displayReason: { en: 'Allow page on this page?' },
    })
    expect(asked[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('uses the host a navigation call remembered', async () => {
    const asked: BrowserApprovalQuestion[] = []
    const { authorize } = await fixture({
      service: permission(false), approval: approver('rejected', asked),
    })
    await expect(authorize('navigate_page', { url: 'https://Example.com/deep' })).resolves.toBeUndefined()
    await expect(authorize('evaluate_script', { script: 'return 1' })).rejects.toThrow(/script access on example.com/)
    expect(asked[0]?.reason).toBe('Allow script on example.com?')
  })

  it('refuses with a distinct actionable error for each non-grant outcome', async () => {
    const message = async (outcome: BrowserApprovalOutcome): Promise<string> => {
      const { authorize } = await fixture({ service: permission(false), approval: approver(outcome) })
      try {
        await authorize('click', { element: 'Submit' })
        throw new Error('expected the browser action to be refused')
      } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    await expect(message('rejected')).resolves.toBe('The user rejected page access on this page. Nothing was done.')
    await expect(message('cancelled')).resolves.toBe('Approval for page access on this page was cancelled. Nothing was done.')
    await expect(message('unavailable')).resolves.toBe('No approval channel answered for page access on this page. Nothing was done.')
  })

  it('fails closed when the approval seam answers outside its outcome vocabulary', async () => {
    const { authorize } = await fixture({ service: permission(false), approval: approver('bogus' as never) })
    await expect(authorize('click', { element: 'Submit' }))
      .rejects.toThrow('The approval seam answered outside its outcome vocabulary. Nothing was done.')
  })
})
