/** MCP connectors card against the real Web composition: enable, add, probe, delete, and inherited entries. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { load } from 'js-yaml'
import { expect, it, vi } from 'vitest'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspaceZh, ZH_BROWSER_LOCALE } from './support.ts'

/** The bundle title the Chinese UI shows on its Plugins card. */
const BUNDLE_TITLE = '连接器（MCP）'

/** One settings patch document as the profile stores it. */
type SettingsPatch = Array<{ id?: string; config?: { servers?: Record<string, Record<string, unknown>> } }>

/** One booted real composition: the Host scaffold, its browser, and the bundle page's card. */
interface RealCard {
  readonly scaffold: WebScaffold
  readonly browser: Browser
  readonly page: Page
  readonly detail: Locator
  readonly directory: string
  readonly settingsPath: string
}

/** Read the configured server entries out of the scaffold profile's patch. */
async function configuredServers(settingsPath: string): Promise<Record<string, Record<string, unknown>>> {
  const patch = load(await readFile(settingsPath, 'utf8')) as SettingsPatch
  return patch.find(entry => entry.id === 'mcp-manager')?.config?.servers ?? {}
}

/**
 * Boot the real Web composition, enable the connectors bundle from Plugins, and open its page.
 * @param inherited - whether the profile composes one inherited server.
 * @returns the live card and its Host scaffold.
 */
