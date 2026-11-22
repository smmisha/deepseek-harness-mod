/** Connector catalog panel: search, category chips, recommendations, and connect actions. */
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { CATALOG_CATEGORIES, type CatalogCategoryId } from './catalog.ts'
import type {
  CatalogKeyState, CatalogState, CatalogTile, ConnectorsCardInjected, OAuthPrompt,
} from './connectors-card-controller.ts'
import { NS } from './locales.ts'
import { statusLabel } from './status.ts'
import css from './ConnectorsCard.module.css'

/** Actions the catalog panel forwards to the card controller. */
export type CatalogActions = Pick<
  ConnectorsCardInjected,
  | 'setCatalogQuery' | 'setCatalogFilter' | 'expandCatalog' | 'connect' | 'requestKey'
  | 'editCatalogKey' | 'cancelCatalogKey' | 'saveCatalogKey' | 'custom'
  | 'startOAuth' | 'editOAuthClientId' | 'cancelOAuth' | 'disconnectOAuth'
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

/** One catalog tile: neutral initial, name, description, and its connect state. */
function CatalogTileView({ tile, catalog, t, actions }: {
  tile: CatalogTile
  catalog: CatalogState
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  return <li className={css.tile} data-catalog-tile={tile.id}>
    <span className={css.avatar} aria-hidden="true">{tile.name.slice(0, 1).toUpperCase()}</span>
    <div className={css.tileBody}>
      <span className={css.tileName}>{tile.name}</span>
      <span className={css.tileAbout}>{tile.about}</span>
      {tile.connected && <span className={css.tileState}>{t('connectedLabel')} {statusLabel(tile.status, t)}</span>}
    </div>
    {tile.connected
      ? <span className={css.tileActions}>
        <Tag tone="neutral">{t('connectedLabel')}</Tag>
        {tile.auth === 'oauth' && <Button size="sm" onClick={() => { void actions.disconnectOAuth(tile.id) }}>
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

/** Open the authorization page in the tab the click's gesture allowed; a blocked popup falls back to the inline link. */
async function beginOAuth(id: string, actions: CatalogActions): Promise<void> {
  /* v8 ignore next -- jsdom always has a window; the fallback keeps SSR imports safe. */
  const popup = typeof window === 'undefined' ? null : window.open('about:blank', '_blank')
  const url = await actions.startOAuth(id)
  if (url === undefined || popup === null) {
    popup?.close()
    return
  }
  popup.location.href = url
}

/** One OAuth attempt's prompt: progress, device code, a client-id request, or a failure. */
function OAuthPromptView({ prompt, t, actions }: {
  prompt: OAuthPrompt
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  return <div className={css.keyPrompt} data-catalog-oauth={prompt.id} data-oauth-phase={prompt.phase}>
    <span className={css.tileName}>{t('oauthTitle', { name: prompt.name })}</span>
    {prompt.phase === 'starting' && <span className={css.hint}>{t('oauthStarting')}</span>}
    {prompt.phase === 'browser' && <>
      <span className={css.hint}>{t('oauthWaiting')}</span>
      <a className={css.hint} href={prompt.url} target="_blank" rel="noreferrer">{t('oauthOpenPage')}</a>
    </>}
    {prompt.phase === 'device' && <>
      <span className={css.hint}>{t('oauthDeviceTitle')}</span>
      <span className={css.userCode}>{t('oauthUserCode', { code: prompt.userCode })}</span>
      <a className={css.hint} href={prompt.verificationUri} target="_blank" rel="noreferrer">{t('oauthOpenPage')}</a>
    </>}
    {prompt.phase === 'needs-client' && <>
      <span className={css.hint}>{t('oauthClientHint')}</span>
      <div className={css.field}>
        <label htmlFor="connectors-oauth-client">{t('oauthClientLabel')}</label>
        <input id="connectors-oauth-client" value={prompt.clientId}
          onChange={(event) => { actions.editOAuthClientId(event.target.value) }} />
      </div>
      <Button size="sm" disabled={prompt.clientId.trim() === '' || prompt.saving}
        onClick={() => { void actions.startOAuth(prompt.id, prompt.clientId.trim()) }}>{t('oauthContinue')}</Button>
    </>}
    {prompt.phase === 'error' && <p className={css.error} role="alert">{prompt.error}</p>}
    {prompt.phase !== 'starting' && <div className={css.actions}>
      <Button size="sm" onClick={() => { actions.cancelOAuth() }}>{t('cancel')}</Button>
    </div>}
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
      {prompt.helpUrl !== undefined && <a className={css.hint} href={prompt.helpUrl} target="_blank" rel="noreferrer">{t('keyHelp')}</a>}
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
