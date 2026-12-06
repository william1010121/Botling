const source = document.getElementById('source')
const load = document.getElementById('load')
const save = document.getElementById('save')
const markdown = document.getElementById('markdown')
const status = document.getElementById('status')
const workspaceHelp = document.getElementById('workspace-help')

connectFrame((_, call) => {
  let token
  let needsReload = false
  source.disabled = load.disabled = false

  function reset() {
    token = undefined
    needsReload = false
    workspaceHelp.hidden = source.value !== 'workspace'
    markdown.value = status.textContent = ''
    markdown.disabled = save.disabled = true
  }

  async function run(operation) {
    source.disabled = load.disabled = markdown.disabled = save.disabled = true
    status.textContent = ''
    try {
      await operation()
    } catch (error) {
      if (error.message === 'HTTP 403') {
        status.textContent = source.value === 'workspace'
          ? '無法存取工作區記憶。請確認專案已授權工作區存取，並在專案內建立 .bot/plugins/botling.memory/ 後重試。'
          : '無法存取專案記憶。請確認已允許此操作，且外掛具備專案紀錄權限。'
      } else if (error.message === 'HTTP 409') {
        needsReload = true
        status.textContent = '記憶或外掛版本已更新。請先複製未儲存的內容，再重新讀取記憶或重新開啟分頁。'
      } else {
        status.textContent = error.message
      }
    } finally {
      source.disabled = load.disabled = false
      markdown.disabled = token === undefined
      save.disabled = token === undefined || needsReload
    }
  }

  source.addEventListener('change', reset)
  load.addEventListener('click', () => run(async () => {
    const { effects: [memory] } = await call('memory_read', { target: source.value })
    needsReload = false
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
