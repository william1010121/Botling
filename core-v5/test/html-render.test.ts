import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, test, vi } from 'vitest'
import { startDaemon } from '../src/daemon.ts'
import type { EngineAdapter, EngineSession, SessionOptions } from '../src/engines/adapter.ts'
import { htmlLimit, renderDocument } from '../src/visuals/document.ts'
import { HtmlPreview } from '../src/visuals/preview.ts'
import { connectSocket, mcpCall, socketJson } from './fixtures/socket.ts'

const html = '<svg viewBox="0 0 200 100"><text y="20">Example</text></svg>'
const input = { requestId: 'chart', html, title: 'Example chart' }

test('persists only to the live Chat turn, serves socket-only bytes, and keeps refs on the reply', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'botling-html-'))
  const entered = Promise.withResolvers<NonNullable<SessionOptions['mcp']>>()
  const finish = Promise.withResolvers<void>()
  const start = async (options: SessionOptions): Promise<EngineSession> => ({
    id: 'test-session', interrupt: async () => {}, stop: async () => {},
    async turn() {
      entered.resolve(options.mcp!)
      await finish.promise
      return { status: 'completed', text: 'See the chart' }
    },
  })
  const engine: EngineAdapter = { engine: 'codex', start, resume: (_id, options) => start(options) }
  const daemon = await startDaemon({ stateDir, port: 0, engine, coordinatorEngine: 'codex' })
  const api = (path: string, value?: unknown) => socketJson(daemon.socketPath, path, value)
  const root = '/api/bots/alpha'
  try {
    for (const id of ['alpha', 'beta']) await api('/api/bots', { id, name: id })
    const skill = daemon.plugins.list().find(({ pluginId }) => pluginId === 'botling.cards')?.skills
      ?.find(({ path }) => path === 'skills/chart/SKILL.md')
    expect(skill).toBeDefined()
    expect(readFileSync(skill!.file, 'utf8')).toContain('html_render')
    expect(readFileSync(join(skill!.file, '../references/a102.md'), 'utf8')).toContain('核對各組格數')

    const seed = await api(root + '/messages', { requestId: 'seed', text: '/chart' })
    const connection = await entered.promise
    const render = (value: unknown) => mcpCall(connection, 'html_render', value)
    const unscoped = daemon.coordinatorMcp('alpha')
    expect(await mcpCall(unscoped.connection, 'html_render', input)).toMatchObject({ isError: true })
    expect(await render({ ...input, projectId: 'beta' })).toMatchObject({ isError: true })
    expect(await render({ ...input, messageId: seed.body.id + 1 })).toMatchObject({ isError: true })
    expect(await render({ ...input, html: '圖'.repeat(Math.floor(htmlLimit / 3)) })).toMatchObject({ isError: true })
    expect(await render({ ...input, html: '\n'.repeat(htmlLimit / 2 - 1) })).toMatchObject({ id: expect.any(String) })
    const ref = await render({ ...input, requestId: 'svg' })
    expect(ref).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), title: input.title })
    expect(await render({ ...input, requestId: 'svg' })).toEqual(ref)
    expect(await render({ ...input, requestId: 'svg', html: '<p>Conflicting</p>' })).toMatchObject({ isError: true })
    for (let i = 0; i < 6; i++) expect(await render({ ...input, requestId: 'item-' + i })).not.toHaveProperty('isError')
    expect(await render({ ...input, requestId: 'ninth' })).toMatchObject({ isError: true })
    expect((await api(root + '/snapshot')).body.messages[0].htmlRenders).toHaveLength(8)

    const path = root + '/html-renders/' + ref.id
    const response = await connectSocket(daemon.socketPath, path)
    expect(response.statusCode).toBe(200)
    expect(response.headers).toMatchObject({
      'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
      'content-security-policy': "sandbox; default-src 'none'", 'x-content-type-options': 'nosniff',
    })
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toContain(html)
    expect((await api(path.replace('/alpha/', '/beta/'))).status).toBe(404)
    expect((await api(root + '/html-renders/constructor')).status).toBe(404)
    const loopback = 'http://localhost:' + daemon.port
    expect((await fetch(loopback + path)).status).toBe(404)
    expect((await (await fetch(loopback + root + '/snapshot')).json()).messages[0]).not.toHaveProperty('htmlRenders')

    finish.resolve()
    await vi.waitFor(async () => {
      const { body } = await api(root + '/snapshot')
      expect(body.messages).toMatchObject([{ id: seed.body.id }, { text: 'See the chart',
        htmlRenders: expect.arrayContaining([ref]) }])
      expect(body.messages[0]).not.toHaveProperty('htmlRenders')
    })
  } finally {
    finish.resolve()
    await daemon.close()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('normalizes HTML/SVG and removes author navigation, embedding and policy tags', () => {
  const document = renderDocument(`<!-- <head> --><html><head id="author">
    <base href="https://example.invalid"><meta http-equiv="refresh" content="0;url=/">
    <link rel="dns-prefetch" href="https://example.invalid"></head>
    <template><iframe src="https://example.invalid"></iframe></template>
    <a target="_blank" ping="/ping" download>Label</a>${html}`)
  for (const invalid of ['<base', 'http-equiv="refresh"', '<link', '<iframe', 'target=', 'ping=', 'download']) {
    expect(document).not.toContain(invalid)
  }
  expect(document).toContain(html)
  expect(document).toContain("default-src 'none'")
  expect(document.indexOf('<meta charset')).toBeLessThan(document.indexOf('Label'))
})

test('injects theme defaults after the policy and ahead of the author cascade', () => {
  const style = '<style>:root{--c1:rebeccapurple}</style>'
  const document = renderDocument('<head>' + style + '</head><p>Chart</p>')
  const policy = document.indexOf('http-equiv="Content-Security-Policy"')
  const defaults = document.indexOf('--c1:')
  expect(policy).toBeGreaterThan(0)
  expect(defaults).toBeGreaterThan(policy)
  expect(defaults).toBeLessThan(document.indexOf(style))
  expect(document).toContain('@media (prefers-color-scheme: dark)')
})

const chrome = process.env.BOTLING_HTML_CHROMIUM ?? (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : chromium.executablePath())
const options = { width: 356, theme: 'dark' } as const

test.skipIf(!existsSync(chrome))('measures root padding and stops viewport-driven growth in a browser', async () => {
  const browser = await chromium.launch({ executablePath: chrome })
  try {
    const page = await browser.newPage()
    const parentURL = 'http://charts.invalid/'
    await page.route(parentURL, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }))
    for (const [css, content, minHeight, maxHeight] of [
      ['html,body{height:100%}body{margin:8px}', '<p style="margin:0">Chart</p>', 16, 224],
      ['body{margin:8px 0;min-height:100vh}', '<p style="margin:0">Chart</p>', 16, 224],
      ['html{padding:8px}body{height:100vh}', '<p style="margin:0">Chart</p>', 16, 224],
      ['body{min-height:110vh}', '<div style="height:300px">Chart</div>', 300, 400],
      ['html,body{height:100%}.a{height:100%;min-height:300px}.b{height:10%}',
        '<div class="a">Chart</div><div class="b">Legend</div>', 300, 400],
    ] as const) {
      await page.goto(parentURL)
      const markup = renderDocument('<style>' + css + '</style>' + content)
      await page.evaluate((srcdoc) => {
        const frame = document.createElement('iframe')
        frame.setAttribute('sandbox', 'allow-scripts')
        frame.style.height = '0px'
        frame.srcdoc = srcdoc
        addEventListener('message', ({ source, data }) => {
          if (source !== frame.contentWindow || data?.type !== 'botling-html-height') return
          if (data.height > 0) frame.dataset.reports = String(Number(frame.dataset.reports ?? 0) + 1)
          frame.style.height = Math.max(1, Math.min(data.height, 4096)) + 'px'
        })
        document.body.append(frame)
      }, markup)
      const frame = page.locator('iframe[data-reports]')
      const heights = await frame.evaluate(async (el) => {
        const read = () => ({ reports: Number(el.getAttribute('data-reports')), height: el.getBoundingClientRect().height })
        const afterPaints = async () => {
          for (let i = 0; i < 12; i++) await new Promise<void>(done => requestAnimationFrame(() => done()))
          return read()
        }
        // The zero-height frame can report padding before it lays out the first line.
        // Once layout settles, applying a height must stop producing additional reports.
        return [await afterPaints(), await afterPaints()]
      })
      expect(heights[1], css).toEqual(heights[0])
      expect(heights[1].reports, css).toBeLessThanOrEqual(4)
      expect(heights[1].height, css).toBeGreaterThanOrEqual(minHeight)
      expect(heights[1].height, css).toBeLessThanOrEqual(maxHeight)
    }
  } finally {
    await browser.close()
  }
})

