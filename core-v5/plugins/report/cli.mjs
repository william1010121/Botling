// Client-side file input. The daemon command owns assembly and returns the HTML.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const writeDiagnostic = (message) => process.stderr.write(String(message).replace(/[\p{Cc}\p{Cf}]+/gu, ' ') + '\n')

try {
  const [title, path] = process.argv.slice(2)
  if (!title || !path || process.argv.length !== 4) throw new Error('Usage: node cli.mjs <title> <body.html>')
  const daemon = fileURLToPath(new URL('../../src/daemon.ts', import.meta.url))
  const payload = JSON.stringify({ title, bodyHtml: readFileSync(path, 'utf8') })
  if (Buffer.byteLength(payload) > 64 * 1024) throw new Error('Report JSON exceeds the daemon\'s 64 KiB request limit')
  const result = await promisify(execFile)(process.execPath, [daemon, 'plugin', 'run', 'report', 'report.build', payload])
    .catch(() => { throw new Error('The daemon rejected the report command or could not be reached') })
  const { ok, html, warnings, errors } = JSON.parse(result.stdout)
  for (const warning of warnings) writeDiagnostic(warning)
  if (!ok) throw new Error(errors.join('\n'))
  process.stdout.write(html)
} catch (error) {
  writeDiagnostic(error.message)
  process.exitCode = 1
}