async function openRealCard(inherited: boolean): Promise<RealCard> {
  const directory = await mkdtemp(join(tmpdir(), 'connectors-web-'))
  const defaults = join(directory, 'connectors-defaults')
  if (inherited) {
    // A profile bundle supplies the base layer; a CLI overlay would refuse settings writes.
    await mkdir(defaults, { recursive: true })
    await writeFile(join(defaults, 'package.json'), JSON.stringify({
      name: 'connectors-defaults', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }))
    await writeFile(join(defaults, 'cordis.patch.yml'),
      '- id: mcp-manager\n  config:\n    servers:\n      inherited:\n        transport: streamable-http\n        url: http://127.0.0.1:1/inherited\n        enabled: false\n')
  }
  const harnessHome = join(directory, 'home')
  const scaffold = await launchWebScaffold({
    profile: { packages: inherited ? [{ dir: defaults, enabled: true }] : [] },
    harnessHome,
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
  const card = page.locator('[data-plugin-package="@deepseek-ai/dsh-connectors-bundle"]')
  await panel.locator('[data-plugin-group="more"] [data-plugin-package="@deepseek-ai/dsh-connectors-bundle"]').waitFor()
  const toggle = card.getByRole('switch', { name: `启用 ${BUNDLE_TITLE}`, exact: true })
  await toggle.click()
  await toggle.and(page.locator('[aria-checked="true"]')).waitFor({ state: 'visible' })
  await card.getByRole('button', { name: `查看 ${BUNDLE_TITLE}`, exact: true }).click()
  const detail = panel.locator('[data-plugin-detail="@deepseek-ai/dsh-connectors-bundle"]')
  await detail.waitFor({ timeout: 10_000 })
  return { scaffold, browser, page, detail, directory, settingsPath: join(harnessHome, 'profiles/scaffold/cordis.patch.yml') }
}

/** Close the browser and the Host scaffold, then drop the temporary profile. */
async function closeRealCard(card: RealCard): Promise<void> {
  try { await card.browser.close() } finally {
    try { await card.scaffold.close() } finally { await rm(card.directory, { recursive: true, force: true }) }
  }
}

it('shows the empty card and its add form in the real Web composition', async () => {
  const card = await openRealCard(false)
  const { detail, settingsPath } = card
  try {
    await detail.getByText('暂无连接器', { exact: true }).waitFor()
    expect(await detail.textContent()).not.toContain('无法读取服务器状态。')
    // The catalog comes from the shipped data: recommendations, OAuth hints, and road addresses.
    const catalog = detail.locator('[data-connector-catalog]')
    await catalog.getByText('连接器', { exact: true }).waitFor()
    await catalog.getByText('GitHub', { exact: true }).first().waitFor()
    // The bundle also mounts the OAuth host, so an OAuth entry is connectable instead of hinted.
    expect(await catalog.locator('[data-catalog-section="recommended"]').getByRole('button', { name: '连接 GitHub', exact: true }).count()).toBe(1)
    expect(await catalog.getByText('需要 OAuth 登录——即将推出').count()).toBe(0)
    expect(card.scaffold.ctx.get('mcpOAuth')).toBeDefined()
    // GitHub has no stored client id: the real Remote envelope must unwind into the client-id prompt.
    await catalog.locator('[data-catalog-section="recommended"]').getByRole('button', { name: '连接 GitHub', exact: true }).click()
    const githubPrompt = catalog.locator('[data-catalog-oauth="github"][data-oauth-phase="needs-client"]')
    await githubPrompt.getByLabel('Client ID', { exact: true }).waitFor()
    expect(await catalog.getByText('正在开始登录…', { exact: true }).count()).toBe(0)
    expect(await githubPrompt.getByRole('link', { name: '打开应用设置', exact: true }).getAttribute('href'))
      .toBe('https://github.com/settings/developers')
    expect(await githubPrompt.getByLabel('Client Secret', { exact: true }).count()).toBe(0)
    await githubPrompt.getByRole('button', { name: '取消', exact: true }).click()
    await vi.waitFor(async () => { expect(await githubPrompt.count()).toBe(0) })
    // A no-sign-in connector connects through the real settings form.
    const search = catalog.getByLabel('搜索', { exact: true })
    await search.fill('DeepWiki')
    await catalog.getByRole('button', { name: '连接 DeepWiki', exact: true }).click()
    await detail.locator('[data-connectors-servers] [data-connector="deepwiki"]').waitFor()
    await vi.waitFor(async () => {
      expect((await configuredServers(settingsPath)).deepwiki).toMatchObject({
        transport: 'streamable-http', url: 'https://mcp.deepwiki.com/mcp',
      })
    })
    await detail.getByRole('button', { name: '删除 deepwiki', exact: true }).click()
    await vi.waitFor(async () => { expect(await configuredServers(settingsPath)).not.toHaveProperty('deepwiki') })
    // A key connector stores the key in the credential vault and keeps only a template.
    await search.fill('Amap')
    await catalog.getByRole('button', { name: '连接 Amap', exact: true }).click()
    await catalog.getByLabel('API 密钥', { exact: true }).fill('e2e-secret-key')
    await catalog.getByRole('button', { name: '保存', exact: true }).click()
    await detail.locator('[data-connectors-servers] [data-connector="amap"]').waitFor()
    await vi.waitFor(async () => {
      expect((await configuredServers(settingsPath)).amap).toMatchObject({
        transport: 'streamable-http',
        url: 'https://mcp.amap.com/mcp?key=${credential:CONNECTOR_AMAP_KEY}',
      })
    })
    expect(await detail.textContent()).not.toContain('e2e-secret-key')
    await detail.getByRole('button', { name: '删除 amap', exact: true }).click()
    await vi.waitFor(async () => { expect(await configuredServers(settingsPath)).not.toHaveProperty('amap') })
    // The custom form still opens from the catalog toolbar.
    await detail.getByRole('button', { name: '添加', exact: true }).click()
    await detail.getByLabel('名称', { exact: true }).waitFor()
    await detail.getByLabel('名称', { exact: true }).fill('local')
    await detail.getByLabel('命令', { exact: true }).fill('npx')
    await detail.getByRole('button', { name: '取消', exact: true }).click()
    await detail.getByText('暂无连接器', { exact: true }).waitFor()
  } finally { await closeRealCard(card) }
})

it('adds, probes, disables, and deletes MCP servers through the real Host', async () => {
  const card = await openRealCard(true)
  const { detail, settingsPath } = card
  try {
    // The base composition's server is listed from the manager stream and cannot be deleted.
    const inheritedRow = detail.locator('[data-connector="inherited"]')
    await inheritedRow.waitFor()
    await inheritedRow.getByText('已禁用', { exact: true }).waitFor({ timeout: 20_000 })
    expect(await inheritedRow.getByText('继承', { exact: true }).count()).toBe(1)
    expect(await inheritedRow.getByRole('button', { name: '删除 inherited', exact: true }).count()).toBe(0)
    // Adding a streamable-http server writes one entry through the manager's settings form.
    await detail.getByRole('button', { name: '添加', exact: true }).click()
    await detail.getByLabel('名称', { exact: true }).fill('remote')
    await detail.getByLabel('传输方式', { exact: true }).selectOption('streamable-http')
    await detail.getByLabel('URL', { exact: true }).fill('http://127.0.0.1:1/mcp')
    await detail.getByLabel('请求头', { exact: true }).fill('Authorization: Bearer top-secret')
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    const remoteRow = detail.locator('[data-connector="remote"]')
    await remoteRow.waitFor()
    await vi.waitFor(async () => {
      expect(await configuredServers(settingsPath)).toMatchObject({
        remote: {
          transport: 'streamable-http',
          url: 'http://127.0.0.1:1/mcp',
          headers: { Authorization: 'Bearer top-secret' },
        },
      })
    })
    // Header names render; the secret value never reaches the page.
    // The row can render from the status stream before the saved entry reaches it.
    await remoteRow.getByText(/请求头：Authorization/u).waitFor()
    expect(await detail.textContent()).not.toContain('top-secret')
    // A duplicate name is refused before any write.
    await detail.getByRole('button', { name: '添加', exact: true }).click()
    await detail.getByLabel('名称', { exact: true }).fill('remote')
    await detail.getByLabel('传输方式', { exact: true }).selectOption('streamable-http')
    await detail.getByLabel('URL', { exact: true }).fill('http://127.0.0.1:1/other')
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    await detail.getByRole('alert').filter({ hasText: '已存在同名服务器。' }).waitFor()
    await detail.getByRole('button', { name: '取消', exact: true }).click()
    expect(await configuredServers(settingsPath)).not.toHaveProperty('remote.other')
    // Probe and restart run through the manager's Remote against the live entry.
    await remoteRow.getByRole('button', { name: '检查 remote', exact: true }).click()
    await remoteRow.getByText(/检查在/u).waitFor({ timeout: 30_000 })
    await remoteRow.getByRole('button', { name: '重启 remote', exact: true }).click()
    await vi.waitFor(async () => {
      expect(await remoteRow.getByRole('button', { name: '重启 remote', exact: true }).isEnabled()).toBe(true)
    })
    // The switch writes the durable intent through the same settings form.
    await remoteRow.getByRole('checkbox', { name: '启用 remote' }).click()
    await vi.waitFor(async () => { expect((await configuredServers(settingsPath)).remote?.enabled).toBe(false) })
    await inheritedRow.getByRole('checkbox', { name: '启用 inherited' }).click()
    await vi.waitFor(async () => { expect((await configuredServers(settingsPath)).inherited?.enabled).toBe(false) })
    // Deleting removes only the user-layer entry; the inherited one stays.
    await remoteRow.getByRole('button', { name: '删除 remote', exact: true }).click()
    await vi.waitFor(async () => { expect(await configuredServers(settingsPath)).not.toHaveProperty('remote') })
    await vi.waitFor(async () => { expect(await detail.locator('[data-connector="remote"]').count()).toBe(0) })
    expect(await detail.locator('[data-connector="inherited"]').count()).toBe(1)
  } finally { await closeRealCard(card) }
})
