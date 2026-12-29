import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createApiHandler } from '../api.js'

function fakeEngine() {
  return {
    async status() {
      return { mode: 'idle', vpnState: 'Disconnected', policy: { needs: [] }, safety: { networkSettingsModified: false } }
    },
    plan(input) {
      return { route: input.need === 'github' ? 'vpn' : 'direct', needId: input.need ?? 'auto', needLabel: { en: 'x', zh: 'x' }, explanation: 'test' }
    },
    async fetch(input) {
      return {
        route: 'vpn',
        needId: input.need ?? 'auto',
        http: { status: 200, statusText: 'OK', contentType: 'application/json' },
        body: { text: 'FULL BODY MUST NOT REACH THE BROWSER', preview: '{"ok":true}', binary: false, bytesRead: 10, truncated: false },
        durationMs: 12,
        vpn: { leased: true, released: true, mode: 'leased', vpnIp: '10.88.0.2' },
      }
    },
  }
}

async function startServer(engine) {
  const server = createServer(createApiHandler(engine))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const stop = () => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  })
  return { server, stop, baseUrl: `http://127.0.0.1:${address.port}` }
}

test('API exposes status, plan and sanitized fetch results', async (t) => {
  const { baseUrl, stop } = await startServer(fakeEngine())
  t.after(stop)

  const statusResponse = await fetch(`${baseUrl}/api/smart-network/status`)
  assert.equal(statusResponse.status, 200)
  assert.equal(statusResponse.headers.get('cache-control'), 'no-store')
  assert.equal((await statusResponse.json()).status.mode, 'idle')

  const planResponse = await fetch(`${baseUrl}/api/smart-network/plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ need: 'github', target: 'https://api.github.com/zen' }),
  })
  assert.equal(planResponse.status, 200)
  assert.equal((await planResponse.json()).plan.route, 'vpn')

  const fetchResponse = await fetch(`${baseUrl}/api/smart-network/fetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ need: 'github', url: 'https://api.github.com/zen' }),
  })
  assert.equal(fetchResponse.status, 200)
  const payload = await fetchResponse.json()
  assert.equal(payload.result.body.preview, '{"ok":true}')
  assert.equal('text' in payload.result.body, false)
  assert.equal(payload.result.vpn.released, true)
})

test('API rejects cross-origin, malformed and oversized requests', async (t) => {
  const { baseUrl, stop } = await startServer(fakeEngine())
  t.after(stop)

  const crossOrigin = await fetch(`${baseUrl}/api/smart-network/fetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(crossOrigin.status, 403)

  const malformed = await fetch(`${baseUrl}/api/smart-network/plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: '{oops',
  })
  assert.equal(malformed.status, 400)

  const oversized = await fetch(`${baseUrl}/api/smart-network/plan`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ target: 'x'.repeat(40 * 1024) }),
  })
  assert.equal(oversized.status, 413)

  const wrongMethod = await fetch(`${baseUrl}/api/smart-network/status`, { method: 'POST', headers: { origin: baseUrl }, body: '{}' })
  assert.equal(wrongMethod.status, 405)
})
