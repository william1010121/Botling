import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, expect, test } from 'vitest'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../plugins/report/cli.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'tier1-report-'))
const build = (...flags: string[]) => exec(process.execPath, [cli, '--build-report', ...flags, '--json'], { timeout: 20_000 })
const fixture = (name: string, text: string) => {
  const path = join(dir, name)
  writeFileSync(path, text)
  return path
}
const body = (html: string) => '<main class="rp"><h1>Title</h1>' + html + '</main>'

afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('legacy flag writes a large standalone report with embedded math, warnings and a delivery link', async () => {
  const src = fixture('large.html', body('<p>$x^2$</p><pre>' + '測試'.repeat(30_000) + '</pre>'))
  const output = join(dir, 'artifacts', 'large.html')
  const { stdout } = await build(src, output)
  const result = JSON.parse(stdout)
  expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining('600')], stats: { hasMath: true } })
  expect(result.bytes).toBeGreaterThan(64 * 1024)
  expect(result.link).toMatch(/^\[Title\]\(file:/)
  const html = readFileSync(output, 'utf8')
  expect(html).toContain('class="katex"')
  expect(html).toContain('Content-Security-Policy')
  expect(html).toContain("script-src 'sha256-")
  expect(html).toContain('data:font/woff2')
  expect(html).toContain('測試'.repeat(10))
  expect(Buffer.byteLength(html)).toBe(result.bytes)
  await expect(build(src, output, '--strict')).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('--strict failed') })
  expect(readFileSync(output, 'utf8')).toBe(html)
})

test('CLI rejects foreign reads, active HTML, oversized files and destination symlinks', async () => {
  const good = fixture('good.html', body(''))
  const target = fixture('protected.html', 'unchanged')
  const link = join(dir, 'dangling.html')
  symlinkSync(join(dir, 'absent'), link)
  await expect(build(good, link)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('symlink') })
  expect(existsSync(join(dir, 'absent'))).toBe(false)
  const foreign = join(dir, 'foreign.png')
  symlinkSync('/dev/null', foreign)
  for (const [index, [html, error]] of [
    ['<img/src=https://example.test/track.png>', 'local raster file'],
    ['<a href="&#106;avascript:alert(1)">link</a>', 'page anchors'],
    ['<p onfocus=alert(1)>event</p>', 'unsupported attribute'],
    ['<img src="foreign.png">', 'escapes the body directory'],
    ['<meta http-equiv=refresh content="0;url=https://example.test">', 'unsupported element'],
  ].entries()) {
    const path = fixture('invalid-' + index + '.html', body(html))
    await expect(build(path, target)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining(error) })
  }
  const oversized = fixture('oversized.html', '')
  truncateSync(oversized, 16 * 1024 ** 2 + 1)
  await expect(build(oversized, target)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('exceeds') })
  expect(readFileSync(target, 'utf8')).toBe('unchanged')
}, 20_000)

test('legacy diagram mode renders offline font-subset SVG', async () => {
  const definition = fixture('sequence.json', JSON.stringify({
    actors: ['讀者', 'Server'], messages: [{ from: 0, to: 1, label: '讀取' }],
  }))
  const output = join(dir, 'sequence.svg')
  const { stdout } = await build('--diagram', definition, output)
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, kind: 'sequence' })
  const svg = readFileSync(output, 'utf8')
  expect(svg).toContain('讀取')
  const style = svg.match(/<style>([\s\S]*?)<\/style>/)?.[1]
  expect(style).toContain('.sq-svg .sq-ab{')
  expect(style).toContain('@font-face{font-family:"Report WenKai"')
})

const chrome = process.env.BOTLING_REPORT_CHROMIUM ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
test.skipIf(!existsSync(chrome))('Plotly builds an offline, theme-aware SVG through a clean Chromium context', async () => {
  fixture('figure.json', JSON.stringify({ data: [{ type: 'bar', x: ['A', 'B'], y: [1, 3] }], layout: {} }))
  const src = fixture('plot-body.html', body('<div class="fg" data-plotly="figure.json" aria-label="Plot"></div>'))
  const output = join(dir, 'plot.html')
  const { stdout } = await build(src, output)
  expect(JSON.parse(stdout)).toMatchObject({ ok: true, stats: { charts: 1 } })
  const html = readFileSync(output, 'utf8')
  expect(html).toContain('data-botling-chart="plotly"')
  expect(html).toContain('data-chart-kind="themed"')
}, 20_000)
