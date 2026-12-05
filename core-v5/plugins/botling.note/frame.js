const input = document.getElementById('input')
const action = document.getElementById('action')
const result = document.getElementById('result')

function outline(items, target) {
  const list = document.createElement('ul')
  for (const item of items) {
    const row = document.createElement('li')
    if (item.type === 'fork') {
      row.textContent = item.name
      for (const route of item.routes) {
        const branch = document.createElement('details')
        const caption = document.createElement('summary')
        caption.textContent = route.name
        branch.append(caption)
        outline(route.items, branch)
        row.append(branch)
      }
    } else {
      const text = document.createElement('pre')
      text.textContent = item.text
      row.append(text)
    }
    list.append(row)
  }
  target.append(list)
}

connectFrame((_, call) => {
  action.disabled = false
  action.addEventListener('click', async () => {
    action.disabled = true
    try {
      const items = await call('note.outline', { markdown: input.value })
      result.replaceChildren()
      outline(items, result)
    } catch (error) {
      result.textContent = error.message
    } finally {
      action.disabled = false
    }
  })
})
