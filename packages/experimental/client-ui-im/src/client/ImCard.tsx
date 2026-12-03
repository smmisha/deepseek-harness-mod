/** Plugins-page card that connects messenger platforms to harness Sessions. */
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ImConnectionState, ImConnectionView, ImPlatformId, ImPlatformInfo } from '@deepseek-ai/dsh-im/types'
import type { ImCardInjected, ImSelection } from './im-card-controller.ts'
import { FIELD_REQUIRED, WORKSPACE_INVALID } from './im-card-controller.ts'
import { NS, type ImKey } from './locales.ts'
import css from './ImCard.module.css'

/** Props the Plugins page binds for the IM bundle. */
export type ImCardProps =
  PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<typeof NS>
  & InjectFace<ImCardInjected>

/** Localized names of the listed platforms. */
const PLATFORM_KEYS: Record<ImPlatformId, ImKey> = {
  telegram: 'platformTelegram',
  weixin: 'platformWeixin',
  feishu: 'platformFeishu',
  dingtalk: 'platformDingtalk',
  wecom: 'platformWecom',
  qq: 'platformQq',
  discord: 'platformDiscord',
  slack: 'platformSlack',
}

/** Localized connection state labels. */
const STATE_KEYS: Record<ImConnectionState, ImKey> = {
  off: 'off',
  connecting: 'connecting',
  ready: 'ready',
  reconnecting: 'reconnecting',
  error: 'errorState',
}

/**
 * Localize one refusal: card-local codes get dictionary copy, an empty
 * diagnostic gets the caller's fallback, and anything else is Host text.
 * @param error - stored refusal code or Host diagnostic.
 * @param fallback - localized text for an empty diagnostic.
 * @param t - translate seat of the card's namespace.
 * @returns the text the card renders.
 */
function refusalText(error: string, fallback: string, t: ImCardProps['t']): string {
  switch (error) {
    case FIELD_REQUIRED: return t('fieldRequired')
    case WORKSPACE_INVALID: return t('workspaceInvalid')
    case '': return fallback
    default: return error
  }
}

/** Localized credential labels keyed by the Host's field key. */
const FIELD_KEYS: Record<string, ImKey> = {
  token: 'fieldToken',
  appId: 'fieldAppId',
  appSecret: 'fieldAppSecret',
  clientId: 'fieldClientId',
  clientSecret: 'fieldClientSecret',
  appToken: 'fieldAppToken',
  botToken: 'fieldBotToken',
  domain: 'fieldDomain',
  botId: 'fieldBotId',
  secret: 'fieldSecret',
}

/**
 * Localize one credential field label.
 * @param key - field key the Host declares.
 * @param t - translate seat of the card's namespace.
 * @returns the dictionary label, or the key itself for an unported field.
 */
function fieldLabel(key: string, t: ImCardProps['t']): string {
  const known = FIELD_KEYS[key]
  return known === undefined ? key : t(known)
}

/**
 * Normalize one QR payload into an image source.
 * @param image - image URL, data URL, or raw base64 PNG body from the platform.
 * @returns a source an `<img>` element can load.
 */
function qrSource(image: string): string {
  if (image.startsWith('data:') || image.startsWith('http')) return image
  return `data:image/png;base64,${image}`
}

/** Card heading and its one-line hint. */
function CardHead({ t }: { t: ImCardProps['t'] }) {
  return <header className={css.head}>
    <h2 className={css.title}>{t('title')}</h2>
    <p className={css.hint}>{t('hint')}</p>
  </header>
}

/** Inline connect form for one platform. */
function ConnectForm({ props, platform, selection }: {
  props: ImCardProps
  platform: ImPlatformInfo
  selection: ImSelection
}) {
  const { t } = props
  return <form className={css.form} data-im-form={platform.id}
    onSubmit={(event) => { event.preventDefault(); void props.connect() }}>
    <h3 className={css.formTitle}>{t('formTitle', { name: t(PLATFORM_KEYS[platform.id]) })}</h3>
    {platform.fields.map(field => <div key={field.key} className={css.field}>
      <label htmlFor={`im-field-${field.key}`}>{fieldLabel(field.key, t)}</label>
      <input id={`im-field-${field.key}`} type={field.secret ? 'password' : 'text'}
        value={selection.fields[field.key] ?? ''} disabled={selection.saving}
        onChange={(event) => { props.editField(field.key, event.target.value) }} />
    </div>)}
    {selection.error !== undefined
      && <p className={css.error} role="alert">{refusalText(selection.error, t('connectFailed'), t)}</p>}
    <div className={css.actions}>
      <Button size="sm" type="submit" disabled={selection.saving}>{selection.saving ? t('saving') : t('save')}</Button>
      <Button size="sm" disabled={selection.saving} onClick={() => { props.cancelForm() }}>{t('cancel')}</Button>
    </div>
  </form>
}

