/**
 * Launch an unpacked Windows Desktop build on an empty DSH_HOME and require a visible workspace window.
 * Usage: node fork-smoke-window.mjs <application.exe> <output-directory>
 * Intended for a disposable machine: a packaged launch registers the dsh:// protocol handler.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [executable, outputArgument] = process.argv.slice(2)
if (!executable || !outputArgument) throw new Error('Usage: node fork-smoke-window.mjs <application.exe> <output-directory>')
const output = resolve(outputArgument)
mkdirSync(output, { recursive: true })
const isolated = mkdtempSync(join(tmpdir(), 'dsh-window-smoke-'))
const port = 9333
const deadline = Date.now() + 300_000

const application = spawn(resolve(executable), [`--remote-debugging-port=${port}`, `--user-data-dir=${join(isolated, 'userData')}`], {
  env: { ...process.env, DSH_HOME: join(isolated, 'home'), DSH_AGENTS_HOME: join(isolated, 'agents') },
  stdio: 'ignore',
})
let exit
application.on('exit', (code, signal) => { exit = { code, signal } })
application.on('error', (error) => { exit = { error: String(error) } })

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

try {
  const welcome = await until('the welcome window', async () => {
    const page = (await targets()).find((target) => target.url.includes('welcome'))
    return page && await evaluate(page, 'typeof window.dshWelcome?.skip === "function" && document.body.innerText.length > 0') ? page : undefined
  })
  await screenshot(welcome, 'welcome.png')
  // The welcome window closes as the workspace opens, so the reply to this command may never arrive.
  await evaluate(welcome, 'void window.dshWelcome.skip()')
  const workspace = await until('a visible workspace window', async () => {
    const page = (await targets()).find((target) => target.url.startsWith('dsh-app://app/'))
    return page && await evaluate(page, 'document.visibilityState === "visible" && document.body.innerText.trim().length > 40') ? page : undefined
  })
  await delay(5000)
  await screenshot(workspace, 'workspace.png')
  const text = await evaluate(workspace, 'document.body.innerText')
  writeFileSync(join(output, 'workspace.txt'), text)
  if (/Web RPC failed/u.test(text)) throw new Error('The workspace window shows a Web RPC failure')
  console.log('window smoke: workspace window is visible')
} finally {
  if (!exit) {
    try {
      execFileSync('taskkill', ['/PID', String(application.pid), '/T', '/F'], { stdio: 'ignore' })
    } catch (error) {
      console.log(`window smoke: could not stop the application: ${error}`)
    }
  }
}
