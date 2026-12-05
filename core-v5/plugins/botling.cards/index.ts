function preview(input: unknown, scope?: { data?: unknown }) {
  const data = scope?.data
  if (input !== null || !data || typeof data !== 'object' ||
      !Object.hasOwn(data, 'title') || !('title' in data) || typeof data.title !== 'string' ||
      data.title.length > 128 || !data.title.trim() ||
      !Object.hasOwn(data, 'text') || !('text' in data) || typeof data.text !== 'string') {
    throw new Error('Expected a saved web preview')
  }
  const html = Object.hasOwn(data, 'html') && 'html' in data ? data.html : undefined
  if (html !== undefined && typeof html !== 'string') throw new Error('Invalid saved HTML preview')
  return { title: data.title, text: data.text, html }
}

export const commands = { 'cards.preview': preview }
