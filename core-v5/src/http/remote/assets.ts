import { readFileSync } from 'node:fs'
import type { Env, Hono } from 'hono'
import { icons } from './icons.ts'

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
  "manifest-src 'self'", "img-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
].join('; ')

export function mountRemote<E extends Env>(app: Hono<E>) {
  const assets = [
    ['/remote', 'remote.html', 'text/html'],
    ['/remote/app.js', 'app.js', 'text/javascript'],
    ['/remote/app.css', 'app.css', 'text/css'],
    ['/remote/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json'],
  ]
  const headers = { 'Content-Security-Policy': csp, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  for (const [path, file, type] of assets) {
    const content = readFileSync(new URL(file, import.meta.url), 'utf8')
    app.get(path, () => new Response(content, { headers: { ...headers, 'Content-Type': type + '; charset=utf-8' } }))
  }
  for (const [size, icon] of icons) {
    app.get('/remote/icon-' + size + '.png', () => new Response(icon, {
      headers: { ...headers, 'Content-Type': 'image/png' },
    }))
  }
}
