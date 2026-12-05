import { existsSync, readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import { PLOTLY_RENDER_SOURCE } from './lib/plotly-runtime.mts'

const svgUrl = 'data:image/svg+xml,'
const runtime = new URL('../assets/plotly.min.js.br', import.meta.url)
const markup = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:" +
  '"><div id="chart"></div>'

export function offlinePlotly() {
  let browser
  let context
  let page
  async function open() {
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const executablePath = process.env.BOTLING_REPORT_CHROMIUM ??
      (process.platform === 'darwin' && existsSync(macChrome) ? macChrome : undefined)
    browser = await chromium.launch({ executablePath, timeout: 8000, chromiumSandbox: true })
    context = await browser.newContext({ serviceWorkers: 'block', offline: true, acceptDownloads: false })
    await context.route('**/*', (route) => route.abort())
    page = await context.newPage()
    await page.setContent(markup, { timeout: 3000 })
    const plotly = brotliDecompressSync(readFileSync(runtime), { maxOutputLength: 8 * 1024 ** 2 }).toString('utf8')
    await page.addScriptTag({ content: plotly })
    await page.addScriptTag({ content: PLOTLY_RENDER_SOURCE })
  }
  return {
    async render(json) {
      if (!page) await open()
      let timeout
      try {
        const result = await Promise.race([
          page.evaluate((figure) => globalThis.renderPlotlySvg(figure), json),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Plotly timed out')), 5000)
          }),
        ])
        if (result && typeof result.figureError === 'string') return result
        if (typeof result !== 'string' || !result.startsWith(svgUrl) || result.length > 12 * 1024 ** 2) {
          throw new Error('Plotly did not return a bounded SVG')
        }
        return decodeURIComponent(result.slice(svgUrl.length))
      } finally {
        clearTimeout(timeout)
      }
    },
    async close() {
      await browser?.close()
    },
  }
}
