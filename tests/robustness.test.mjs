import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { SmartNetworkEngine, SmartNetworkError, normalizeConfig } from '../engine.js'
import { loadPolicy } from '../policy.js'

const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]

class FakeVpn {
  constructor() {
    this.state = 'disconnected'
    this.connectCalls = 0
    this.disconnectCalls = 0
    this.connectAt = null
    this.connectedAt = null
  }
  async getState() {
    return this.state
  }
  async getIp() {
    return this.state === 'connected' ? '10.88.0.2' : null
  }
  async connect() {
    this.connectCalls += 1
    this.connectAt = Date.now()
    this.state = 'connected'
    this.connectedAt = Date.now()
  }
  async disconnect() {
    this.disconnectCalls += 1
    this.state = 'disconnected'
  }
}

function harness(overrides = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'sn-robust-'))
  const vpn = overrides.vpn ?? new FakeVpn()
  const config = normalizeConfig({
    stateDir,
    watchdog: false,
    pollMs: 50,
    heartbeatMs: 1000,
    connectTimeoutMs: 2000,
    disconnectTimeoutMs: 1000,
    fetchTimeoutMs: 3000,
    leaseMs: 5000,
    ...overrides.config,
  }, {})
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

test('default config uses the user state directory and honours env overrides with explicit config winning', () => {
  const defaults = normalizeConfig({}, {})
  assert.equal(defaults.stateDir, resolve(join(homedir(), '.smart-network', 'runtime')))
  assert.equal(defaults.provider, resolve(join(homedir(), '.smart-network', 'provider.json')))
  assert.equal(defaults.providerFromDefault, true)
  assert.equal(defaults.watchdog, true)
  assert.equal(defaults.postConnectSettleMs, 600)
  assert.equal(defaults.fetchRetries, 1)
  assert.equal(defaults.fetchRetryDelayMs, 800)

  const zeroed = normalizeConfig({ postConnectSettleMs: 0, fetchRetries: 0, fetchRetryDelayMs: 0 }, {})
  assert.equal(zeroed.postConnectSettleMs, 0)
  assert.equal(zeroed.fetchRetries, 0)
  assert.equal(zeroed.fetchRetryDelayMs, 0)

  const envDir = join(tmpdir(), 'sn-env-state')
  const fromEnv = normalizeConfig({}, {
    SMART_NETWORK_STATE_DIR: envDir,
    SMART_NETWORK_PROVIDER: 'env-provider.json',
    SMART_NETWORK_POST_CONNECT_SETTLE_MS: '250',
    SMART_NETWORK_FETCH_RETRIES: '2',
    SMART_NETWORK_FETCH_RETRY_DELAY_MS: '50',
  })
  assert.equal(fromEnv.stateDir, resolve(envDir))
  assert.equal(fromEnv.provider, resolve('env-provider.json'))
  assert.equal(fromEnv.providerSource, 'env')
  assert.equal(fromEnv.providerFromDefault, false)
  assert.equal(fromEnv.postConnectSettleMs, 250)
  assert.equal(fromEnv.fetchRetries, 2)
  assert.equal(fromEnv.fetchRetryDelayMs, 50)

  const explicit = normalizeConfig(
    { stateDir: 'explicit-state', provider: 'explicit-provider.json', postConnectSettleMs: 10, fetchRetries: 0, fetchRetryDelayMs: 20 },
    {
      SMART_NETWORK_STATE_DIR: envDir,
      SMART_NETWORK_PROVIDER: 'env-provider.json',
      SMART_NETWORK_POST_CONNECT_SETTLE_MS: '250',
      SMART_NETWORK_FETCH_RETRIES: '2',
      SMART_NETWORK_FETCH_RETRY_DELAY_MS: '50',
    },
  )
  assert.equal(explicit.stateDir, resolve('explicit-state'))
  assert.equal(explicit.provider, resolve('explicit-provider.json'))
  assert.equal(explicit.providerSource, 'config')
  assert.equal(explicit.providerFromDefault, false)
  assert.equal(explicit.postConnectSettleMs, 10)
  assert.equal(explicit.fetchRetries, 0)
  assert.equal(explicit.fetchRetryDelayMs, 20)

  const clamped = normalizeConfig({ postConnectSettleMs: 99999, fetchRetries: 99, fetchRetryDelayMs: -5 }, {})
  assert.equal(clamped.postConnectSettleMs, 5000)
  assert.equal(clamped.fetchRetries, 3)
  assert.equal(clamped.fetchRetryDelayMs, 0)

  const ignored = normalizeConfig({}, { SMART_NETWORK_STATE_DIR: '', SMART_NETWORK_PROVIDER: '' })
  assert.equal(ignored.stateDir, defaults.stateDir)
  assert.equal(ignored.provider, defaults.provider)
  assert.equal(ignored.providerFromDefault, true)
})

