import { LIGHTBOX_JS } from './lightbox.ts'
import { shell } from './shell.html.ts'

const slots = ['{{TITLE}}', '{{BODY}}', '/*KATEX_CSS*/', '<!--LIGHTBOX_SCRIPT-->']
// Evaluated while describing a candidate as well as while invoking it.
if (!/^<!doctype html>/i.test(shell) || slots.some((slot) => shell.split(slot).length !== 2)) {
  throw new Error('Report shell must contain one of each template slot')
}

const entities = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;']])
const escapeText = (value: string) => value.replace(/[&<>]/g, (character) => entities.get(character)!)
const urlAttributes = /[\s/](src|(?:xlink:)?href|poster|background|cite)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/gi
const embeddedImage = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=]+$/i

function build(input: unknown) {
  if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'title') || !Object.hasOwn(input, 'bodyHtml') ||
    !('title' in input) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 120 ||
    !('bodyHtml' in input) || typeof input.bodyHtml !== 'string' || !input.bodyHtml.trim() ||
    Object.keys(input).length !== 2) throw new Error('Expected a title and an HTML body fragment')
  const title = input.title.trim()
  const body = input.bodyHtml
  const errors: string[] = []
  const warnings: string[] = []
  if (/<\/?(?:html|head|body|script|style|base|link|meta|iframe|object|embed|form)\b|<!doctype/i.test(body) ||
    /[\s/](?:on[a-z]+|style|srcset|data-chart|data-plotly|data-diagram)\s*=/i.test(body)) {
    errors.push('Supply a body fragment with inline figures and no scripts, styles or build-time assets.')
  }
  for (const [, attribute, quoted, singleQuoted, unquoted] of body.matchAll(urlAttributes)) {
    const value = (quoted ?? singleQuoted ?? unquoted).trim()
    if (attribute.toLowerCase().endsWith('href') && value.startsWith('#')) continue
    if (attribute.toLowerCase() === 'src' && embeddedImage.test(value)) continue
    errors.push('Use page anchors and embedded raster images for an offline report.')
    break
  }
  if (!/<main\b/i.test(body)) warnings.push('Wrap the report in <main class="rp"> to use the shell layout.')
  if (!/<h1\b/i.test(body)) warnings.push('The body has no visible <h1> title.')
  if ((body.match(/<img\b[^>]*>/gi) ?? []).some((image) => !/\s+alt\s*=/i.test(image))) {
    warnings.push('An image has no alt text.')
  }
  if (errors.length) return { ok: false, title, errors, warnings }

  const lightbox = /\sdata-zoom(?:\s|=|>)/i.test(body) ? '<script>' + LIGHTBOX_JS + '</script>' : ''
  const replacements = new Map([
    ['{{TITLE}}', escapeText(title)], ['{{BODY}}', body],
    ['/*KATEX_CSS*/', ''], ['<!--LIGHTBOX_SCRIPT-->', lightbox],
  ])
  // Replace the shell's slots in one pass so body text containing a slot stays literal.
  const html = shell.replace(/\{\{(?:TITLE|BODY)\}\}|\/\*KATEX_CSS\*\/|<!--LIGHTBOX_SCRIPT-->/g,
    (slot) => replacements.get(slot)!)
  return { ok: true, title, html, warnings }
}

function preview(input: unknown, scope?: { data?: unknown }) {
  const data = scope?.data
  if (input !== null || !data || typeof data !== 'object' ||
      !Object.hasOwn(data, 'title') || !('title' in data) || typeof data.title !== 'string' ||
      !data.title.trim() || data.title.length > 120 ||
      !Object.hasOwn(data, 'summary') || !('summary' in data) || typeof data.summary !== 'string') {
    throw new Error('Expected a saved report summary')
  }
  return { title: data.title, summary: data.summary }
}

export const commands = { 'report.build': build, 'report.preview': preview }
export const tools = {
  'report.build': {
    description: 'Build a standalone Botling HTML report from a title and a trusted HTML fragment. ' +
      'Returns HTML for the caller to save and includes checks and editorial warnings.',
    roles: ['coordinator', 'worker'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'bodyHtml'],
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        bodyHtml: { type: 'string', minLength: 1 },
      },
    },
    invoke: build,
  },
}