/** One configured connection with its sender decisions. */
function ConnectionRow({ connection, props }: { connection: ImConnectionView; props: ImCardProps }) {
  const { t } = props
  return <article className={css.connection} data-im-connection={connection.platform}>
    <div className={css.connectionHead}>
      <span className={css.platformName}>{t(PLATFORM_KEYS[connection.platform])}</span>
      <Tag tone="neutral">{t(STATE_KEYS[connection.state])}</Tag>
    </div>
    {connection.account !== undefined
      && <p className={css.detail}><span className={css.label}>{t('account')}</span>{connection.account}</p>}
    {connection.error !== undefined && <p className={css.error}>{connection.error}</p>}
    {connection.qr !== undefined && <section className={css.qr}>
      <h4 className={css.sectionTitle}>{t('qrTitle')}</h4>
      <img className={css.qrImage} src={qrSource(connection.qr.image)} alt={t('qrTitle')} />
      <p className={css.hint}>{t('qrHint')}</p>
    </section>}
    <div className={css.actions}>
      <Button size="sm" onClick={() => { void props.disconnect(connection.platform) }}>{t('disconnect')}</Button>
    </div>
    <section className={css.senders}>
      <h4 className={css.sectionTitle}>{t('pendingTitle')}</h4>
      {connection.pending.length === 0
        ? <p className={css.notice}>{t('noPending')}</p>
        : <ul className={css.senderList}>
          {connection.pending.map(sender => <li key={sender.senderId} className={css.sender} data-im-sender={sender.senderId}>
            <span className={css.senderName}>{sender.name}</span>
            <span className={css.label}>{t('requested')}</span>
            <Button size="sm" onClick={() => { void props.decide(sender.senderId, true, connection.platform) }}>
              {t('approve')}
            </Button>
            <Button size="sm" onClick={() => { void props.decide(sender.senderId, false, connection.platform) }}>
              {t('reject')}
            </Button>
          </li>)}
        </ul>}
    </section>
    <section className={css.senders}>
      <h4 className={css.sectionTitle}>{t('approvedTitle')}</h4>
      {connection.approved.length === 0
        ? <p className={css.notice}>{t('noApproved')}</p>
        : <ul className={css.senderList}>
          {connection.approved.map(sender => <li key={sender.senderId} className={css.sender} data-im-approved={sender.senderId}>
            <span className={css.senderName}>{sender.name}</span>
          </li>)}
        </ul>}
    </section>
  </article>
}

/** Workspace directory editor with its saved feedback. */
function WorkspaceSection({ props, draft, saved }: { props: ImCardProps; draft: string; saved: boolean }) {
  const { t } = props
  return <section className={css.workspace}>
    <h3 className={css.formTitle}>{t('workspaceTitle')}</h3>
    <div className={css.field}>
      <label htmlFor="im-workspace">{t('workspaceLabel')}</label>
      <input id="im-workspace" value={draft} onChange={(event) => { props.editWorkspace(event.target.value) }} />
      <span className={css.hint}>{t('workspaceHint')}</span>
    </div>
    <div className={css.actions}>
      <Button size="sm" onClick={() => { void props.saveWorkspace() }}>{t('workspaceSave')}</Button>
      {saved && <span className={css.saved} role="status">{t('workspaceSaved')}</span>}
    </div>
  </section>
}

/**
 * Render the bridge state, platform grid, inline connect form, connections,
 * and workspace editor.
 * @param props - card snapshot, actions, and localized copy.
 * @returns the IM card.
 */
export function ImCard(props: ImCardProps) {
  const { t } = props
  const state = props.useIm(snapshot => snapshot)
  if (state.phase === 'loading') {
    return <section className={css.card}>
      <CardHead t={t} />
      <p className={css.notice} role="status">{t('loading')}</p>
    </section>
  }
  const snapshot = state.snapshot
  if (snapshot === undefined) {
    return <section className={css.card}>
      <CardHead t={t} />
      <p className={css.notice} role="status">{t('unavailable')}</p>
      {state.error !== undefined
        && <p className={css.error} role="alert">{refusalText(state.error, t('requestFailed'), t)}</p>}
      <div className={css.actions}>
        <Button size="sm" onClick={() => { void props.refresh() }}>{t('refresh')}</Button>
      </div>
    </section>
  }
  const selection = state.selected
  const formPlatform = selection === undefined
    ? undefined
    : snapshot.platforms.find(platform => platform.id === selection.platform)
  return <section className={css.card}>
    <CardHead t={t} />
    {state.error !== undefined
      && <p className={css.error} role="alert">{refusalText(state.error, t('requestFailed'), t)}</p>}
    {selection !== undefined && formPlatform !== undefined
      && <ConnectForm props={props} platform={formPlatform} selection={selection} />}
    <div className={css.platforms}>
      {snapshot.platforms.map(platform => <article key={platform.id} className={css.platform} data-im-platform={platform.id}>
        <span className={css.platformName}>{t(PLATFORM_KEYS[platform.id])}</span>
        {platform.available
          ? <Button size="sm" aria-label={t('formTitle', { name: t(PLATFORM_KEYS[platform.id]) })}
            onClick={() => { props.openForm(platform.id) }}>{t('connect')}</Button>
          : <Tag tone="neutral">{t('soon')}</Tag>}
      </article>)}
    </div>
    <div className={css.connections}>
      {snapshot.connections.map(connection => <ConnectionRow key={connection.platform} connection={connection} props={props} />)}
    </div>
    <WorkspaceSection props={props} draft={state.workspaceDraft ?? snapshot.workspaceDir}
      saved={state.workspaceSaved} />
  </section>
}
