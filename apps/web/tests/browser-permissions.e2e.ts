/** Browser permissions card against the real Web composition: enable, add, and revoke a grant. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, ZH_BROWSER_LOCALE } from './support.ts'

/** The bundle title the Chinese UI shows on its Plugins card. */
const BUNDLE_TITLE = '浏览器控制'

/** One booted real composition: the Host scaffold, its browser, and the bundle page's card. */
interface RealCard {
  readonly scaffold: WebScaffold
  readonly browser: Browser
  readonly page: Page
  readonly detail: Locator
  readonly directory: string
}

/**
 * Boot the real Web composition, enable the browser bundle from Plugins, and open its page.
 * @returns the live card and its Host scaffold.
 */
async function openRealCard(): Promise<RealCard> {
  const directory = await mkdtemp(join(tmpdir(), 'browser-permissions-web-'))
  const scaffold = await launchWebScaffold({
    profile: { packages: [] },
    harnessHome: join(directory, 'home'),
    extraOverlayPath: [fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url))],
  })
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
  await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '插件', exact: true }).click()
  const panel = page.locator('[data-plugin-panel]')
  await panel.getByRole('heading', { name: '内置插件配置', exact: true }).waitFor({ timeout: 20_000 })
  await panel.getByRole('button', { name: '更多', exact: true }).click()
  const card = panel.locator('[data-plugin-group="more"] [data-plugin-package="@deepseek-ai/dsh-browser-use-bundle"]')
  await card.waitFor()
  const toggle = card.getByRole('switch', { name: `启用 ${BUNDLE_TITLE}`, exact: true })
  await toggle.click()
  await toggle.and(page.locator('[aria-checked="true"]')).waitFor({ state: 'visible' })
  await card.getByRole('button', { name: `查看 ${BUNDLE_TITLE}`, exact: true }).click()
  const detail = panel.locator('[data-plugin-detail="@deepseek-ai/dsh-browser-use-bundle"]')
  await detail.waitFor({ timeout: 10_000 })
  return { scaffold, browser, page, detail, directory }
}

/** Close the browser and the Host scaffold, then drop the temporary profile. */
async function closeRealCard(card: RealCard): Promise<void> {
  try { await card.browser.close() } finally {
    try { await card.scaffold.close() } finally { await rm(card.directory, { recursive: true, force: true }) }
  }
}

it('lists, adds, and revokes a browser action grant in the real Web composition', async () => {
  const card = await openRealCard()
  const { detail } = card
  try {
    await detail.locator('header h2').filter({ hasText: '浏览器权限' }).waitFor({ timeout: 20_000 })
    await detail.getByText('还没有任何站点获得浏览器操作授权。', { exact: true }).waitFor()
    await detail.locator('#browser-permissions-site').fill('example.com')
    await detail.getByRole('checkbox', { name: '更改页面', exact: true }).check()
    await detail.getByRole('button', { name: '添加', exact: true }).click()
    const row = detail.locator('[data-browser-grant]')
    await row.first().waitFor({ timeout: 10_000 })
    await expect.poll(async () => row.count()).toBe(1)
    await expect.poll(async () => row.first().locator('code').textContent()).toBe('example.com')
    await expect.poll(async () => row.first().getByText('更改页面', { exact: true }).count()).toBe(1)
    await row.first().getByRole('button', { name: '撤销 example.com 的权限', exact: true }).click()
    await expect.poll(async () => detail.locator('[data-browser-grant]').count()).toBe(0)
    await detail.getByText('还没有任何站点获得浏览器操作授权。', { exact: true }).waitFor()
  } finally {
    await closeRealCard(card)
  }
})
