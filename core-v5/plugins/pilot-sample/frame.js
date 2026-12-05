const button = document.getElementById('inspect')
const record = document.getElementById('record')
const result = document.getElementById('result')

function connect(event) {
  const { data, ports } = event
  if (event.source !== window.parent || event.origin !== 'botling-pilot://desktop' ||
    data?.ccb !== 'pilot-connect' || typeof data.nonce !== 'string' || ports.length !== 1) return
  window.removeEventListener('message', connect)
  const [port] = ports
  let id = 0
  port.onmessage = ({ data }) => {
    if (data?.ccb === 'event' && data.name === 'ready') {
      record.textContent = typeof data.data?.text === 'string' ? data.data.text : ''
      button.disabled = false
    }
    if (data?.ccb === 'reply' && data.id === id) {
      result.textContent = data.ok ? JSON.stringify(data.value) : `HTTP ${data.value}`
      button.disabled = false
    }
  }
  port.postMessage(data.nonce)
  button.addEventListener('click', () => {
    button.disabled = true
    port.postMessage({ ccb: 'call', id: ++id, method: 'pilot-sample.inspect', params: null })
  })
}

window.addEventListener('message', connect)
