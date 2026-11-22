/** MCP connectors card: server list, live state, add form, and row actions on the Plugins page. */
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { McpManagedServerStatus } from '@deepseek-ai/dsh-mcp-manager/types'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from './locales.ts'
import type {
  ConnectorsAddState, ConnectorsCardInjected, ConnectorsDraftError,
} from './connectors-card-controller.ts'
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

/** Validation message for the current add draft, when it was refused. */
function draftMessage(error: ConnectorsDraftError, t: ConnectorsCardProps['t']): string {
  switch (error) {
    case 'name': return t('nameInvalid')
    case 'nameTaken': return t('nameTaken')
    case 'command': return t('commandRequired')
    case 'url': return t('urlRequired')
    case 'urlInvalid': return t('urlInvalid')
    case 'env': return t('invalidEnv')
    case 'headers': return t('invalidHeaders')
  }
}

/** Add form for one configured server. */
function AddForm({ add, props }: { add: ConnectorsAddState; props: ConnectorsCardProps }) {
  const { t } = props
  const { draft } = add
  const invalid = add.invalid === undefined ? undefined : draftMessage(add.invalid, t)
  return <form className={css.form} onSubmit={(event) => { event.preventDefault(); void props.saveAdd() }}>
    <h3 className={css.formTitle}>{t('addTitle')}</h3>
    <div className={css.field}>
      <label htmlFor="connectors-add-name">{t('name')}</label>
      <input id="connectors-add-name" value={draft.name} disabled={add.saving}
        aria-invalid={add.invalid === 'name' || add.invalid === 'nameTaken' || undefined}
        onChange={(event) => { props.editDraft('name', event.target.value) }} />
      <span className={css.hint}>{t('nameHint')}</span>
    </div>
    <div className={css.field}>
      <label htmlFor="connectors-add-transport">{t('transportLabel')}</label>
      <select id="connectors-add-transport" value={draft.transport} disabled={add.saving}
        onChange={(event) => { props.editDraft('transport', event.target.value) }}>
        <option value="stdio">{t('transportStdio')}</option>
        <option value="streamable-http">{t('transportHttp')}</option>
      </select>
    </div>
    {draft.transport === 'streamable-http'
      ? <>
        <div className={css.field}>
          <label htmlFor="connectors-add-url">{t('url')}</label>
          <input id="connectors-add-url" value={draft.url} disabled={add.saving}
            aria-invalid={add.invalid === 'url' || add.invalid === 'urlInvalid' || undefined}
            onChange={(event) => { props.editDraft('url', event.target.value) }} />
          <span className={css.hint}>{t('urlHint')}</span>
        </div>
        <div className={css.field}>
          <label htmlFor="connectors-add-headers">{t('headers')}</label>
          <textarea id="connectors-add-headers" value={draft.headers} rows={3} disabled={add.saving}
            aria-invalid={add.invalid === 'headers' || undefined}
            onChange={(event) => { props.editDraft('headers', event.target.value) }} />
          <span className={css.hint}>{t('headersHint')}</span>
        </div>
      </>
      : <>
        <div className={css.field}>
          <label htmlFor="connectors-add-command">{t('command')}</label>
          <input id="connectors-add-command" value={draft.command} disabled={add.saving}
            aria-invalid={add.invalid === 'command' || undefined}
            onChange={(event) => { props.editDraft('command', event.target.value) }} />
          <span className={css.hint}>{t('commandHint')}</span>
        </div>
        <div className={css.field}>
          <label htmlFor="connectors-add-args">{t('args')}</label>
          <textarea id="connectors-add-args" value={draft.args} rows={2} disabled={add.saving}
            onChange={(event) => { props.editDraft('args', event.target.value) }} />
          <span className={css.hint}>{t('argsHint')}</span>
        </div>
        <div className={css.field}>
          <label htmlFor="connectors-add-env">{t('env')}</label>
          <textarea id="connectors-add-env" value={draft.env} rows={2} disabled={add.saving}
            aria-invalid={add.invalid === 'env' || undefined}
            onChange={(event) => { props.editDraft('env', event.target.value) }} />
          <span className={css.hint}>{t('envHint')}</span>
        </div>
        <div className={css.field}>
          <label htmlFor="connectors-add-cwd">{t('cwd')}</label>
          <input id="connectors-add-cwd" value={draft.cwd} disabled={add.saving}
            onChange={(event) => { props.editDraft('cwd', event.target.value) }} />
          <span className={css.hint}>{t('cwdHint')}</span>
        </div>
      </>}
    <p className={css.hint}>{t('credentialsHint')}</p>
    {invalid !== undefined && <p className={css.error} role="alert">{invalid}</p>}
    <div className={css.actions}>
      <Button size="sm" disabled={add.saving} type="submit">{add.saving ? t('saving') : t('save')}</Button>
      <Button size="sm" disabled={add.saving} onClick={() => { props.cancelAdd() }}>{t('cancel')}</Button>
    </div>
  </form>
}

/**
 * Render the managed MCP servers, their row actions, and the add form.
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
    {state.add.open && <AddForm add={state.add} props={props} />}
    {state.writable && !state.add.open && state.rows.length > 0
      && <Button size="sm" onClick={() => { props.openAdd() }}>{t('add')}</Button>}
    {state.rows.length === 0
      ? !state.add.open && <div className={css.empty}>
        <p className={css.emptyTitle}>{t('empty')}</p>
        <p className={css.notice}>{t('emptyHint')}</p>
        {state.writable && <Button size="sm" onClick={() => { props.openAdd() }}>{t('add')}</Button>}
      </div>
      : <ul className={css.list}>
        {state.rows.map((row) => {
          const disabled = !state.writable
          const busy = row.busy !== undefined
          const diagnostic = statusDiagnostic(row.status)
          return <li key={row.name} className={css.row} data-connector={row.name}>
            <div className={css.head}>
              <span className={css.name}>{row.name}</span>
              <Tag tone="neutral">
                {row.registered ? t('registered') : row.transport ?? ''}
              </Tag>
              {row.inherited && <Tag tone="neutral">{t('inherited')}</Tag>}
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
                onClick={() => { void props.restart(row.name) }}>
                {row.busy === 'restart' ? t('restarting') : t('restart')}
              </Button>
              <Button size="sm" disabled={disabled || busy} aria-label={t('probeFor', { name: row.name })}
                onClick={() => { void props.probe(row.name) }}>
                {row.busy === 'probe' ? t('probing') : t('probe')}
              </Button>
              {row.deletable && <Button size="sm" disabled={disabled} aria-label={t('deleteFor', { name: row.name })}
                onClick={() => { void props.remove(row.name) }}>{t('delete')}</Button>}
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
