const load = document.getElementById('load')
const older = document.getElementById('older')
const status = document.getElementById('status')
const rows = document.getElementById('rows')
const formatter = new Intl.NumberFormat('zh-TW')
const format = (value) => value === undefined ? '—' : formatter.format(value)

function accumulate(totals, key) {
  const [, engine, , ...readings] = key.split(':')
  if (!engine || readings.length !== 6) return
  const values = readings.map((value) => value ? Number.parseInt(value, 36) : undefined)
  const summary = totals.get(engine) ?? { tokens: [] }
  for (const [column, value] of values.slice(0, 4).entries()) {
    if (value !== undefined) summary.tokens[column] = (summary.tokens[column] ?? 0n) + BigInt(value)
  }
  const [, , , , used, limit] = values
  // Records arrive newest first. Keep context from one event rather than summing readings.
  if (!summary.context && (used !== undefined || limit !== undefined)) summary.context = { used, limit }
  totals.set(engine, summary)
}

function render(totals) {
  rows.replaceChildren()
  for (const [engine, { tokens, context }] of [...totals].sort(([a], [b]) => a.localeCompare(b))) {
    const row = rows.insertRow()
    const heading = document.createElement('th')
    heading.scope = 'row'
    const icon = document.getElementById('engine-' + engine)
    if (icon instanceof HTMLTemplateElement) {
      heading.title = icon.dataset.name
      heading.setAttribute('aria-label', icon.dataset.name)
      heading.append(icon.content.cloneNode(true))
    } else {
      heading.textContent = engine
    }
    row.append(heading)
    const { used, limit } = context ?? {}
    const contextLabel = limit === undefined ? format(used) : [format(used), format(limit)].join(' / ')
    for (const value of [format(tokens[0]), format(tokens[1]), format(tokens[2]), format(tokens[3]), contextLabel]) {
      row.insertCell().textContent = value
    }
  }
  document.querySelector('.breakdown').hidden = rows.rows.length === 0
}

connectFrame((_, call) => {
  const totals = new Map()
  let cursor = null
  let count = 0
  load.disabled = false

  async function read(before) {
    load.disabled = older.disabled = true
    try {
      const { effects: [page] } = await call('usage_list', before ? { before } : {})
      if (!before) {
        totals.clear()
        count = 0
      }
      for (const { key } of page.records) accumulate(totals, key)
      count += page.records.length
      cursor = page.nextBefore
      render(totals)
      const summary = count ? `已彙總 ${count} 筆用量事件` : '尚無用量紀錄'
      status.textContent = count >= 256 ? summary + '（已達上限，後續事件不列入統計）' : summary
    } catch (error) {
      status.textContent = error.message
    } finally {
      older.hidden = cursor === null
      load.disabled = older.disabled = false
    }
  }

  load.addEventListener('click', () => read(null))
  older.addEventListener('click', () => read(cursor))
})
