const $ = (id) => document.getElementById(id)
const bots = $('bots'), draft = $('draft'), composer = $('composer')
const drafts = new Map(), sends = new Map(), cards = new Map()
let id, before, nextBefore, source, refreshing, dirty, expired

function node(tag, text, className) {
  const element = document.createElement(tag)
  element.textContent = text
  if (className) element.className = className
  return element
}

function expire() {
  expired = true
  source?.close()
  bots.replaceChildren()
  bots.disabled = true
  drafts.clear()
  sends.clear()
  id = undefined
  switchBot(undefined)
  $('connection').textContent = '登入已失效，請重新登入。'
  $('login').hidden = false
}

async function api(path, data) {
  const response = await fetch(path, {
    redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    ...data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) },
  })
  const json = response.headers.get('content-type')?.includes('application/json')
  if (response.status === 401 || response.type === 'opaqueredirect' ||
      (!json && (response.ok || response.status === 403))) expire()
  if (!response.ok || !json || expired) throw Object.assign(new Error(), { status: response.status })
  return response.json()
}

const botPath = (key) => '/api/bots/' + encodeURIComponent(key)

function switchBot(key) {
  if (id) drafts.set(id, draft.value)
  id = key
  before = undefined
  cards.clear()
  $('work').replaceChildren()
  $('messages').replaceChildren()
  draft.value = drafts.get(id) ?? ''
  draft.readOnly = sends.has(id)
  $('send').disabled = !!sends.get(id)?.busy
  $('project').hidden = composer.hidden = true
  $('notice').textContent = ''
}

function writeFailure(error) {
  if (!expired) $('notice').textContent = error.status === 403 ? '此帳號沒有操作權限。'
    : error.status === 409 ? '狀態已更新，請重新確認後再試。' : '送出失敗，請重試。'
}

composer.onsubmit = async (event) => {
  event.preventDefault()
  const key = id
  if (expired || composer.hidden || !key || !draft.value.trim() || sends.get(key)?.busy) return
  const payload = sends.get(key)?.payload ?? { requestId: crypto.randomUUID(), text: draft.value }
  sends.set(key, { payload, busy: true })
  $('send').disabled = draft.readOnly = true
  $('notice').textContent = ''
  try {
    await api(botPath(key) + '/messages', payload)
    if (expired) return
    sends.delete(key)
    drafts.delete(key)
    if (id === key) draft.value = ''
    refresh()
  } catch (error) {
    if (expired) return
    if (error.status >= 400 && error.status < 500) sends.delete(key)
    else sends.set(key, { payload, busy: false })
    if (id === key) writeFailure(error)
  } finally {
    if (!expired && id === key) {
      $('send').disabled = false
      draft.readOnly = sends.has(key)
    }
  }
}

function approvalCard(card, enabled) {
  const panel = node('article', '', 'card')
  panel.append(node('small', card.kind === 'reply' ? '待回覆' : '待確認'), node('div', card.prompt))
  if (!enabled) return panel
  const form = document.createElement('form')
  const reply = document.createElement('textarea')
  reply.required = true
  reply.maxLength = 8192
  reply.rows = 2
  reply.setAttribute('aria-label', '確認卡回覆')
  const options = card.kind === 'reply' ? [['reply', '回覆']] : [['allow', '允許'], ['deny', '拒絕']]
  const buttons = options.map(([value, label]) => Object.assign(node('button', label), { value }))
  if (card.kind === 'reply') form.append(reply)
  form.append(...buttons)
  panel.append(form)
  let busy, payload
  form.onsubmit = async (event) => {
    event.preventDefault()
    if (busy || expired || !panel.isConnected || !event.submitter) return
    payload ??= { kind: card.kind, version: card.version, ...card.kind === 'reply'
      ? { text: reply.value } : { decision: event.submitter.value } }
    busy = reply.readOnly = true
    for (const button of buttons) button.disabled = true
    $('notice').textContent = ''
    try {
      await api('/api/approvals/' + encodeURIComponent(card.id), payload)
      panel.remove()
      refresh()
    } catch (error) {
      if (expired) return
      if (error.status >= 400 && error.status < 500) {
        payload = undefined
        if (error.status === 409) refresh()
      }
      if (panel.isConnected) writeFailure(error)
      busy = false
      reply.readOnly = !!payload
      for (const button of buttons) {
        button.disabled = !!payload?.decision && button.value !== payload.decision
      }
    }
  }
  return panel
}

