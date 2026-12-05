// Each sandboxed revision ships the same small pilot MessageChannel client.
function connectFrame(onReady) {
  function connect(event) {
    const { data, ports } = event
    if (event.source !== parent || event.origin !== 'botling-pilot://desktop' ||
        data?.ccb !== 'pilot-connect' || typeof data.nonce !== 'string' || ports.length !== 1) return
    removeEventListener('message', connect)
    const [port] = ports
    let id = 0
    let pending
    port.onmessage = ({ data: reply }) => {
      if (reply?.ccb === 'event' && reply.name === 'ready') {
        onReady(reply.data, (method, params) => new Promise((resolve, reject) => {
          if (pending) return reject(new Error('已有請求等待回覆'))
          pending = { resolve, reject }
          port.postMessage({ ccb: 'call', id: ++id, method, params })
        }))
      }
      if (reply?.ccb === 'reply' && reply.id === id && pending) {
        const { resolve, reject } = pending
        pending = undefined
        if (reply.ok) resolve(reply.value)
        else reject(new Error(`HTTP ${reply.value}`))
      }
    }
    port.postMessage(data.nonce)
  }
  addEventListener('message', connect)
}
