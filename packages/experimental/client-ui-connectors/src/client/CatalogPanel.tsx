/** Connector catalog panel: search, category chips, recommendations, and connect actions. */
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { CATALOG_CATEGORIES, type CatalogCategoryId } from './catalog.ts'
import type {
  CatalogKeyState, CatalogState, CatalogTile, ConnectorsCardInjected,
} from './connectors-card-controller.ts'
import { NS } from './locales.ts'
import { statusLabel } from './status.ts'
import css from './ConnectorsCard.module.css'

/** Actions the catalog panel forwards to the card controller. */
export type CatalogActions = Pick<
  ConnectorsCardInjected,
  | 'setCatalogQuery' | 'setCatalogFilter' | 'expandCatalog' | 'connect' | 'requestKey'
  | 'editCatalogKey' | 'cancelCatalogKey' | 'saveCatalogKey' | 'custom'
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
function CatalogTileView({ tile, t, actions }: {
  tile: CatalogTile
  t: CatalogPanelProps['t']
  actions: CatalogActions
}) {
  return <li className={css.tile} data-catalog-tile={tile.id}>
    <span className={css.avatar} aria-hidden="true">{tile.name.slice(0, 1).toUpperCase()}</span>
    <div className={css.tileBody}>
      <span className={css.tileName}>{tile.name}</span>
      <span className={css.tileAbout}>{tile.about}</span>
      {tile.connected && <span className={css.tileState}>{t('connectedLabel')} · {statusLabel(tile.status, t)}</span>}
    </div>
    {tile.connected
      ? <Tag tone="neutral">{t('connectedLabel')}</Tag>
      : tile.auth === 'oauth'
        ? <span className={css.tileHint}>{t('oauthSoon')}</span>
        : <Button size="sm" aria-label={`${t('connect')} ${tile.name}`}
          onClick={() => { if (tile.auth === 'key') actions.requestKey(tile.id); else void actions.connect(tile.id) }}>
          {t('connect')}
        </Button>}
  </li>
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
    {empty
      ? <p className={css.notice}>{t('noMatches')}</p>
      : <>
        {catalog.recommended.length > 0 && <div className={css.catalogSection} data-catalog-section="recommended">
          <h4 className={css.sectionTitle}>{t('recommended')}</h4>
          <ul className={css.tiles}>
            {catalog.recommended.map(tile => <CatalogTileView key={tile.id} tile={tile} t={t} actions={actions} />)}
          </ul>
        </div>}
        {catalog.sections.map(section => <div key={section.category} className={css.catalogSection}
          data-catalog-section={section.category}>
          <h4 className={css.sectionTitle}>{t(categoryKey(section.category))}</h4>
          <ul className={css.tiles}>
            {section.tiles.map(tile => <CatalogTileView key={tile.id} tile={tile} t={t} actions={actions} />)}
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