test.skipIf(!existsSync(chrome))('reports a chart drawn asynchronously as its initial height is applied', async () => {
  const browser = await chromium.launch({ executablePath: chrome })
  try {
    const page = await browser.newPage()
    const parentURL = 'http://charts.invalid/'
    await page.route(parentURL, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }))
    await page.goto(parentURL)
    const singleDraw = renderDocument(`
      <div style="height:20px">Chart</div><div id="plot"></div>
      <script>
        addEventListener('resize', () => {
          if (innerHeight === 20) document.querySelector('#plot').style.height = '300px'
        })
      </script>`)
    const resourceDraw = renderDocument(`
      <style id="author"></style>
      <div style="height:20px">Chart</div><div id="plot"></div><img hidden alt="">
      <script>
        window.ResizeObserver = class { observe() {} }
        addEventListener('resize', function ready() {
          if (innerHeight !== 20) return
          removeEventListener('resize', ready)
          setTimeout(() => {
            document.querySelector('#author').sheet.insertRule('#plot{height:300px}')
            document.querySelector('img').dispatchEvent(new Event('load'))
          }, 16)
        })
      </script>`)
    const charts = [
      { name: 'resize', srcdoc: singleDraw, expectedHeight: 320 },
      { name: 'resource', srcdoc: resourceDraw, expectedHeight: 320 },
      ...[[3, 16], [6, 8], [6, 16]].map(([rows, delay]) => ({
        name: `rows-${rows}-${delay}ms`,
        expectedHeight: 20 + rows * 40,
        srcdoc: renderDocument(`<div style="height:20px">Chart</div><div id="plot"></div>
          <script>
            let rows = 0
            function drawRow() {
              const row = document.createElement('div')
              row.style.height = '40px'
              document.querySelector('#plot').append(row)
              if (++rows < ${rows}) setTimeout(drawRow, ${delay})
            }
            setTimeout(drawRow, ${delay})
          </script>`),
      })),
    ]
    const trialsPerChart = 5
    await page.evaluate(({ charts, count }) => {
      const frames = charts.flatMap(chart => Array.from({ length: count }, () => ({
        ...chart, frame: document.createElement('iframe'),
      })))
      addEventListener('message', ({ source, data }) => {
        const item = frames.find(({ frame }) => frame.contentWindow === source)
        if (!item || data?.type !== 'botling-html-height') return
        item.frame.dataset.reports = [...(item.frame.dataset.reports?.split(',') ?? []), data.height].join(',')
        item.frame.style.height = Math.max(1, Math.min(data.height, 4096)) + 'px'
        item.frame.toggleAttribute('data-full-height', data.height === item.expectedHeight)
      })
      for (const { frame, srcdoc, name } of frames) {
        frame.dataset.chart = name
        frame.setAttribute('sandbox', 'allow-scripts')
        frame.style.cssText = 'width:356px;height:0;border:0'
        // Chromium can defer paint and ResizeObserver in a sandbox outside the viewport.
        if (name === 'rows-6-16ms') frame.style.cssText += ';position:absolute;top:3000px'
        frame.srcdoc = srcdoc
        document.body.append(frame)
      }
    }, { charts, count: trialsPerChart })
    try {
      await page.waitForFunction(
        count => document.querySelectorAll('iframe[data-full-height]').length === count,
        charts.length * trialsPerChart, { timeout: 8_000 },
      )
    } catch (error) {
      const stalled = await Promise.all(page.frames().slice(1).map(async (frame) => {
        const element = await frame.frameElement()
        if (await element.getAttribute('data-full-height') !== null) return null
        const chart = await element.getAttribute('data-chart')
        const reports = await element.getAttribute('data-reports')
        const layout = await frame.evaluate(() => {
          const plot = document.querySelector('#plot')
          return { viewport: innerHeight, plotHeight: plot?.getBoundingClientRect().height, rows: plot?.childElementCount }
        })
        return { chart, reports, layout }
      }))
      throw new Error(`Charts below their full height: ${JSON.stringify(stalled.filter(Boolean))}`, { cause: error })
    }
  } finally {
    await browser.close()
  }
}, 20_000)

