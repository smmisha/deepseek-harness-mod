/** IM bridge card against the real Web composition: enable, platform grid, form, and workspace. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, ZH_BROWSER_LOCALE } from './support.ts'

/** The bundle title the Chinese UI shows on its Plugins card. */
const BUNDLE_TITLE = '消息平台（IM）'

/** One booted real composition: the Host scaffold, its browser, and the bundle page's card. */
interface RealCard {
  readonly scaffold: WebScaffold
  readonly browser: Browser
  readonly page: Page
  readonly detail: Locator
  readonly directory: string
}

/**
 * Boot the real Web composition, enable the IM bundle from Plugins, and open its page.
 * @returns the live card and its Host scaffold.
 */
async function openRealCard(): Promise<RealCard> {
  const directory = await mkdtemp(join(tmpdir(), 'im-web-'))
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
  const card = panel.locator('[data-plugin-group="more"] [data-plugin-package="@deepseek-ai/dsh-im-bundle"]')
  await card.waitFor()
  const toggle = card.getByRole('switch', { name: `启用 ${BUNDLE_TITLE}`, exact: true })
  await toggle.click()
  await toggle.and(page.locator('[aria-checked="true"]')).waitFor({ state: 'visible' })
  await card.getByRole('button', { name: `查看 ${BUNDLE_TITLE}`, exact: true }).click()
  const detail = panel.locator('[data-plugin-detail="@deepseek-ai/dsh-im-bundle"]')
  await detail.waitFor({ timeout: 10_000 })
  return { scaffold, browser, page, detail, directory }
}

/** Close the browser and the Host scaffold, then drop the temporary profile. */
async function closeRealCard(card: RealCard): Promise<void> {
  try { await card.browser.close() } finally {
    try { await card.scaffold.close() } finally { await rm(card.directory, { recursive: true, force: true }) }
  }
}

it('shows the platform grid and the workspace in the real Web composition', async () => {
  const card = await openRealCard()
  const { detail } = card
  try {
    await detail.locator('[data-im-platform]').first().waitFor({ timeout: 20_000 })
    const platforms = detail.locator('[data-im-platform]')
    await expect.poll(async () => platforms.count()).toBe(8)
    const telegram = detail.locator('[data-im-platform="telegram"]')
    await expect.poll(async () => telegram.getByText('即将推出', { exact: true }).count()).toBe(0)
    for (const id of ['weixin', 'feishu', 'wecom']) {
      await expect.poll(async () => detail.locator(`[data-im-platform="${id}"]`).getByText('即将推出', { exact: true }).count()).toBe(1)
    }
    for (const id of ['discord', 'slack', 'qq', 'dingtalk']) {
      await expect.poll(async () => detail.locator(`[data-im-platform="${id}"]`).getByText('即将推出', { exact: true }).count()).toBe(0)
    }
    await telegram.getByRole('button', { name: '连接 Telegram', exact: true }).click()
    const form = detail.locator('[data-im-form="telegram"]')
    await form.waitFor()
    const token = form.locator('input[type="password"]')
    await expect.poll(async () => token.count()).toBe(1)
    await token.fill('123456:not-a-real-token')
    await form.getByRole('button', { name: '取消', exact: true }).click()
    await expect.poll(async () => detail.locator('[data-im-form="telegram"]').count()).toBe(0)

    const forms = [
      { id: 'discord', passwords: 1, texts: 0 },
      { id: 'slack', passwords: 2, texts: 0 },
      { id: 'qq', passwords: 1, texts: 1 },
      { id: 'dingtalk', passwords: 1, texts: 1 },
    ] as const
    for (const expected of forms) {
      const platform = detail.locator(`[data-im-platform="${expected.id}"]`)
      await platform.getByRole('button').click()
      const platformForm = detail.locator(`[data-im-form="${expected.id}"]`)
      await platformForm.waitFor()
      await expect.poll(async () => platformForm.locator('input[type="password"]').count()).toBe(expected.passwords)
      await expect.poll(async () => platformForm.locator('input[type="text"]').count()).toBe(expected.texts)
      await platformForm.getByRole('button', { name: '取消', exact: true }).click()
      await expect.poll(async () => detail.locator(`[data-im-form="${expected.id}"]`).count()).toBe(0)
    }

    const workspace = detail.locator('#im-workspace')
    await expect.poll(async () => workspace.inputValue()).toMatch(/im[\\/]workspace$/)
    const target = join(card.directory, 'im-sessions')
    await workspace.fill(target)
    await detail.getByRole('button', { name: '保存工作区', exact: true }).click()
    await detail.getByText('工作区已保存。', { exact: true }).waitFor()
    await expect.poll(async () => workspace.inputValue()).toBe(target)
  } finally {
    await closeRealCard(card)
  }
})
