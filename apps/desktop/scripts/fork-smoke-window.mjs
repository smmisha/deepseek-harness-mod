/**
 * Launch an unpacked Windows Desktop build on an empty DSH_HOME and require a visible workspace window.
 * Usage: node fork-smoke-window.mjs <application.exe> <output-directory> [locale]
 * A locale id relaunches the same home in that language and saves screenshots of a few sections.
 * Intended for a disposable machine: a packaged launch registers the dsh:// protocol handler.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [executable, outputArgument, locale] = process.argv.slice(2)
if (!executable || !outputArgument) throw new Error('Usage: node fork-smoke-window.mjs <application.exe> <output-directory> [locale]')
const output = resolve(outputArgument)
mkdirSync(output, { recursive: true })
const isolated = mkdtempSync(join(tmpdir(), 'dsh-window-smoke-'))
const port = 9333

let deadline
let application
let exit

function launch() {
  deadline = Date.now() + 300_000
  exit = undefined
  application = spawn(resolve(executable), [`--remote-debugging-port=${port}`, `--user-data-dir=${join(isolated, 'userData')}`], {
    env: { ...process.env, DSH_HOME: join(isolated, 'home'), DSH_AGENTS_HOME: join(isolated, 'agents') },
    stdio: 'ignore',
  })
  application.on('exit', (code, signal) => { exit = { code, signal } })
  application.on('error', (error) => { exit = { error: String(error) } })
}

async function stop() {
  if (exit) return
  try {
    execFileSync('taskkill', ['/PID', String(application.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch (error) {
    console.log(`window smoke: could not stop the application: ${error}`)
  }
  while (!exit) await delay(200)
  // The Host child and the single-instance lock are released shortly after the main process.
  await delay(3000)
}

/** Select a UI language in the isolated profile's patch layer, as the Settings language row does. */
function selectLocale(id) {
  const patch = join(isolated, 'home', 'profiles', 'desktop', 'cordis.patch.yml')
  const current = existsSync(patch) ? readFileSync(patch, 'utf8').replace(/^\[\]\s*$/mu, '') : ''
  mkdirSync(join(patch, '..'), { recursive: true })
  writeFileSync(patch, `${current.trimEnd()}\n- id: locale\n  name: "@deepseek-ai/dsh-client-locale"\n  config:\n    preference: ${id}\n`)
}

/** Click a viewport position, for language-independent navigation of the 1024x720 default window. */
async function click(target, x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await command(target, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
  await delay(3000)
}

async function targets() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
    return (await response.json()).filter((target) => target.type === 'page')
  } catch {
    return []
  }
}

/** Send one DevTools protocol command to a page target and return its result. */
function command(target, method, params) {
  return new Promise((resolveResult, reject) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl)
    const timer = globalThis.setTimeout(() => { socket.close(); reject(new Error(`${method} timed out`)) }, 15_000)
    socket.onopen = () => { socket.send(JSON.stringify({ id: 1, method, params })) }
    socket.onerror = () => { globalThis.clearTimeout(timer); reject(new Error(`${method} failed`)) }
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.id !== 1) return
      globalThis.clearTimeout(timer)
      socket.close()
      if (message.error) reject(new Error(message.error.message))
      else resolveResult(message.result)
    }
  })
}

async function evaluate(target, expression) {
  const result = await command(target, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result.result.value
}

async function screenshot(target, name) {
  const { data } = await command(target, 'Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(output, name), Buffer.from(data, 'base64'))
}

/** Poll until the probe returns a value, failing when the application exits or the deadline passes. */
async function until(label, probe) {
  let last
  while (Date.now() < deadline) {
    if (exit) throw new Error(`Application exited while waiting for ${label}: ${JSON.stringify(exit)}`)
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      last = error
    }
    await delay(2000)
  }
  const pages = (await targets()).map((target) => target.url)
  throw new Error(`Timed out waiting for ${label}; pages: ${JSON.stringify(pages)}; last error: ${last}`)
}

/** Launch, pass the welcome window, and require a visible workspace; returns its page target. */
async function openWorkspace(suffix) {
  launch()
  const welcome = await until('the welcome window', async () => {
    const page = (await targets()).find((target) => target.url.includes('welcome'))
    return page && await evaluate(page, 'typeof window.dshWelcome?.skip === "function" && document.body.innerText.length > 0') ? page : undefined
  })
  await screenshot(welcome, `welcome${suffix}.png`)
  // A long translation once widened the welcome layout past the fixed window and clipped it.
  // Hidden page sections have a zero-size box; the entry page must still show the tagline and its buttons.
  const clipped = await evaluate(welcome, `document.fonts.ready.then(() => {
    const boxes = [...document.querySelectorAll('.tagline, .actions')]
      .map((element) => ({ name: element.className, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0)
    if (boxes.length < 2) return ['missing content']
    return boxes.filter(({ box }) => box.left < 0 || box.right > window.innerWidth).map(({ name }) => name)
  })`)
  if (!clipped || clipped.length > 0) throw new Error(`Welcome content does not fit the window${suffix}: ${JSON.stringify(clipped)}`)
  // The welcome window closes as the workspace opens, so the reply to this command may never arrive.
  await evaluate(welcome, 'void window.dshWelcome.skip()')
  const workspace = await until('a visible workspace window', async () => {
    const page = (await targets()).find((target) => target.url.startsWith('dsh-app://app/'))
    return page && await evaluate(page, 'document.visibilityState === "visible" && document.body.innerText.trim().length > 40') ? page : undefined
  })
  await delay(5000)
  await screenshot(workspace, `workspace${suffix}.png`)
  const text = await evaluate(workspace, 'document.body.innerText')
  writeFileSync(join(output, `workspace${suffix}.txt`), text)
  if (/Web RPC failed/u.test(text)) throw new Error('The workspace window shows a Web RPC failure')
  console.log(`window smoke: workspace window is visible${suffix}`)
  return workspace
}

try {
  await openWorkspace('')
  if (locale) {
    await stop()
    selectLocale(locale)
    const workspace = await openWorkspace(`-${locale}`)
    const language = await evaluate(workspace, 'document.documentElement.lang')
    if (!language.startsWith(locale)) throw new Error(`Expected the ${locale} interface, found ${language}`)
    // Sidebar rows: Plugins, Automation tasks, and the footer menu.
    for (const [name, x, y] of [['plugins', 64, 158], ['automation', 96, 192], ['menu', 58, 694]]) {
      await click(workspace, x, y)
      await screenshot(workspace, `${name}-${locale}.png`)
      writeFileSync(join(output, `${name}-${locale}.txt`), await evaluate(workspace, 'document.body.innerText'))
    }
  }
} finally {
  await stop()
}