function show(snapshot) {
  const { workers, approvals, messages, permissions, halted } = snapshot
  nextBefore = snapshot.nextBefore
  $('older').hidden = nextBefore === null
  $('latest').hidden = before === undefined
  $('messages').replaceChildren(...messages.map(({ role, text }) => {
    const item = node('article', '', role === 'user' ? 'user' : '')
    item.append(node('small', role === 'user' ? '使用者' : 'Worker'), node('div', text))
    return item
  }))
  const work = $('work')
  const active = workers.map(({ status, task }) =>
    node('article', (status === 'queued' ? '等待中 · ' : '執行中 · ') + task))
  if (halted) active.unshift(node('article', '工作佇列已暫停。'))
  work.querySelectorAll('article:not(.card)').forEach((item) => item.remove())
  work.prepend(...active)
  const pending = new Set()
  for (const card of approvals) {
    const enabled = card.kind === 'reply' ? permissions.reply : permissions.approve
    const key = card.id + ':' + card.version + ':' + enabled
    pending.add(key)
    if (!cards.has(key)) {
      const panel = approvalCard(card, enabled)
      cards.set(key, panel)
      work.append(panel)
    }
  }
  for (const [key, panel] of cards) if (!pending.has(key)) {
    panel.remove()
    cards.delete(key)
  }
  work.hidden = !work.childElementCount
  $('project').hidden = false
  composer.hidden = !permissions.reply
}

async function refresh() {
  dirty = true
  if (refreshing || expired) return
  refreshing = true
  while (dirty && !expired) {
    dirty = false
    try {
      const choices = await api('/api/bots')
      if (expired) break
      if (!choices.some((bot) => bot.id === id)) switchBot(choices[0]?.id)
      bots.replaceChildren(...choices.map((bot) => Object.assign(node('option',
        bot.name + (bot.pendingApprovals ? ' (' + bot.pendingApprovals + ')' : '')), { value: bot.id })))
      bots.value = id ?? ''
      bots.disabled = choices.length < 2
      if (!id) {
        $('connection').textContent = '目前沒有可讀取的專案。'
        continue
      }
      const key = id, cursor = before
      const snapshot = await api(botPath(key) + '/snapshot' + (cursor ? '?before=' + cursor : ''))
      if (!expired && id === key && cursor === before) {
        show(snapshot)
        $('connection').textContent = source?.readyState === EventSource.OPEN ? '' : '即時連線重連中…'
      }
    } catch (error) {
      if (!expired) $('connection').textContent = '暫時無法更新。'
      if (error.status === 404) $('project').hidden = composer.hidden = true
    }
  }
  refreshing = false
}

function connect() {
  if (expired || (source && source.readyState !== EventSource.CLOSED)) return
  source = new EventSource('/api/events')
  for (const event of ['ready', 'changed', 'refresh']) source.addEventListener(event, refresh)
  source.addEventListener('error', async () => {
    await refresh()
    if (!expired && source.readyState === EventSource.CLOSED) setTimeout(connect, 3_000)
  })
}
bots.onchange = () => { switchBot(bots.value); refresh() }
$('older').onclick = () => { before = nextBefore; $('older').hidden = true; refresh() }
$('latest').onclick = () => { before = undefined; $('latest').hidden = true; refresh() }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { connect(); refresh() }
})
connect()
refresh()