test('provider source precedence is explicit config > env > default home and empty env values are ignored', () => {
  const home = join(tmpdir(), 'sn-provider-home')
  const fromHome = normalizeConfig({}, { SMART_NETWORK_HOME: home })
  assert.equal(fromHome.provider, resolve(join(home, 'provider.json')))
  assert.equal(fromHome.providerFromDefault, true)
  assert.equal(fromHome.providerSource, 'default')
  assert.equal(fromHome.stateDir, resolve(join(home, 'runtime')))

  const fromEnv = normalizeConfig({}, { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: 'env-provider.json' })
  assert.equal(fromEnv.provider, resolve('env-provider.json'))
  assert.equal(fromEnv.providerFromDefault, false)
  assert.equal(fromEnv.providerSource, 'env')
  assert.equal(fromEnv.stateDir, resolve(join(home, 'runtime')))

  const inline = normalizeConfig({ provider: { schema: 'smart-network.provider/1', type: 'command' } }, { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: 'env-provider.json' })
  assert.equal(typeof inline.provider, 'object')
  assert.equal(inline.providerSource, 'inline')
  assert.equal(inline.providerFromDefault, false)

  const explicit = normalizeConfig({ provider: 'explicit-provider.json' }, { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: 'env-provider.json' })
  assert.equal(explicit.provider, resolve('explicit-provider.json'))
  assert.equal(explicit.providerSource, 'config')
  assert.equal(explicit.providerFromDefault, false)

  const ignored = normalizeConfig({}, { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: '   ' })
  assert.equal(ignored.provider, resolve(join(home, 'provider.json')))
  assert.equal(ignored.providerFromDefault, true)

  const explicitDir = normalizeConfig({ stateDir: 'state-x' }, { SMART_NETWORK_HOME: home })
  assert.equal(explicitDir.stateDir, resolve('state-x'))
})