test.skipIf(!existsSync(chrome))('returns MCP PNG, measured height and diagnostics from offline Chromium', async () => {
  let requests = 0
  const tracker = createServer((_req, res) => { requests++; res.end() })
  await new Promise<void>((ready) => tracker.listen(0, '127.0.0.1', ready))
  const address = tracker.address()
  if (!address || typeof address === 'string') throw new Error('No tracker address')
  const endpoint = 'http://127.0.0.1:' + address.port
  const dir = mkdtempSync(join(tmpdir(), 'botling-preview-'))
  const daemon = await startDaemon({ stateDir: dir, port: 0 })
  try {
    await socketJson(daemon.socketPath, '/api/bots', { id: 'alpha', name: 'Alpha' })
    const { connection } = daemon.coordinatorMcp('alpha')
    const response = await fetch(connection.url, { method: 'POST', headers: {
      authorization: 'Bearer ' + connection.token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'html_preview', arguments: { ...options, html: `
        <style>body { width: 100%; min-height: 123px }</style>
        <img src="${endpoint}/pixel"><script>
        console.warn('preview-check ' + matchMedia('(prefers-color-scheme: dark)').matches);
        console.log('rtc ' + typeof RTCPeerConnection);
        try { document.cookie; } catch (error) { console.log('origin ' + error.name); }
        fetch('${endpoint}/api').catch(() => {});
        throw new Error('preview-error');
        </script>` },
    } }) })
    expect(response.status).toBe(200)
    const { result } = await response.json()
    const [text, image] = result.content
    expect(JSON.parse(text.text)).toMatchObject({ height: 123, screenshotHeight: 123,
      console: expect.arrayContaining(['warning: preview-check true', 'log: rtc undefined', 'log: origin SecurityError',
        expect.stringContaining('Content Security Policy')]), pageErrors: ['preview-error'] })
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(Buffer.from(image.data, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(requests).toBe(0)
  } finally {
    await daemon.close()
    tracker.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15_000)

test.skipIf(!existsSync(chrome))('times out but holds the slot until the browser group exit is confirmed', async () => {
  const preview = new HtmlPreview()
  const launchServer = chromium.launchServer.bind(chromium)
  const kill = process.kill.bind(process)
  let group: number | undefined
  let hold = true
  let probed = false
  const checking = Promise.withResolvers<void>()
  const launch = vi.spyOn(chromium, 'launchServer').mockImplementationOnce(async (options) => {
    const server = await launchServer(options)
    group = server.process().pid
    return server
  })
  const check = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (hold && group && pid === -group) {
      if (signal === 0) {
        probed = true
        checking.resolve()
        return true
      }
      if (probed && signal === 'SIGKILL') return true
    }
    return kill(pid, signal)
  })
  try {
    const stuck = preview.preview(renderDocument('<script>while (true) {}</script>'), options, () => true)
    await Promise.race([checking.promise, stuck.then(() => { throw new Error('Preview finished before group check') })])
    expect(await preview.preview(renderDocument(html), options, () => true)).toMatchObject({
      error: 'HTML preview is busy',
    })
    hold = false
    expect(await stuck).toMatchObject({ error: 'HTML preview timed out' })
    expect(group).toBeDefined()
    expect(() => kill(-group!, 0)).toThrow(/ESRCH/)
    expect(await preview.preview(renderDocument('<div style="height: 40px">OK</div>'), options, () => true))
      .toMatchObject({ height: 40, png: expect.any(Buffer) })
  } finally {
    hold = false
    check.mockRestore()
    launch.mockRestore()
    await preview.close()
  }
}, 15_000)
