const input = document.getElementById('input')
const action = document.getElementById('action')
const result = document.getElementById('result')
const labels = new Map([['active', '執行中'], ['paused', '已暫停'], ['cancelled', '已取消']])

connectFrame((_, call) => {
  action.disabled = false
  action.addEventListener('click', async () => {
    action.disabled = true
    try {
      const routines = await call('routines.list', JSON.parse(input.value))
      const list = document.createElement('ul')
      for (const routine of routines) {
        const row = document.createElement('li')
        row.textContent = routine.label + ' · ' + labels.get(routine.status)
        list.append(row)
      }
      result.replaceChildren(list)
    } catch {
      result.textContent = '無法讀取例行工作清單'
    } finally {
      action.disabled = false
    }
  })
})
