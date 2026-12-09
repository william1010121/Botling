import { z } from 'zod'
import type { Database } from '../db/init.ts'
import { identifier } from '../http/input.ts'
import { defineTool, ToolImage, type Tool } from '../mcp/tools.ts'
import { htmlInput, renderDocument } from './document.ts'
import type { HtmlPreview } from './preview.ts'
import { saveHtml, type RenderScope } from './store.ts'

export function visualTools(db: Database, preview: HtmlPreview, changed: (projectId: string) => void,
  thread?: Extract<RenderScope, { kind: 'thread' }>) {
  const roles = thread ? ['worker'] as const : ['coordinator', 'worker'] as const
  return new Map<string, Tool>([
    ['html_preview', defineTool(
      'Preview self-contained HTML/SVG offline in sandboxed Chromium. Returns PNG, height and browser diagnostics. ' +
      'For charts, see the chart skill bundled with botling.cards.',
      roles, z.strictObject({ html: htmlInput, width: z.int().min(160).max(960).default(720),
        theme: z.enum(['light', 'dark']).default('light') }), async ({ html, ...options }, _, live) => {
        if (!live?.()) throw new Error('Preview scope unavailable')
        const result = await preview.preview(renderDocument(html), options, live)
        if (!('png' in result)) return result
        const { png, ...details } = result
        return new ToolImage(png, details)
      })],
    ['html_render', defineTool(
      'Attach offline HTML/SVG to the current Pilot Chat or Thread turn. ' +
      'Use the chart skill for charts and diagrams. Use built-in theme tokens (var(--c1) through var(--c8), var(--fg), ' +
      'var(--grid), etc.) unless the user requests colors. Keep html and body transparent, omit an outer card, and give ' +
      'charts a fixed pixel height and responsive width. Reuse requestId only to retry the same attachment.',
      thread ? ['worker'] : ['coordinator'],
      z.strictObject({ requestId: identifier, html: htmlInput, title: z.string().trim().min(1).max(120) }),
      ({ requestId, title, html }, context, live) => {
        if (!live?.() || (thread && context.workerId !== thread.workerId)) throw new Error('Visual scope unavailable')
        const scope = thread ?? (context.messageId && { kind: 'chat' as const, messageId: context.messageId })
        if (!scope) throw new Error('Visual scope unavailable')
        const ref = saveHtml(db, context.projectId, scope, requestId, title, renderDocument(html))
        changed(context.projectId)
        return ref
      })],
  ])
}
