/** Plugins-page card that lists and edits browser action permissions. */
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { Button, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { BrowserGrantKind, BrowserGrantView } from '@deepseek-ai/dsh-browser-use-permissions/types'
import {
  ACTION_KINDS, ALL_KINDS, KINDS_REQUIRED, SITE_REQUIRED, TERMS, termOf,
  type BrowserGrantTerm, type BrowserPermissionsCardInjected, type BrowserPermissionsDraft,
} from './browser-permissions-controller.ts'
import { NS, type BrowserPermissionsKey } from './locales.ts'
import css from './BrowserPermissionsCard.module.css'

/** Props the Plugins page binds for the browser use bundle. */
export type BrowserPermissionsCardProps =
  PropsRuntime<'plugins.bundle.config'>
  & PropsLocale<typeof NS>
  & InjectFace<BrowserPermissionsCardInjected>

/** Localized labels of the grant kinds. */
const KIND_KEYS: Record<BrowserGrantKind, BrowserPermissionsKey> = {
  page: 'kindPage',
  upload: 'kindUpload',
  download: 'kindDownload',
  script: 'kindScript',
  '*': 'kindAll',
}

/** Localized labels of the expiry terms. */
const TERM_KEYS: Record<BrowserGrantTerm, BrowserPermissionsKey> = {
  hour: 'termHour',
  today: 'termToday',
  week: 'termWeek',
  forever: 'termForever',
}

/** Local date and time format of one absolute expiry. */
const EXPIRY_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * Localize one refusal: card-local codes get dictionary copy, an empty
 * diagnostic gets the caller's fallback, and anything else is Host text.
 * @param error - stored refusal code or Host diagnostic.
 * @param fallback - localized text for an empty diagnostic.
 * @param t - translate seat of the card's namespace.
 * @returns the text the card renders.
 */
function refusalText(error: string, fallback: string, t: BrowserPermissionsCardProps['t']): string {
  switch (error) {
    case SITE_REQUIRED: return t('siteRequired')
    case KINDS_REQUIRED: return t('kindsRequired')
    case '': return fallback
    default: return error
  }
}

/**
 * Localize one grant expiry.
 * @param until - expiry instant in epoch milliseconds, absent when the grant never expires.
 * @param t - translate seat of the card's namespace.
 * @returns the expiry text the card renders.
 */
function expiryText(until: number | undefined, t: BrowserPermissionsCardProps['t']): string {
  if (until === undefined) return t('forever')
  return t('expiresAt', { time: EXPIRY_FORMAT.format(new Date(until)) })
}

/* jscpd:ignore-start -- the Plugins cards share only this locale-shaped card frame; each owns its state and actions. */
/* jscpd:ignore-start -- the Plugins cards share only this locale-shaped card frame; each owns its state and actions. */
/** Card heading and its one-line hint. */
function CardHead({ t }: { t: BrowserPermissionsCardProps['t'] }) {
  return <header className={css.head}>
    <h2 className={css.title}>{t('title')}</h2>
    <p className={css.hint}>{t('hint')}</p>
  </header>
}
/* jscpd:ignore-end */

/** One stored grant with its kinds, expiry, and revoke control. */
function GrantRow({ grant, revoke, t }: {
  grant: BrowserGrantView
  revoke: BrowserPermissionsCardInjected['revoke']
  t: BrowserPermissionsCardProps['t']
}) {
  return <li className={css.grant} data-browser-grant={grant.id}>
    <div className={css.grantHead}>
      <code className={css.site}>{grant.site}</code>
      <span className={css.expiry}>{expiryText(grant.until, t)}</span>
    </div>
    <div className={css.grantMeta}>
      <span className={css.tags}>
        {grant.kinds.map(kind => <Tag key={kind} tone="neutral">{t(KIND_KEYS[kind])}</Tag>)}
      </span>
      <Button size="sm" aria-label={t('revokeFor', { site: grant.site })}
        onClick={() => { void revoke(grant.id) }}>{t('revoke')}</Button>
    </div>
  </li>
}

/** Add form for one site-scoped grant. */
function AddForm({ props, draft }: { props: BrowserPermissionsCardProps; draft: BrowserPermissionsDraft }) {
  const { t } = props
  return <form className={css.form} onSubmit={(event) => { event.preventDefault(); void props.add() }}>
    <h3 className={css.formTitle}>{t('addTitle')}</h3>
    <div className={css.field}>
      <label htmlFor="browser-permissions-site">{t('site')}</label>
      <input id="browser-permissions-site" value={draft.site} disabled={draft.saving}
        placeholder={t('sitePlaceholder')} onChange={(event) => { props.editSite(event.target.value) }} />
      <span className={css.fieldHint}>{t('siteHint')}</span>
    </div>
    <div className={css.field}>
      <span className={css.fieldLabel}>{t('kinds')}</span>
      <div className={css.kinds}>
        {ACTION_KINDS.map(kind => <Checkbox key={kind} label={t(KIND_KEYS[kind])} disabled={draft.saving}
          checked={draft.kinds.includes(ALL_KINDS) || draft.kinds.includes(kind)}
          onChange={() => { props.toggleKind(kind) }} />)}
        <Checkbox label={t('kindAll')} disabled={draft.saving}
          checked={draft.kinds.includes(ALL_KINDS)} onChange={() => { props.toggleKind(ALL_KINDS) }} />
      </div>
    </div>
    <div className={css.field}>
      <label htmlFor="browser-permissions-term">{t('term')}</label>
      <select id="browser-permissions-term" value={draft.term} disabled={draft.saving}
        onChange={(event) => { props.editTerm(termOf(event.target.value)) }}>
        {TERMS.map(term => <option key={term} value={term}>{t(TERM_KEYS[term])}</option>)}
      </select>
    </div>
    {draft.error !== undefined
      && <p className={css.error} role="alert">{refusalText(draft.error, t('addFailed'), t)}</p>}
    <div className={css.actions}>
      <Button size="sm" type="submit" disabled={draft.saving}>{draft.saving ? t('adding') : t('add')}</Button>
    </div>
  </form>
}

/**
 * Render the grant list, its revoke controls, and the add form.
 * @param props - card snapshot, actions, and localized copy.
 * @returns the browser permissions card.
 */
export function BrowserPermissionsCard(props: BrowserPermissionsCardProps) {
  const { t } = props
  const state = props.useBrowserPermissions(snapshot => snapshot)
  /* jscpd:ignore-start -- shared Plugins-card loading frame, duplicated by product copy rather than a shared control. */
  if (state.phase === 'loading') {
    return <section className={css.card}>
      <CardHead t={t} />
      <p className={css.notice} role="status">{t('loading')}</p>
    </section>
  }
  if (state.phase === 'unavailable') {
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
  /* jscpd:ignore-end */
  /* jscpd:ignore-start -- shared Plugins-card ready header; the body below owns the browser grant UI. */
  return <section className={css.card}>
    <CardHead t={t} />
    {state.error !== undefined
      && <p className={css.error} role="alert">{refusalText(state.error, t('requestFailed'), t)}</p>}
    {/* jscpd:ignore-end */}
    {state.grants.length === 0
      ? <div className={css.empty}>
        <p className={css.notice}>{t('empty')}</p>
        <p className={css.fieldHint}>{t('emptyHint')}</p>
      </div>
      : <ul className={css.grants}>
        {state.grants.map(grant => <GrantRow key={grant.id} grant={grant} revoke={props.revoke} t={t} />)}
      </ul>}
    <AddForm props={props} draft={state.draft} />
  </section>
}
