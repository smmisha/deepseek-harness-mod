/** Status copy and diagnostics for managed MCP servers. */
import type { McpManagedServerStatus } from '@deepseek-ai/dsh-mcp-manager/types'
import type { ConnectorsKey } from './locales.ts'

/**
 * Read one status label through the card's dictionary.
 * @param status - manager status, or undefined before the first frame.
 * @param t - card dictionary reader.
 * @returns the localized status label.
 */
export function statusLabel(status: McpManagedServerStatus | undefined, t: (key: ConnectorsKey) => string): string {
  if (status === undefined) return t('statusUnknown')
  switch (status.state) {
    case 'connected': return t('statusConnected')
    case 'connecting': return t('statusConnecting')
    case 'reconnecting': return t('statusReconnecting')
    case 'waiting-credentials': return t('statusWaitingCredentials')
    case 'failed': return t('statusFailed')
    case 'closed': return t('statusClosed')
    case 'disabled': return t('statusDisabled')
  }
}

/**
 * Diagnostic text the manager recorded for one status, when it has one.
 * @param status - manager status, or undefined before the first frame.
 * @returns the recorded diagnostic, or undefined when the status carries none.
 */
export function statusDiagnostic(status: McpManagedServerStatus | undefined): string | undefined {
  if (status === undefined) return undefined
  if (status.state === 'waiting-credentials' || status.state === 'reconnecting') return status.lastError
  if (status.state === 'failed') return 'lastError' in status ? status.lastError : undefined
  return undefined
}
