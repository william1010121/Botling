export function render(input: unknown) {
  if (typeof input !== 'object' || !input || !('title' in input) ||
    typeof input.title !== 'string' || !input.title.length || input.title.length > 120 ||
    Object.keys(input).length !== 1) throw new Error('A report title is required')
  return { card: 'report.preview', title: input.title, format: 'markdown', body: '# ' + input.title }
}
