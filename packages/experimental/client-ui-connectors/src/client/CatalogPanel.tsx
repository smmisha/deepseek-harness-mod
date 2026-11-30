/** Connector catalog panel: search, category chips, recommendations, and connect actions. */
import { useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { McpOAuthStart } from '@deepseek-ai/dsh-mcp-oauth/types'
import { CATALOG_CATEGORIES, type CatalogCategoryId } from './catalog.ts'
import type {
  CatalogKeyState, CatalogState, CatalogTile, ConnectorsCardInjected, OAuthErrorState, OAuthPrompt,
} from './connectors-card-controller.ts'
import { NS } from './locales.ts'
import { statusLabel } from './status.ts'
import css from './ConnectorsCard.module.css'

/** Actions the catalog panel forwards to the card controller. */
export type CatalogActions = Pick<
  ConnectorsCardInjected,
  | 'setCatalogQuery' | 'setCatalogFilter' | 'expandCatalog' | 'connect' | 'requestKey'
  | 'editCatalogKey' | 'cancelCatalogKey' | 'saveCatalogKey' | 'custom'
  | 'startOAuth' | 'editOAuthClientId' | 'editOAuthClientSecret' | 'cancelOAuth' | 'disconnectOAuth'
>

/** Props of the catalog panel. */
export type CatalogPanelProps = PropsLocale<typeof NS> & {
  /** Current query, filter, and grouped tiles. */
  readonly catalog: CatalogState
  /** Catalog gestures. */
  readonly actions: CatalogActions
}

/** Dictionary key of one category label. */
function categoryKey(category: CatalogCategoryId): 'categoryDev' | 'categoryDocs' | 'categoryWork' | 'categoryDesign' | 'categoryData' | 'categoryCommerce' | 'categorySearch' {
  switch (category) {
    case 'dev': return 'categoryDev'
    case 'docs': return 'categoryDocs'
    case 'work': return 'categoryWork'
    case 'design': return 'categoryDesign'
    case 'data': return 'categoryData'
    case 'commerce': return 'categoryCommerce'
    case 'search': return 'categorySearch'
  }
}

/** Whether a token endpoint method requires a reader-supplied client secret. */
function confidentialAuth(method: string | undefined): boolean {
  return method === 'client_secret_post' || method === 'client_secret_basic'
}

/** Format a device-code expiry in the active document locale, or the runtime locale when unset. */
function deviceExpiry(expiresAt: number): string {
  return new Date(expiresAt).toLocaleString(document.documentElement.lang || undefined)
}

/** Localized explanation for one failed OAuth attempt. */
function oauthErrorMessage(error: OAuthErrorState, t: CatalogPanelProps['t']): string {
  switch (error.kind) {
    case 'rejected': return t('oauthRejected')
    case 'temporary': return t('oauthTemporaryFailed')
    case 'expired': return t('oauthExpired')
    case 'cancel-failed': return t('oauthCancelFailed')
  }
}

/** One catalog tile: neutral initial, name, description, and its configured or healthy state. */
function CatalogTileView({ tile, catalog, t, actions }: {
  tile: CatalogTile
  catalog: CatalogState
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  const setupRequired = !tile.connected && tile.setupUrl !== undefined
  return <li className={css.tile} data-catalog-tile={tile.id}>
    <span className={css.avatar} aria-hidden="true">{tile.name.slice(0, 1).toUpperCase()}</span>
    <div className={css.tileBody}>
      <span className={css.tileName}>{tile.name}</span>
      <span className={css.tileAbout}>{tile.about}</span>
      {tile.configured && !tile.connected && <span className={css.tileState}>{statusLabel(tile.status, t)}</span>}
      {setupRequired && <a className={`${css.tileHint} ${css.link}`}
        href={tile.setupUrl} target="_blank" rel="noreferrer">{t('oauthSetupRequired')}</a>}
    </div>
    {tile.configured
      ? <span className={css.tileActions}>
        <Tag tone={tile.connected ? 'success' : 'neutral'}>
          {tile.connected ? t('connectedLabel') : t('configuredLabel')}
        </Tag>
        {tile.auth === 'oauth' && tile.oauthManaged && <Button size="sm" onClick={() => { void actions.disconnectOAuth(tile.id) }}>
          {t('oauthDisconnect')}
        </Button>}
      </span>
      : tile.auth === 'oauth'
        ? catalog.oauthAvailable
          ? <Button size="sm" aria-label={`${t('connect')} ${tile.name}`}
            onClick={() => { void beginOAuth(tile.id, actions) }}>{t('connect')}</Button>
          : <span className={css.tileHint}>{t('oauthSoon')}</span>
        : tile.auth === 'key'
          ? <Button size="sm" aria-label={`${t('connect')} ${tile.name}`}
            onClick={() => { actions.requestKey(tile.id) }}>{t('connect')}</Button>
          : <Button size="sm" aria-label={`${t('connect')} ${tile.name}`}
            onClick={() => { void actions.connect(tile.id) }}>{t('connect')}</Button>}
  </li>
}

/** Whether the Desktop shell marks the current document. */
function desktopCarrier(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-platform')
}

/** Whether one URL is safe to hand to the Desktop external-link policy. */
function httpUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

/** Open the gesture-owned placeholder tab, retaining null when the browser blocks it. */
function placeholderWindow(): Window | null {
  /* v8 ignore next -- only a browser mounts the catalog panel. */
  if (typeof window === 'undefined') return null
  try {
    return window.open('about:blank', '_blank')
  } catch {
    return null
  }
}

/** Navigate the placeholder, or ask the Desktop carrier to open the result directly. */
function openOAuthUrl(popup: Window | null, url: string): void {
  if (popup !== null) {
    try {
      popup.location.href = url
      return
    } catch {
      // A closed or cross-origin placeholder falls through to the carrier fallback.
    }
  }
  if (!desktopCarrier() || !httpUrl(url) || typeof window === 'undefined') return
  try {
    window.open(url, '_blank')
  } catch {
    // The prompt keeps a manual link when the carrier also refuses the URL.
  }
}

/** Start one attempt in its gesture-owned tab and open browser or device results automatically. */
async function beginOAuth(
  id: string,
  actions: CatalogActions,
  clientId?: string,
  clientSecret?: string,
): Promise<void> {
  const popup = placeholderWindow()
  try {
    const start: McpOAuthStart | undefined = clientId === undefined
      ? clientSecret === undefined
        ? await actions.startOAuth(id)
        /* v8 ignore start -- Continue needs a client id, so a secret without one never starts an attempt. */
        : await actions.startOAuth(id, undefined, clientSecret)
        /* v8 ignore stop */
      : clientSecret === undefined
        ? await actions.startOAuth(id, clientId)
        : await actions.startOAuth(id, clientId, clientSecret)
    if (start?.kind === 'browser') openOAuthUrl(popup, start.url)
    else if (start?.kind === 'device') openOAuthUrl(popup, start.verificationUri)
    else popup?.close()
  } catch {
    popup?.close()
  }
}

/** Callback URI field with a localized copy outcome. */
function CallbackUri({ uri, t }: { uri: string; t: CatalogPanelProps['t'] }) {
  const [copied, setCopied] = useState<'copied' | 'failed'>()
  const copy = async (): Promise<void> => {
    /* v8 ignore start -- only a browser supplies navigator.clipboard. */
    if (typeof navigator === 'undefined') {
      setCopied('failed')
      return
    /* v8 ignore stop */
    }
    try {
      await navigator.clipboard.writeText(uri)
      setCopied('copied')
    } catch {
      setCopied('failed')
    }
  }
  return <div className={css.field}>
    <label htmlFor="connectors-oauth-callback">{t('oauthCallbackLabel')}</label>
    <div className={css.copyField}>
      <input id="connectors-oauth-callback" value={uri} readOnly />
      <Button size="sm" onClick={() => { void copy() }}>{t('oauthCopyCallback')}</Button>
    </div>
    {copied === 'copied' && <span className={css.hint} role="status">{t('oauthCallbackCopied')}</span>}
    {copied === 'failed' && <span className={css.error} role="alert">{t('oauthCopyFailed')}</span>}
  </div>
}

/** One OAuth attempt's prompt: progress, device code, manual setup, cancellation, or a failure. */
function OAuthPromptView({ prompt, t, actions }: {
  prompt: OAuthPrompt
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  const confidential = confidentialAuth(prompt.tokenEndpointAuthMethod)
  return <div className={css.keyPrompt} data-catalog-oauth={prompt.id} data-oauth-phase={prompt.phase}>
    <span className={css.tileName}>{t('oauthTitle', { name: prompt.name })}</span>
    {prompt.phase === 'starting' && <span className={css.hint}>{t('oauthStarting')}</span>}
    {prompt.phase === 'cancelling' && <span className={css.hint} role="status">{t('oauthCancelling')}</span>}
    {prompt.phase === 'browser' && <>
      <span className={css.hint}>{t('oauthWaiting')}</span>
      <a className={`${css.hint} ${css.link}`} href={prompt.url} target="_blank" rel="noreferrer">{t('oauthOpenPage')}</a>
    </>}
    {prompt.phase === 'device' && <>
      <span className={css.hint}>{t('oauthDeviceTitle')}</span>
      <span className={css.userCode}>{t('oauthUserCode', { code: prompt.userCode })}</span>
      <span className={css.hint}>{t('oauthDeviceExpires', { time: deviceExpiry(prompt.expiresAt) })}</span>
      <a className={`${css.hint} ${css.link}`} href={prompt.verificationUri} target="_blank" rel="noreferrer">{t('oauthOpenPage')}</a>
    </>}
    {prompt.phase === 'needs-client' && <>
      <span className={css.hint}>{t('oauthClientHint')}</span>
      {prompt.setupUrl !== undefined && <a className={`${css.hint} ${css.link}`} href={prompt.setupUrl}
        target="_blank" rel="noreferrer">{t('oauthSetupLink')}</a>}
      {prompt.redirectUri !== undefined && <CallbackUri uri={prompt.redirectUri} t={t} />}
      <div className={css.field}>
        <label htmlFor="connectors-oauth-client">{t('oauthClientLabel')}</label>
        <input id="connectors-oauth-client" value={prompt.clientId} disabled={prompt.saving}
          onChange={(event) => { actions.editOAuthClientId(event.target.value) }} />
      </div>
      {confidential && <div className={css.field}>
        <label htmlFor="connectors-oauth-secret">{t('oauthClientSecretLabel')}</label>
        <input id="connectors-oauth-secret" type="password" value={prompt.clientSecret} disabled={prompt.saving}
          autoComplete="new-password" onChange={(event) => { actions.editOAuthClientSecret(event.target.value) }} />
        <span className={css.hint}>{t('oauthClientSecretHint')}</span>
      </div>}
      <Button size="sm"
        disabled={prompt.saving || prompt.clientId.trim() === '' || (confidential && prompt.clientSecret.trim() === '')}
        onClick={() => {
          void beginOAuth(
            prompt.id, actions, prompt.clientId.trim(),
            confidential ? prompt.clientSecret.trim() : undefined,
          )
        }}>{t('oauthContinue')}</Button>
    </>}
    {prompt.phase === 'unsupported' && <>
      <p className={css.error} role="alert">{t('oauthUnsupported')}</p>
      <p className={css.hint}>{prompt.message}</p>
    </>}
    {prompt.phase === 'error' && <>
      <p className={css.error} role="alert">{oauthErrorMessage(prompt.error, t)}</p>
      {prompt.error.message !== undefined && prompt.error.message !== '' && <p className={css.hint}>{prompt.error.message}</p>}
    </>}
    <div className={css.actions}>
      {prompt.phase !== 'cancelling' && <Button size="sm" onClick={() => { void actions.cancelOAuth() }}>
        {t('cancel')}
      </Button>}
      {prompt.phase === 'cancelling' && <Button size="sm" disabled>{t('cancel')}</Button>}
    </div>
  </div>
}

/** Key prompt shown before a key-authenticated connector is written. */
function KeyPrompt({ prompt, t, actions }: {
  prompt: CatalogKeyState
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  return <div className={css.keyPrompt} data-catalog-key={prompt.id}>
    <span className={css.tileName}>{t('keyTitle', { name: prompt.name })}</span>
    <div className={css.field}>
      <label htmlFor="connectors-catalog-key">{t('keyLabel')}</label>
      <input id="connectors-catalog-key" type="password" value={prompt.value} disabled={prompt.saving}
        aria-invalid={prompt.invalid || prompt.failed || undefined}
        onChange={(event) => { actions.editCatalogKey(event.target.value) }} />
      <span className={css.hint}>{t('keyHint')}</span>
      {prompt.helpUrl !== undefined && <a className={`${css.hint} ${css.link}`} href={prompt.helpUrl} target="_blank" rel="noreferrer">{t('keyHelp')}</a>}
    </div>
    {prompt.invalid && <p className={css.error} role="alert">{t('keyInvalid')}</p>}
    {prompt.failed && <p className={css.error} role="alert">{t('keyFailed')}</p>}
    <div className={css.actions}>
      <Button size="sm" disabled={prompt.saving} onClick={() => { void actions.saveCatalogKey() }}>
        {prompt.saving ? t('saving') : t('save')}
      </Button>
      <Button size="sm" disabled={prompt.saving} onClick={() => { actions.cancelCatalogKey() }}>{t('cancel')}</Button>
    </div>
  </div>
}

/**
 * Render the connector catalog with its search, chips, recommendations, and grouped sections.
 * @param props - current catalog state, gestures, and localized copy.
 * @returns the catalog panel.
 */
export function CatalogPanel(props: CatalogPanelProps) {
  const { catalog, actions, t } = props
  const empty = catalog.recommended.length === 0 && catalog.sections.length === 0
  return <section className={css.catalog} data-connector-catalog aria-label={t('catalogTitle')}>
    <div className={css.catalogHead}>
      <h3 className={css.formTitle}>{t('catalogTitle')}</h3>
      <span className={css.hint}>{t('catalogHint')}</span>
    </div>
    <div className={css.catalogTools}>
      <input className={css.search} type="search" placeholder={t('searchPlaceholder')} aria-label={t('search')}
        value={catalog.query} onChange={(event) => { actions.setCatalogQuery(event.target.value) }} />
      <Button size="sm" onClick={() => { actions.custom() }}>{t('custom')}</Button>
    </div>
    <div className={css.chips} role="group" aria-label={t('catalogTitle')}>
      <button type="button" className={css.chip} aria-pressed={catalog.filter === 'all'}
        onClick={() => { actions.setCatalogFilter('all') }}>{t('allCategories')}</button>
      {CATALOG_CATEGORIES.map(category => <button key={category} type="button" className={css.chip}
        aria-pressed={catalog.filter === category}
        onClick={() => { actions.setCatalogFilter(category) }}>{t(categoryKey(category))}</button>)}
    </div>
    {catalog.key !== undefined && <KeyPrompt prompt={catalog.key} t={t} actions={actions} />}
    {catalog.oauth !== undefined && <OAuthPromptView prompt={catalog.oauth} t={t} actions={actions} />}
    {empty
      ? <p className={css.notice}>{t('noMatches')}</p>
      : <>
        {catalog.recommended.length > 0 && <div className={css.catalogSection} data-catalog-section="recommended">
          <h4 className={css.sectionTitle}>{t('recommended')}</h4>
          <ul className={css.tiles}>
            {catalog.recommended.map(tile => <CatalogTileView key={tile.id} tile={tile} catalog={catalog} t={t} actions={actions} />)}
          </ul>
        </div>}
        {catalog.sections.map(section => <div key={section.category} className={css.catalogSection}
          data-catalog-section={section.category}>
          <h4 className={css.sectionTitle}>{t(categoryKey(section.category))}</h4>
          <ul className={css.tiles}>
            {section.tiles.map(tile => <CatalogTileView key={tile.id} tile={tile} catalog={catalog} t={t} actions={actions} />)}
          </ul>
          {(section.hidden > 0 || section.expanded) && <Button size="sm"
            onClick={() => { actions.expandCatalog(section.category) }}>
            {section.expanded ? t('collapse') : t('showAll')}
          </Button>}
        </div>)}
      </>}
  </section>
}

/** The card's own server list heading, kept beside the catalog. */
export function ConfiguredServersTitle({ t }: { t: CatalogPanelProps['t'] }) {
  return <h3 className={css.formTitle}>{t('serversTitle')}</h3>
}
