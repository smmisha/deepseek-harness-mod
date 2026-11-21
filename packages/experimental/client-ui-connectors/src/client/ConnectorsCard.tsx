/** MCP connectors card: server list, live state, and row actions on the Plugins page. */
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { McpManagedServerStatus } from '@deepseek-ai/dsh-mcp-manager/types'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from './locales.ts'
import type { ConnectorsCardInjected } from './connectors-card-controller.ts'
import css from './ConnectorsCard.module.css'

/** Props the Plugins page binds for the connectors bundle. */
export type ConnectorsCardProps =
  PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<typeof NS>
  & InjectFace<ConnectorsCardInjected>

/** Status copy of one managed server. */
function statusLabel(status: McpManagedServerStatus | undefined, t: ConnectorsCardProps['t']): string {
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

/** Diagnostic text the manager recorded for one status, when it has one. */
function statusDiagnostic(status: McpManagedServerStatus | undefined): string | undefined {
  if (status === undefined) return undefined
  if (status.state === 'waiting-credentials' || status.state === 'reconnecting') return status.lastError
  if (status.state === 'failed') return 'lastError' in status ? status.lastError : undefined
  return undefined
}

/**
 * Render the managed MCP servers and their row actions.
 * @param props - card snapshot, row actions, and localized copy.
 * @returns the connectors card.
 */
export function ConnectorsCard(props: ConnectorsCardProps) {
  const { t } = props
  const state = props.useConnectors(snapshot => snapshot)
  if (!state.available) return <p className={css.notice} role="status">{t('unavailable')}</p>
  return <div className={css.card}>
    {state.streamFailed && <p className={css.notice} role="status">{t('streamFailed')}</p>}
    {!state.writable && <p className={css.notice} role="status">{t('readOnly')}</p>}
    {state.error !== undefined && <p className={css.error} role="alert">
      {state.error.kind === 'write'
        ? t('writeFailed')
        : state.error.message === undefined || state.error.message === ''
          ? t('actionFailedUnknown')
          : t('actionFailed', { message: state.error.message })}
    </p>}
    {state.rows.length === 0
      ? <div className={css.empty}>
        <p className={css.emptyTitle}>{t('empty')}</p>
        <p className={css.notice}>{t('emptyHint')}</p>
        <Button size="sm" disabled>{t('add')}</Button>
        <p className={css.notice}>{t('addSoon')}</p>
      </div>
      : <ul className={css.list}>
        {state.rows.map((row) => {
          const disabled = !state.writable
          const busy = row.busy !== undefined
          const diagnostic = statusDiagnostic(row.status)
          return <li key={row.name} className={css.row} data-connector={row.name}>
            <div className={css.head}>
              <span className={css.name}>{row.name}</span>
              <Tag tone="neutral">{row.registered ? t('registered') : row.transport ?? ''}</Tag>
              <span className={css.state} data-state={row.status?.state ?? 'unknown'}>{statusLabel(row.status, t)}</span>
            </div>
            <div className={css.details}>
              {row.command !== undefined && <code className={css.mono}>{row.command}</code>}
              {row.url !== undefined && <code className={css.mono}>{row.url}</code>}
              {row.envKeys.length > 0 && <span>{t('envKeys', { keys: row.envKeys.join(', ') })}</span>}
              {row.headerKeys.length > 0 && <span>{t('headerKeys', { keys: row.headerKeys.join(', ') })}</span>}
              {row.status?.state === 'connected' && <span>{t('tools', { count: row.status.toolCount })}</span>}
            </div>
            {diagnostic !== undefined && <p className={css.diagnostic}>{diagnostic}</p>}
            <div className={css.actions}>
              <label className={css.toggle}>
                <input type="checkbox" checked={row.enabled} disabled={disabled || row.registered}
                  aria-label={t('enableFor', { name: row.name })}
                  onChange={(event) => { void props.toggle(row.name, event.target.checked) }} />
                {t('enabled')}
              </label>
              <Button size="sm" disabled={disabled || busy} aria-label={t('restartFor', { name: row.name })}
                onClick={() => { void props.restart(row.name) }}>{row.busy === 'restart' ? t('restarting') : t('restart')}</Button>
              <Button size="sm" disabled={disabled || busy} aria-label={t('probeFor', { name: row.name })}
                onClick={() => { void props.probe(row.name) }}>{row.busy === 'probe' ? t('probing') : t('probe')}</Button>
            </div>
            {row.probe !== undefined && <p className={row.probe.ok ? css.probeOk : css.probeFailed}>
              {row.probe.ok
                ? t('probeOk', { count: row.probe.toolNames.length, ms: row.probe.durationMs })
                : t('probeFailed', {
                  stage: t(row.probe.stage === 'connect' ? 'stageConnect' : 'stageList'),
                  message: row.probe.message,
                })}
            </p>}
          </li>
        })}
      </ul>}
  </div>
}
