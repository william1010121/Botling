// @ts-expect-error jsdom is intentionally untyped in core-v5.
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test.each([
  ['botling.board', { text: '<script>bad()</script>' }, '<script>bad()</script>'],
  ['botling.cards', { title: 'Page', text: 'Fallback',
    html: '<p onclick="bad()">Allowed</p><script>bad()</script><img src="//outside"><a href="//outside">Link</a>' },
  'Allowed'],
  ['botling.catchup', { bullets: ['Finished', '<img src="//outside">'] }, 'Finished<img src="//outside">'],
  ['report', { title: 'Report', summary: '<iframe>body</iframe>' }, '<iframe>body</iframe>'],
] as const)('%s renders saved frame data without active elements', async (plugin, record, expected) => {
  const root = new URL('../plugins/' + plugin + '/', import.meta.url)
  const file = (name: string) => readFileSync(new URL(name, root), 'utf8')
  const { window } = new JSDOM(file('frame.html'), { runScripts: 'outside-only' })
  try {
    window.eval(file('channel.js'))
    window.eval(file('frame.js'))
    const { port1, port2 } = new MessageChannel()
    try {
      const connect = (origin: string, source: unknown) => window.dispatchEvent(new window.MessageEvent('message', {
        origin, data: { ccb: 'pilot-connect', nonce: 'revision-token' }, source, ports: [port2],
      }))
      const ack = new Promise((resolve) => { port1.onmessage = ({ data }) => resolve(data) })
      connect('https://outside.test', window)
      connect('botling-pilot://desktop', null)
      expect(port2.onmessage).toBeNull()
      connect('botling-pilot://desktop', window)
      expect(port2.onmessage).not.toBeNull()
      port2.onmessage?.(new MessageEvent('message', { data: { ccb: 'event', name: 'ready', data: record } }))
      const content = window.document.getElementById('content')
      expect(content?.textContent).toBe(expected)
      expect(content?.querySelector('script, img, a, iframe, [onclick]')).toBeNull()
      await expect(ack).resolves.toBe('revision-token')
    } finally {
      port1.close()
      port2.close()
    }
  } finally {
    window.close()
  }
})
