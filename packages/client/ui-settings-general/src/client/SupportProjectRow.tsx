/**
 * Voluntary support link in General Settings: the application is free, and a
 * person who finds it useful may donate through the project's Tribute page.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './SupportProjectRow.module.css'

/** The project's Tribute donation page. */
const SUPPORT_URL = 'https://web.tribute.tg/d/NQl'

/**
 * Render the optional donation row. Donating never unlocks anything and the
 * row never asks for a subscription: it is one outbound link beside a short
 * description of the free product.
 * @param props - runtime share and localized copy.
 * @returns the General Settings support row.
 */
export function SupportProjectRow({ t }: PropsRuntime<'settings.general.item'> & PropsLocale<'settings'>) {
  return <div>
    <div>
      <div>{t('general.support.title')}</div>
      <div>{t('general.support.description')}</div>
    </div>
    <a className={css.support} href={SUPPORT_URL} target="_blank" rel="noopener noreferrer">
      {t('general.support.action')}
    </a>
  </div>
}
