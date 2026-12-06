import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, errors, type BrowserServer } from 'playwright-core'
import { within } from '../engines/process.ts'
import { maxHeight, renderCsp } from './document.ts'

const url = 'http://render.invalid/'
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const launchLimit = 3_000
const renderLimit = 3_000
const exitLimit = 2_000
const timeout = new Error('HTML preview timed out')

async function retire(server: BrowserServer, force: boolean) {
  const pid = server.process().pid
  if (force) await within(server.kill(), exitLimit)
  else await within(server.close(), exitLimit).catch(() => within(server.kill(), exitLimit))
  if (!pid) return
  const deadline = performance.now() + exitLimit
  const forceAt = force ? performance.now() : deadline - exitLimit / 2
  let signalled = false
  while (true) {
    try {
      process.kill(-pid, 0)
      if (!signalled && performance.now() >= forceAt) {
        process.kill(-pid, 'SIGKILL')
        signalled = true
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    if (performance.now() >= deadline) throw new Error('Preview process group exit unconfirmed')
    await delay(20)
  }
}

export type PreviewOptions = { width: number; theme: 'light' | 'dark' }
type Diagnostics = { console: string[]; pageErrors: string[]; blockedRequests: number }
export type PreviewResult = Diagnostics & (
  { height: number; screenshotHeight: number; png: Buffer } | { error: string }
)

async function screenshot(server: BrowserServer, html: string, options: PreviewOptions,
  diagnostics: Diagnostics, live: () => boolean) {
  const browser = await chromium.connect(server.wsEndpoint(), { timeout: renderLimit })
  const context = await browser.newContext({
    viewport: { width: options.width, height: 1 }, colorScheme: options.theme,
    offline: true, serviceWorkers: 'block', acceptDownloads: false,
  })
  let served = false
  await context.route('**/*', async (route) => {
    const request = route.request()
    if (!served && request.url() === url && request.isNavigationRequest()) {
      served = true
      await route.fulfill({ body: html, headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': 'sandbox allow-scripts; ' + renderCsp,
        'X-Content-Type-Options': 'nosniff', 'X-DNS-Prefetch-Control': 'off',
      } })
    } else {
      diagnostics.blockedRequests++
      await route.abort('blockedbyclient')
    }
  })
  const page = await context.newPage()
  const collect = (list: string[], text: string) => { if (list.length < 24) list.push(text.slice(0, 512)) }
  page.on('console', (message) => collect(diagnostics.console, `${message.type()}: ${message.text()}`))
  page.on('pageerror', (error) => collect(diagnostics.pageErrors, error.message))
  if (!live()) throw new Error('Preview scope expired')
  await page.goto(url, { waitUntil: 'load', timeout: renderLimit })
  const height = await page.evaluate(async () => {
    await document.fonts.ready
    const body = document.body
    return Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight))
  })
  const screenshotHeight = Math.max(1, Math.min(height, 1200))
  await page.setViewportSize({ width: options.width, height: screenshotHeight })
  const png = await page.screenshot({ animations: 'disabled', timeout: renderLimit })
  if (png.length > 3 * 1024 * 1024 || !Number.isSafeInteger(height) || height < 0 || height > maxHeight) {
    throw new Error('Preview exceeds output limits')
  }
  return { height, screenshotHeight, png }
}

export class HtmlPreview {
  #running?: Promise<PreviewResult>
  #retiring?: BrowserServer

  async preview(html: string, options: PreviewOptions, live: () => boolean): Promise<PreviewResult> {
    const diagnostics: Diagnostics = { console: [], pageErrors: [], blockedRequests: 0 }
    if (this.#running) return { ...diagnostics, error: 'HTML preview is busy' }
    const run = this.#run(html, options, live, diagnostics)
    this.#running = run
    try { return await run }
    finally { this.#running = undefined }
  }

  async #run(html: string, options: PreviewOptions,
    live: () => boolean, diagnostics: Diagnostics): Promise<PreviewResult> {
    let force = true
    try {
      if (this.#retiring) {
        await retire(this.#retiring, true)
        this.#retiring = undefined
      }
      if (!live()) throw new Error('Preview scope expired')
      const executablePath = process.env.BOTLING_HTML_CHROMIUM ??
        (process.platform === 'darwin' && existsSync(chrome) ? chrome : undefined)
      this.#retiring = await chromium.launchServer({
        executablePath, host: '127.0.0.1', timeout: launchLimit, chromiumSandbox: true,
        handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false,
        args: [
          '--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        ],
      })
      if (!live()) throw new Error('Preview scope expired')
      const shot = screenshot(this.#retiring, html, options, diagnostics, live)
      const result = await within(shot, renderLimit, timeout)
      force = false
      return { ...diagnostics, ...result }
    } catch (error) {
      return { ...diagnostics, error: error === timeout || error instanceof errors.TimeoutError
        ? timeout.message : 'HTML preview failed or sandboxed Chromium is unavailable' }
    } finally {
      if (this.#retiring) {
        await retire(this.#retiring, force)
        this.#retiring = undefined
      }
    }
  }

  async close() {
    await this.#running?.catch(() => undefined)
    if (this.#retiring) {
      await retire(this.#retiring, true)
      this.#retiring = undefined
    }
  }
}