test('post-connect settle waits before the first VPN fetch and then releases the lease', async (t) => {
  let fetchAt = null
  const h = harness({
    config: { postConnectSettleMs: 120, fetchRetries: 0 },
    fetchImpl: async () => {
      fetchAt = Date.now()
      return new Response('settled', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.notEqual(fetchAt, null)
  const gap = fetchAt - h.vpn.connectedAt
  assert.ok(gap >= 100, `expected the fetch to wait for the settle window; got ${gap} ms`)
  assert.equal(result.vpn.leased, true)
  assert.equal(result.vpn.released, true)
  assert.equal(result.vpn.stateAfter, 'disconnected')
  assert.equal(result.fetchAttempts, 1)
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})

test('settle rechecks the lease and releases without fetching if the tunnel drops', async (t) => {
  let fetched = false
  const vpn = new FakeVpn()
  const h = harness({
    vpn,
    config: { postConnectSettleMs: 150, fetchRetries: 0 },
    fetchImpl: async () => {
      fetched = true
      return new Response('should not be reached', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const drop = setTimeout(() => { vpn.state = 'disconnected' }, 40)
  t.after(() => clearTimeout(drop))
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_VPN_CONNECT_FAILED' && /稳定等待/.test(error.message),
  )
  assert.equal(fetched, false)
  assert.equal(vpn.disconnectCalls, 1)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
  assert.equal((await h.engine.status()).mode, 'idle')
})

test('a transient network failure is retried inside the same lease and then released', async (t) => {
  let calls = 0
  const h = harness({
    config: { postConnectSettleMs: 0, fetchRetries: 1, fetchRetryDelayMs: 10 },
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed')
      return new Response('recovered', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.equal(calls, 2)
  assert.equal(result.fetchAttempts, 2)
  assert.equal(result.body.text, 'recovered')
  assert.match(result.summary, /第 2 次尝试成功/)
  assert.equal(result.vpn.leased, true)
  assert.equal(result.vpn.released, true)
  assert.equal(result.vpn.stateAfter, 'disconnected')
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})

test('when retries are exhausted the failed fetch still releases the lease', async (t) => {
  let calls = 0
  const h = harness({
    config: { postConnectSettleMs: 0, fetchRetries: 1, fetchRetryDelayMs: 10 },
    fetchImpl: async () => {
      calls += 1
      throw new Error(`network down ${calls}`)
    },
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_FETCH_FAILED' && /已尝试 2 次/.test(error.message),
  )
  assert.equal(calls, 2)
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
  assert.equal((await h.engine.status()).mode, 'idle')
})

test('redirect-policy violations are not retried and still release the lease', async (t) => {
  let calls = 0
  const h = harness({
    config: { postConnectSettleMs: 0, fetchRetries: 2, fetchRetryDelayMs: 5 },
    fetchImpl: async () => {
      calls += 1
      return new Response('', { status: 302, headers: { location: 'https://www.baidu.com/' } })
    },
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_REDIRECT_BLOCKED',
  )
  assert.equal(calls, 1)
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})

test('HTTP error responses are returned once without a network-level retry', async (t) => {
  let calls = 0
  const h = harness({
    config: { postConnectSettleMs: 0, fetchRetries: 2, fetchRetryDelayMs: 5 },
    fetchImpl: async () => {
      calls += 1
      return new Response('upstream unavailable', { status: 503, headers: { 'content-type': 'text/plain' } })
    },
  })
  t.after(h.cleanup)
  const result = await h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.equal(calls, 1)
  assert.equal(result.http.status, 503)
  assert.equal(result.fetchAttempts, 1)
  assert.equal(result.body.text, 'upstream unavailable')
  assert.equal(result.vpn.released, true)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
})

test('direct-route failures are not retried (retry is scoped to the VPN route)', async (t) => {
  let calls = 0
  const h = harness({
    config: { fetchRetries: 2, fetchRetryDelayMs: 5 },
    fetchImpl: async () => {
      calls += 1
      throw new Error('direct network down')
    },
  })
  t.after(h.cleanup)
  await assert.rejects(
    h.engine.fetch({ need: 'domestic', url: 'https://www.baidu.com/' }),
    (error) => error instanceof SmartNetworkError && error.code === 'E_FETCH_FAILED',
  )
  assert.equal(calls, 1)
  assert.equal(h.vpn.connectCalls, 0)
  assert.equal(h.vpn.disconnectCalls, 0)
})

test('caller cancellation during the retry wait still releases the lease', async (t) => {
  const controller = new AbortController()
  let calls = 0
  const h = harness({
    config: { postConnectSettleMs: 0, fetchRetries: 1, fetchRetryDelayMs: 100 },
    fetchImpl: async () => {
      calls += 1
      throw new Error('first attempt fails')
    },
  })
  t.after(h.cleanup)
  const pending = h.engine.fetch({ need: 'github', url: 'https://api.github.com/zen' }, controller.signal)
  const cancel = setTimeout(() => controller.abort(new Error('caller cancelled during retry')), 30)
  t.after(() => clearTimeout(cancel))
  await assert.rejects(pending, /caller cancelled during retry/)
  assert.equal(calls, 1)
  assert.equal(h.vpn.connectCalls, 1)
  assert.equal(h.vpn.disconnectCalls, 1)
  assert.equal(h.vpn.state, 'disconnected')
  assert.equal(existsSync(h.leasePath), false)
})
