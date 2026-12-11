/**
 * Authorization for browser MCP tool calls: classify what a call changes,
 * remember the page host it runs on, refuse payment intents, and ask the
 * approval seam for a one-shot grant no stored site grant covers.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDispatchExecution } from '@deepseek-ai/dsh-tools'
import type { BrowserActionKind } from '@deepseek-ai/dsh-browser-use-permissions/types'

/** Operations that read or navigate the page and never need a grant. */
const READ_OPERATIONS: ReadonlySet<string> = new Set([
  'navigate_page',
  'new_page',
  'close_page',
  'select_page',
  'list_pages',
  'take_snapshot',
  'take_screenshot',
  'wait_for',
  'list_network_requests',
  'get_network_request',
  'list_console_messages',
  'get_console_message',
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/** Operations that change the page; every unrecognized operation is treated the same way. */
const PAGE_OPERATIONS: ReadonlySet<string> = new Set(['click', 'fill', 'fill_form', 'press_key', 'hover'])

/** Operations whose `url` argument names the host the browser is on afterwards. */
const NAVIGATION_OPERATIONS: ReadonlySet<string> = new Set(['navigate_page', 'new_page'])

/** Operations whose argument text can name a payment intent. */
const PAYMENT_OPERATIONS: ReadonlySet<string> = new Set(['click', 'fill', 'fill_form', 'evaluate_script'])

/**
 * Payment wording matched case-insensitively as substrings, so element labels,
 * selectors, and script bodies all count. `pay` therefore also matches
 * `payment`, `paypal`, and `payload`; the scan deliberately errs toward refusing.
 */
const PAYMENT_TERMS: readonly string[] = [
  'pay', 'payment', 'checkout', 'purchase', 'buy now', 'card number', 'cvv', 'iban', '支付', '付款', '结算', '购买',
]

/** Deepest argument nesting the payment scan walks; a form's field values sit inside it. */
const MAX_ARGUMENT_DEPTH = 4

/** Refusal for an action that neither a stored grant nor an approval allows. */
const NOT_PERMITTED = 'Nothing was done: the browser action is not permitted.'

/** Refusal for a call whose argument text names a payment. */
const PAYMENT_REFUSED = 'The user makes payments themselves. This browser action looks like a payment, so nothing was done: ask the user to complete the payment outside the browser.'

/**
 * Read the MCP operation a tool name publishes, dropping its `mcp__<server>__` namespace.
 * @param toolName - full MCP tool name or its bare operation name.
 * @returns the operation name the MCP server publishes.
 */
function operationOf(toolName: string): string {
  const separator = toolName.lastIndexOf('__')
  return separator === -1 ? toolName : toolName.slice(separator + 2)
}

/**
 * Classify one browser tool call by the action it performs. The operation name
 * alone decides the kind: read and navigation operations return `undefined`,
 * and any operation outside the known vocabulary fails closed as a page change.
 * `arguments` stays in the signature so callers pass one call record and a
 * future argument-dependent kind does not change the exported signature.
 * @param toolName - MCP tool name, with or without its `mcp__<server>__` namespace.
 * @param _arguments - parsed tool-call arguments; unused by the current vocabulary.
 * @returns the action kind a grant must cover, or `undefined` when the call needs none.
 */
export function classifyBrowserAction(toolName: string, _arguments: unknown): BrowserActionKind | undefined {
  const operation = operationOf(toolName)
  if (READ_OPERATIONS.has(operation)) return undefined
  if (PAGE_OPERATIONS.has(operation)) return 'page'
  if (operation === 'upload_file') return 'upload'
  if (operation === 'download_file' || operation === 'download') return 'download'
  if (operation === 'evaluate_script') return 'script'
  return 'page'
}

/**
 * Find the navigation URL in parsed arguments, at the top level or one wrapping
 * object deep (`{ url }`, `{ url: { url } }`, `{ params: { url } }`), which
 * covers providers that nest their tool arguments.
 * @param value - parsed argument value to search.
 * @param depth - current nesting depth; only the arguments object and its immediate children are searched.
 * @returns the first `url` string, or `undefined` when none is present.
 */
function urlArgumentOf(value: unknown, depth: number): string | undefined {
  if (depth > 1 || typeof value !== 'object' || value === null) return undefined
  const direct = (value as { url?: unknown }).url
  if (typeof direct === 'string') return direct
  for (const entry of Object.values(value)) {
    const nested = urlArgumentOf(entry, depth + 1)
    if (nested !== undefined) return nested
  }
  return undefined
}

/**
 * Read the page host a navigation call opens. Only `navigate_page` and
 * `new_page` target a URL, and only an absolute HTTP(S) URL has a host.
 * @param toolName - MCP tool name, with or without its `mcp__<server>__` namespace.
 * @param args - parsed tool-call arguments.
 * @returns the lowercased host name, or `undefined` when the call is not a navigation or carries no usable URL.
 */
export function pageUrlOf(toolName: string, args: unknown): string | undefined {
  if (!NAVIGATION_OPERATIONS.has(operationOf(toolName))) return undefined
  const raw = urlArgumentOf(args, 0)
  if (raw === undefined || !URL.canParse(raw)) return undefined
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return url.hostname.toLowerCase()
}

/**
 * Collect every string reachable from a parsed argument value.
 * @param value - parsed argument value at any nesting depth.
 * @param depth - current nesting depth, bounded by {@link MAX_ARGUMENT_DEPTH}.
 * @param found - destination for the strings, in traversal order.
 */
function collectArgumentStrings(value: unknown, depth: number, found: string[]): void {
  if (depth > MAX_ARGUMENT_DEPTH) return
  if (typeof value === 'string') {
    found.push(value)
    return
  }
  if (typeof value !== 'object' || value === null) return
  for (const entry of Object.values(value)) collectArgumentStrings(entry, depth + 1, found)
}

/**
 * Detect a payment intent in one page-changing tool call. The MCP layer sees
 * only tool arguments, never the DOM label a click actually hits, so this is a
 * best-effort text match over clicks, fills, and scripts; anything mentioning
 * payment wording is refused before a grant or an approval prompt is offered.
 * @param toolName - MCP tool name, with or without its `mcp__<server>__` namespace.
 * @param args - parsed tool-call arguments.
 * @returns whether the call's argument text names a payment.
 */
export function looksLikePayment(toolName: string, args: unknown): boolean {
  if (!PAYMENT_OPERATIONS.has(operationOf(toolName))) return false
  const found: string[] = []
  collectArgumentStrings(args, 0, found)
  const text = found.join('\n').toLowerCase()
  return PAYMENT_TERMS.some(term => text.includes(term))
}

/** One approval decision; only `'allowed-once'` lets the pending action run. */
export type BrowserApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One approval question the guard asks about a pending browser action. */
export interface BrowserApprovalQuestion {
  /** Live Agent the action runs for; the prompt routes through it. */
  readonly agent: Agent
  /** MCP tool name recorded on the approval audit events. */
  readonly toolName: string
  /** Exact tool call the prompt attaches to. */
  readonly callId: ToolDispatchExecution['callId']
  /** Human-readable explanation stored on the approval audit events. */
  readonly reason: string
  /** Localized presentation of {@link BrowserApprovalQuestion.reason}. */
  readonly displayReason: { readonly en: string; readonly [locale: string]: string }
  /** Cancellation lifetime of the pending question. */
  readonly signal: AbortSignal
}

/** The approval capability the guard asks; structurally the approval seam's request method. */
export interface BrowserApprovalPort {
  /**
   * Ask the user to decide one browser action.
   * @param question - the pending action and its presentation text.
   * @returns the closed outcome; only `'allowed-once'` lets the action run.
   */
  request(question: BrowserApprovalQuestion): Promise<BrowserApprovalOutcome>
}

/** The site-scoped grant store the guard consults before prompting the user. */
export interface BrowserPermissionPort {
  /**
   * Answer whether a stored grant covers one action on one host.
   * @param host - lowercased page host, or an empty string while the page is unknown.
   * @param kind - action the pending tool call performs.
   * @param at - evaluation time in epoch milliseconds; omission uses the current time.
   * @returns whether a live grant covers this host and action.
   */
  allows(host: string, kind: BrowserActionKind, at?: number): boolean
}

/** Caller-owned ports and per-Agent host memory for one browser action check. */
export interface BrowserActionGuardOptions {
  /** Provider context; the optional approval service is read through `ctx.get`. */
  readonly ctx: Context
  /** Live Agent the pending call runs for; the ownership check already proved it exists. */
  readonly agent: Agent
  /** The pending tool call; only its name, arguments, call id, and signal are read. */
  readonly exec: Pick<ToolDispatchExecution, 'name' | 'arguments' | 'callId' | 'signal'>
  /** The composed grant store; `undefined` keeps compositions without it working without grants. */
  readonly service: BrowserPermissionPort | undefined
  /**
   * Read the last page host this Agent navigated to.
   * @param agent - exact live Agent owning the browser.
   * @returns the remembered host, or `undefined` before any navigation.
   */
  hostFor(agent: Agent): string | undefined
  /**
   * Remember the page host a navigation call opened.
   * @param agent - exact live Agent owning the browser.
   * @param host - the navigation URL's lowercased host name.
   */
  rememberHost(agent: Agent, host: string): void
}

/**
 * Authorize one browser tool call before it reaches the MCP server. Read and
 * navigation calls pass and remember the navigation's host as soon as it is
 * requested, so a failed navigation can leave the remembered host ahead of the
 * page. A payment intent is refused without prompting anyone. Without a grant
 * store every action is allowed, preserving compositions that compose no
 * permission service. With one, a call proceeds on a stored grant for the
 * remembered host, or with a one-shot approval when the approval seam is
 * composed; the question names the host, or `this page` while it is unknown.
 * Otherwise the call fails closed and nothing reaches the browser. Every
 * non-grant outcome keeps its own sentence and ends with `Nothing was done.`
 * so the model can tell a refusal from a missing approval channel.
 * @param options - the pending call, its Agent, and the capability ports.
 * @returns completion when the call may proceed.
 * @throws when the call looks like a payment, has no permit, or the approval
 *   seam does not answer `'allowed-once'`.
 */
export async function authorizeBrowserAction(options: BrowserActionGuardOptions): Promise<void> {
  const { ctx, agent, exec, service } = options
  const kind = classifyBrowserAction(exec.name, exec.arguments)
  if (kind === undefined) {
    const navigationHost = pageUrlOf(exec.name, exec.arguments)
    if (navigationHost !== undefined) options.rememberHost(agent, navigationHost)
    return
  }
  if (looksLikePayment(exec.name, exec.arguments)) throw new Error(PAYMENT_REFUSED)
  const host = options.hostFor(agent) ?? ''
  if (service === undefined) return
  if (service.allows(host, kind)) return
  const approval = ctx.get('approval') as BrowserApprovalPort | undefined
  if (approval === undefined) throw new Error(NOT_PERMITTED)
  const target = host === '' ? 'this page' : host
  const reason = `Allow ${kind} on ${target}?`
  const outcome = await approval.request({
    agent,
    toolName: exec.name,
    callId: exec.callId,
    reason,
    displayReason: { en: reason },
    signal: exec.signal,
  })
  switch (outcome) {
    case 'allowed-once': return
    case 'rejected': throw new Error(`The user rejected ${kind} access on ${target}. Nothing was done.`)
    case 'cancelled': throw new Error(`Approval for ${kind} access on ${target} was cancelled. Nothing was done.`)
    case 'unavailable': throw new Error(`No approval channel answered for ${kind} access on ${target}. Nothing was done.`)
    default: throw new Error('The approval seam answered outside its outcome vocabulary. Nothing was done.')
  }
}
