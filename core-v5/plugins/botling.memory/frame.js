const source = document.getElementById('source')
const load = document.getElementById('load')
const save = document.getElementById('save')
const markdown = document.getElementById('markdown')
const status = document.getElementById('status')

connectFrame((_, call) => {
  let token
  source.disabled = load.disabled = false

  function reset() {
    token = undefined
    markdown.value = status.textContent = ''
    markdown.disabled = save.disabled = true
  }

  async function run(operation) {
    source.disabled = load.disabled = markdown.disabled = save.disabled = true
    status.textContent = ''
    try {
      await operation()
    } catch (error) {
      status.textContent = error.message
    } finally {
      source.disabled = load.disabled = false
      markdown.disabled = save.disabled = token === undefined
    }
  }

  source.addEventListener('change', reset)
  load.addEventListener('click', () => run(async () => {
    const { effects: [memory] } = await call('memory_read', { target: source.value })
    if (source.value === 'workspace') {
      token = memory?.sha256 ?? null
      markdown.value = memory?.content ?? ''
    } else {
      token = memory?.version ?? 0
      markdown.value = memory?.removed ? '' : memory?.value ?? ''
    }
  }))
  save.addEventListener('click', () => run(async () => {
    const workspace = source.value === 'workspace'
    const { effects: [saved] } = await call('memory_write', {
      target: source.value, markdown: markdown.value,
      ...(workspace ? { expectedSha256: token } : { version: token }),
    })
    token = workspace ? saved.sha256 : saved.version
    status.textContent = '已儲存'
  }))
})
