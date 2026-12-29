import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { SmartNetworkEngine, SmartNetworkError, normalizeConfig } from '../engine.js'
import { loadPolicy } from '../policy.js'

const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]

class FakeVpn {
  constructor() {
    this.state = 'disconnected'
    this.vpnIp = '10.88.0.2'
    this.connectCalls = 0
    this.disconnectCalls = 0
    this.failConnect = false
    this.failDisconnect = false
  }
  async getState() {
    return this.state
  }
  async getIp() {
    return this.state === 'connected' ? this.vpnIp : null
  }
  async connect() {
    this.connectCalls += 1
    if (this.failConnect) throw new Error('simulated connect failure')
    this.state = 'connected'
  }
  async disconnect() {
    this.disconnectCalls += 1
    if (this.failDisconnect) throw new Error('simulated disconnect failure')
    this.state = 'disconnected'
  }
}

function harness(overrides = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'sn-engine-test-'))
  const vpn = overrides.vpn ?? new FakeVpn()
  const config = normalizeConfig({
    stateDir,
    watchdog: false,
    pollMs: 100,
    heartbeatMs: 1000,
    connectTimeoutMs: 2000,
    disconnectTimeoutMs: 1000,
    fetchTimeoutMs: 3000,
    leaseMs: 5000,
    ...overrides.config,
  })
  const engine = new SmartNetworkEngine({
    config,
    policy,
    provider: vpn,
    fetchImpl: overrides.fetchImpl ?? (async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })),
    resolveHost: overrides.resolveHost ?? (async () => PUBLIC_IP),
    spawnWatchdog: () => {},
  })
  return {
    engine,
    vpn,
    stateDir,
    leasePath: join(stateDir, 'lease.json'),
    cleanup() {
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}

test('passive status never connects and reports idle', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const status = await h.engine.status()
  assert.equal(status.mode, 'idle')
  assert.equal(status.vpnState, 'disconnected')
  assert.equal(status.vpnOwnedByPlugin, false)
  assert.equal(status.provider.configured, true)
  assert.equal(status.safety.networkSettingsModified, false)
  assert.equal(status.safety.crashWatchdog, false)
  assert.equal(h.vpn.connectCalls, 0)
  assert.equal(h.vpn.disconnectCalls, 0)
  assert.equal(existsSync(h.leasePath), false)
})

