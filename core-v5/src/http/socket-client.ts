import { request } from 'node:http'

export function callSocket(socketPath: string, path: string, payload?: string,
  label = 'Socket request'): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: payload === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
    }, (response) => {
      response.setEncoding('utf8')
      let json = ''
      response.on('data', (data: string) => { json += data })
      response.on('error', reject)
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(label + ' failed (HTTP ' + response.statusCode + ')'))
          return
        }
        try {
          resolve(JSON.parse(json))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}
