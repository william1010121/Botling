import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { offlinePlotly } from './plotly.mjs'

const dir = fileURLToPath(new URL('../', import.meta.url))

export async function buildFile(args) {
  const temp = mkdtempSync(join(tmpdir(), 'botling-report-'))
  const filename = join(temp, 'build-report.cjs')
  const plotly = offlinePlotly()
  try {
    await build({
      entryPoints: [join(dir, 'cli/build-cli.ts')], outfile: filename, bundle: true, platform: 'node',
      format: 'cjs', loader: { '.css': 'text', '.woff2': 'dataurl' }, logLevel: 'silent',
      define: { __dirname: JSON.stringify(dir) },
    })
    const { default: { runCli } } = await import(pathToFileURL(filename).href)
    return await runCli(args, undefined, plotly.render)
  } finally {
    try {
      await plotly.close()
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}