test('direct fetch bypasses the VPN entirely', async (t) => {
  let seenUrl = ''
  const h = harness({
    fetchImpl: async (url) => {
      seenUrl = url
      return new Response('<html>local direct</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'domestic', url: 'https://www.baidu.com/' })
  assert.equal(seenUrl, 'https://www.baidu.com/')
  assert.equal(result.route, 'direct')
  assert.equal(result.vpn.leased, false)
  assert.equal(result.vpn.mode, 'none')
  assert.equal(result.body.text, '<html>local direct</html>')
  assert.equal(h.vpn.connectCalls, 0)
  assert.equal(h.vpn.disconnectCalls, 0)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})

test('international fetch leases one VPN connection, proves it was live, then releases it', async (t) => {
  let sawLeaseDuringFetch = false
  let connectedDuringFetch = false
  const h = harness({
    fetchImpl: async () => {
      connectedDuringFetch = h.vpn.state === 'connected'
      sawLeaseDuringFetch = existsSync(h.leasePath)
      return new Response('203.0.113.9\n', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'ip-check', url: 'https://checkip.amazonaws.com/' })
  assert.equal(connectedDuringFetch, true)
  assert.equal(sawLeaseDuringFetch, true)
  assert.equal(result.route, 'vpn')
  assert.equal(result.needId, 'ip-check')
  assert.equal(result.vpn.leased, true)
  assert.equal(result.vpn.released, true)
  assert.equal(result.vpn.stateBefore, 'disconnected')
  assert.equal(result.vpn.stateAfter, 'disconnected')
  assert.equal(result.vpn.vpnIp, '10.88.0.2')
  assert.equal(result.http.status, 200)
  assert.equal(result.body.text.trim(), '203.0.113.9')
  assert.match(result.summary, /自动断开/)
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
  assert.equal((await h.engine.status()).mode, 'idle')
})

test('an already connected external VPN is never disconnected or reconnected', async (t) => {
  const vpn = new FakeVpn()
  vpn.state = 'connected'
  const h = harness({ vpn })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'global-ai', url: 'https://openai.com/' })
  assert.equal(result.vpn.mode, 'external')
  assert.equal(result.vpn.leased, false)
  assert.equal(result.vpn.released, false)
  assert.match(result.warning, /未连接也未断开/)
  assert.equal(vpn.connectCalls, 0)
  assert.equal(vpn.disconnectCalls, 0)
  assert.equal(vpn.state, 'connected')
  assert.equal((await h.engine.status()).mode, 'external')
})

test('a failed fetch still releases the lease and removes it', async (t) => {
  const h = harness({
    fetchImpl: async () => {
      throw new Error('simulated network failure')
    },
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_FETCH_FAILED',
  )
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(existsSync(h.leasePath), false)
})

test('a failed connect attempts cleanup and does not leave a tunnel behind', async (t) => {
  const vpn = new FakeVpn()
  vpn.failConnect = true
  const h = harness({ vpn })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_VPN_CONNECT_FAILED' && /已确保 VPN 断开/.test(error.message),
  )
  assert.equal(vpn.state, 'disconnected')
  assert.equal(vpn.disconnectCalls, 1)
  assert.equal(existsSync(h.leasePath), false)
  assert.equal((await h.engine.status()).mode, 'idle')
})

test('target mismatch fails closed to direct even when an international need was chosen', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'github', url: 'https://example.org/' })
  assert.equal(result.route, 'direct')
  assert.equal(result.reason, 'target-outside-selected-need')
  assert.equal(result.vpn.leased, false)
  assert.equal(h.vpn.connectCalls, 0)
  assert.equal(h.vpn.disconnectCalls, 0)
})

test('cross-route redirects are blocked and the VPN is released', async (t) => {
  const h = harness({
    fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://www.baidu.com/' } }),
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_REDIRECT_BLOCKED',
  )
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(existsSync(h.leasePath), false)
})

test('same-route redirects are followed within the selected need', async (t) => {
  const urls = []
  const h = harness({
    fetchImpl: async (url) => {
      urls.push(url)
      if (urls.length === 1) {
        return new Response('', { status: 302, headers: { location: 'https://raw.githubusercontent.com/a/b/main/c' } })
      }
      return new Response('file body', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.deepEqual(urls, [
    'https://api.github.com/zen',
    'https://raw.githubusercontent.com/a/b/main/c',
  ])
  assert.equal(result.finalHost, 'raw.githubusercontent.com')
  assert.equal(result.redirects.length, 1)
  assert.equal(result.vpn.released, true)
})

test('concurrent international fetches serialize and always disconnect at the end', async (t) => {
  let activeFetches = 0
  let maxActiveFetches = 0
  const h = harness({
    fetchImpl: async (url) => {
      activeFetches += 1
      maxActiveFetches = Math.max(maxActiveFetches, activeFetches)
      await new Promise((resolve) => setTimeout(resolve, 40))
      activeFetches -= 1
      return new Response(`ok ${new URL(url).host}`, { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const [first, second] = await Promise.all([
    h.engine.fetch({ need: 'ip-check', url: 'https://checkip.amazonaws.com/' }),
    h.engine.fetch({ need: 'ip-check', url: 'https://icanhazip.com/' }),
  ])
  assert.equal(maxActiveFetches, 1)
  assert.equal(first.vpn.released, true)
  assert.equal(second.vpn.released, true)
  assert.equal(h.vpn.connectCalls, 2)
  assert.equal(h.vpn.disconnectCalls, 2)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})

test('local and private fetch targets are rejected without touching the VPN', async (t) => {
  const h = harness()
  t.after(h.cleanup)
  for (const url of ['http://127.0.0.1/', 'http://192.168.1.1/', 'http://localhost:3000/']) {
    await assert.rejects(
      h.engine.fetch({ need: 'github', url }),
      (error) => error instanceof SmartNetworkError && error.code === 'E_LOCAL_FETCH_BLOCKED',
    )
  }
  assert.equal(h.vpn.connectCalls, 0)
  assert.equal(h.vpn.disconnectCalls, 0)
})

test('a DNS answer pointing at a private address is rejected without touching the VPN', async (t) => {
  const h = harness({ resolveHost: async () => [{ address: '10.0.0.8', family: 4 }] })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_PRIVATE_ADDRESS',
  )
  assert.equal(h.vpn.connectCalls, 0)
})

test('caller cancellation during a request still releases the lease', async (t) => {
  const controller = new AbortController()
  const h = harness({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('Aborted')), { once: true })
      setTimeout(() => controller.abort(new Error('caller cancelled')), 20)
    }),
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }, controller.signal),
    /caller cancelled/,
  )
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(existsSync(h.leasePath), false)
})

test('a failed automatic disconnect reports a warning, keeps the lease and recovers via watchdog path', async (t) => {
  const vpn = new FakeVpn()
  const h = harness({ vpn })
  t.after(h.cleanup)
  vpn.failDisconnect = true
  const result = await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.equal(result.vpn.leased, true)
  assert.equal(result.vpn.released, false)
  assert.match(result.warning, /看门狗/)
  assert.equal(vpn.state, 'connected')
  assert.equal(existsSync(h.leasePath), true)
  assert.equal((await h.engine.status()).mode, 'release_pending')

  vpn.failDisconnect = false
  const recovered = await h.engine.recoverStaleLease()
  assert.equal(recovered.recovered, true)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
  assert.equal((await h.engine.status()).mode, 'idle')
})

test('startup recovery disconnects only a valid plugin lease and removes stale files', async (t) => {
  const vpn = new FakeVpn()
  vpn.state = 'connected'
  const h = harness({ vpn })
  t.after(h.cleanup)
  writeFileSync(h.leasePath, JSON.stringify({ id: 'stale-token', owner: 'smart-network', owned: true, expiresAt: Date.now() - 1 }))
  const recovered = await h.engine.recoverStaleLease()
  assert.equal(recovered.recovered, true)
  assert.equal(vpn.disconnectCalls, 1)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)

  const other = harness({ vpn })
  t.after(other.cleanup)
  writeFileSync(other.leasePath, JSON.stringify({ id: 'foreign', owner: 'another-program', owned: false }))
  const ignored = await other.engine.recoverStaleLease()
  assert.equal(ignored.recovered, false)
  assert.equal(existsSync(other.leasePath), true)
})

test('the lease file records ownership and is renewed while held', async (t) => {
  let leaseId = null
  let initialExpiry = null
  const h = harness({
    fetchImpl: async () => {
      const lease = JSON.parse(readFileSync(h.leasePath, 'utf8'))
      leaseId = lease.id
      initialExpiry = lease.expiresAt
      await new Promise((resolve) => setTimeout(resolve, 60))
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.equal(typeof leaseId, 'string')
  assert.ok(leaseId.length > 10)
  assert.equal(typeof initialExpiry, 'number')
  assert.equal(existsSync(h.leasePath), false)
})

test('without a configured provider, plan and direct fetch still work while VPN fetch fails clearly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sn-engine-nohome-'))
  const env = { SMART_NETWORK_HOME: home }
  const config = normalizeConfig({ stateDir: join(home, 'runtime'), watchdog: false }, env)
  let directCalls = 0
  const engine = new SmartNetworkEngine({
    config,
    env,
    policy,
    fetchImpl: async () => {
      directCalls += 1
      return new Response('direct still works', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const status = await engine.status()
  assert.equal(status.mode, 'unconfigured')
  assert.equal(status.vpnState, null)
  assert.equal(status.vpnError, null)
  assert.equal(status.provider.configured, false)
  assert.match(status.provider.hint, /provider set --file/)
  assert.equal(status.vpnOwnedByPlugin, false)

  const plan = engine.plan({ target: 'https://api.github.com/zen' })
  assert.equal(plan.route, 'vpn')

  const direct = await engine.fetch({ need: 'domestic', url: 'https://www.baidu.com/' })
  assert.equal(direct.route, 'direct')
  assert.equal(direct.vpn.leased, false)
  assert.equal(directCalls, 1)
  assert.equal(direct.warning, undefined)

  await assert.rejects(
    engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_PROVIDER_UNCONFIGURED' && /尚未配置 VPN provider/.test(error.message),
  )
  assert.equal(directCalls, 1)
  await engine.dispose()
})

test('an invalid provider config reports degraded status with a clear error and direct access still works', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'sn-engine-badprov-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const badPath = join(home, 'provider.json')
  writeFileSync(badPath, JSON.stringify({ schema: 'smart-network.provider/1', type: 'command', command: 'myvpnctl', commands: {}, states: {} }))
  const env = { SMART_NETWORK_HOME: home }
  const config = normalizeConfig({ stateDir: join(home, 'runtime'), watchdog: false }, env)
  const engine = new SmartNetworkEngine({
    config,
    env,
    policy,
    fetchImpl: async () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })
  const status = await engine.status()
  assert.equal(status.mode, 'degraded')
  assert.equal(status.provider.configured, false)
  assert.match(status.vpnError, /provider\.commands/)
  const direct = await engine.fetch({ need: 'domestic', url: 'https://www.baidu.com/' })
  assert.equal(direct.route, 'direct')
  assert.match(direct.warning, /无法读取当前 VPN 状态/)
  await engine.dispose()
})
