import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createTcpServer } from 'node:net'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { SmartNetworkEngine, normalizeConfig } from '../engine.js'
import { loadPolicy } from '../policy.js'
import {
  SmartNetworkProxy,
  isLoopbackAddress,
  isLoopbackHost,
} from '../proxy.js'
import { runCli } from '../cli.js'

const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, { timeout = 4000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(interval)
  }
}

class FakeVpn {
  constructor() {
    this.state = 'disconnected'
    this.vpnIp = '198.51.100.10'
    this.connectCalls = 0
    this.disconnectCalls = 0
    this.failConnect = false
    this.failDisconnect = false
    this.connectDelayMs = 0
    this.log = []
  }
  async getState() {
    return this.state
  }
  async getIp() {
    return this.state === 'connected' ? this.vpnIp : null
  }
  async connect() {
    this.connectCalls += 1
    this.log.push('connect')
    if (this.connectDelayMs > 0) await sleep(this.connectDelayMs)
    if (this.failConnect) throw new Error('simulated connect failure')
    this.state = 'connected'
  }
  async disconnect() {
    this.disconnectCalls += 1
    this.log.push('disconnect')
    if (this.failDisconnect) throw new Error('simulated disconnect failure')
    this.state = 'disconnected'
  }
}

function createEngine(t, { vpn = new FakeVpn(), env, provider, fetchImpl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sn-proxy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resolvedEnv = env ?? {}
  const config = normalizeConfig({
    stateDir: join(dir, 'runtime'),
    watchdog: false,
    pollMs: 20,
    heartbeatMs: 1000,
    connectTimeoutMs: 2000,
    disconnectTimeoutMs: 1000,
    postConnectSettleMs: 0,
    fetchTimeoutMs: 2000,
    leaseMs: 5000,
  }, resolvedEnv)
  const engine = new SmartNetworkEngine({
    config,
    env: resolvedEnv,
    policy,
    ...(provider !== undefined ? { provider } : { provider: vpn }),
    fetchImpl: fetchImpl ?? (async () => {
      throw new Error('proxy tests do not call engine.fetch for target traffic')
    }),
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })
  return {
    engine,
    vpn,
    dir,
    leasePath: join(dir, 'runtime', 'lease.json'),
  }
}

async function startProxy(t, engine, options = {}) {
  const proxy = new SmartNetworkProxy(engine, { host: '127.0.0.1', port: 0, ...options })
  const address = await proxy.listen()
  t.after(() => proxy.close())
  return { proxy, port: address.port, address }
}

async function startEchoHttp(t) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    res.writeHead(200, { 'content-type': 'application/json', 'x-echo': 'yes' })
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections?.()
  }))
  return { port: server.address().port }
}

async function startEchoTcp(t) {
  const sockets = new Set()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (chunk) => socket.write(chunk))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(resolve)
  }))
  return { port: server.address().port }
}

async function freeClosedPort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

function proxyHttpRequest({ port, method = 'GET', targetUrl, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    // Node's http client does not add Transfer-Encoding automatically for some
    // methods (e.g. DELETE) when a body is written; real clients frame their
    // body explicitly, so do the same here.
    const framed = body === undefined
      ? { host: target.host, ...headers }
      : { host: target.host, 'content-length': String(Buffer.byteLength(body)), ...headers }
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path: targetUrl,
      headers: framed,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

class SocketReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.ended = false
    this.error = null
    this.waiters = []
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this._wake()
    })
    socket.on('close', () => {
      this.ended = true
      this._wake()
    })
    socket.on('error', (error) => {
      this.error = error
      this.ended = true
      this._wake()
    })
  }
  _wake() {
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake()
  }
  async _wait(timeoutMs = 5000) {
    if (this.ended) return
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      this.waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  async _waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (!predicate(this.buffer)) {
      if (this.ended) throw new Error(`socket ended while waiting; buffer=${this.buffer.toString('utf8')}`)
      if (Date.now() > deadline) throw new Error(`timed out waiting for socket data; buffer=${this.buffer.toString('utf8')}`)
      await this._wait(Math.max(10, deadline - Date.now()))
    }
  }
  async readUntil(marker) {
    await this._waitFor((buffer) => buffer.includes(marker))
    const index = this.buffer.indexOf(marker)
    const before = this.buffer.subarray(0, index).toString('utf8')
    this.buffer = this.buffer.subarray(index + marker.length)
    return before
  }
  async readExactly(length) {
    await this._waitFor((buffer) => buffer.length >= length)
    const out = Buffer.from(this.buffer.subarray(0, length))
    this.buffer = this.buffer.subarray(length)
    return out
  }
  async readUntilEnd() {
    while (!this.ended) await this._wait()
    const out = this.buffer.toString('utf8')
    this.buffer = Buffer.alloc(0)
    return out
  }
  destroy() {
    try {
      this.socket.destroy()
    } catch {
      // Already closed.
    }
  }
}

async function openTunnel(proxyPort, authority) {
  const socket = netConnect({ host: '127.0.0.1', port: proxyPort })
  socket.on('error', () => {})
  await once(socket, 'connect')
  const reader = new SocketReader(socket)
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
  const headerText = await reader.readUntil('\r\n\r\n')
  return { socket, reader, headerText, firstLine: headerText.split('\r\n')[0] }
}

test('HTTP proxy forwards arbitrary method, body and headers directly without a lease', async (t) => {
  const echo = await startEchoHttp(t)
  const { engine, vpn, leasePath } = createEngine(t)
  const { port } = await startProxy(t, engine)

  for (const method of ['POST', 'PATCH', 'DELETE']) {
    const response = await proxyHttpRequest({
      port,
      method,
      targetUrl: `http://127.0.0.1:${echo.port}/submit?x=1`,
      headers: {
        'x-custom': 'abc',
        'content-type': 'text/plain',
        'proxy-connection': 'keep-alive',
        'proxy-authorization': 'Basic should-not-be-forwarded',
      },
      body: `hello-${method}`,
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers['x-echo'], 'yes')
    const echoed = JSON.parse(response.body)
    assert.equal(echoed.method, method)
    assert.equal(echoed.url, '/submit?x=1')
    assert.equal(echoed.body, `hello-${method}`)
    assert.equal(echoed.headers['x-custom'], 'abc')
    assert.equal(echoed.headers.host, `127.0.0.1:${echo.port}`)
    assert.equal(echoed.headers['proxy-connection'], undefined)
    assert.equal(echoed.headers['proxy-authorization'], undefined)
  }

  assert.equal(vpn.connectCalls, 0)
  assert.equal(vpn.disconnectCalls, 0)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)
})

test('CONNECT tunnels direct TCP traffic without a lease', async (t) => {
  const echo = await startEchoTcp(t)
  const { engine, vpn, leasePath } = createEngine(t)
  const { port } = await startProxy(t, engine)

  const tunnel = await openTunnel(port, `127.0.0.1:${echo.port}`)
  assert.equal(tunnel.firstLine, 'HTTP/1.1 200 Connection Established')
  tunnel.socket.write('ping-direct')
  const echoed = await tunnel.reader.readExactly('ping-direct'.length)
  assert.equal(echoed.toString('utf8'), 'ping-direct')
  tunnel.socket.write('second-frame')
  const echoedAgain = await tunnel.reader.readExactly('second-frame'.length)
  assert.equal(echoedAgain.toString('utf8'), 'second-frame')

  assert.equal(vpn.connectCalls, 0)
  assert.equal(vpn.disconnectCalls, 0)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)
  tunnel.socket.destroy()
})

test('HTTP requests to a VPN-matched host acquire a lease, forward upstream, and release afterwards', async (t) => {
  const echo = await startEchoHttp(t)
  const { engine, vpn, leasePath } = createEngine(t)
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (host === 'github.com' ? { host: '127.0.0.1', port: echo.port } : { host, port: targetPort }),
  })

  const response = await proxyHttpRequest({ port, targetUrl: 'http://github.com/zen', headers: { 'x-test': '1' } })
  assert.equal(response.status, 200)
  const echoed = JSON.parse(response.body)
  assert.equal(echoed.method, 'GET')
  assert.equal(echoed.url, '/zen')
  assert.equal(echoed.headers.host, 'github.com')
  assert.equal(echoed.headers['x-test'], '1')

  await waitFor(() => vpn.disconnectCalls === 1, { label: 'lease release after HTTP response' })
  assert.equal(vpn.connectCalls, 1)
  assert.deepEqual(vpn.log, ['connect', 'disconnect'])
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)
})

test('CONNECT to VPN-matched hosts shares one lease across concurrent tunnels and releases only after the last closes', async (t) => {
  const echo = await startEchoTcp(t)
  const { engine, vpn, leasePath } = createEngine(t)
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (
      host === 'api.github.com' || host === 'raw.githubusercontent.com'
        ? { host: '127.0.0.1', port: echo.port }
        : { host, port: targetPort }
    ),
  })

  const first = await openTunnel(port, 'api.github.com:443')
  assert.equal(first.firstLine, 'HTTP/1.1 200 Connection Established')
  const second = await openTunnel(port, 'raw.githubusercontent.com:443')
  assert.equal(second.firstLine, 'HTTP/1.1 200 Connection Established')

  first.socket.write('first-a')
  assert.equal((await first.reader.readExactly('first-a'.length)).toString('utf8'), 'first-a')
  second.socket.write('second-a')
  assert.equal((await second.reader.readExactly('second-a'.length)).toString('utf8'), 'second-a')

  assert.equal(vpn.connectCalls, 1, 'two concurrent tunnels must share one connect')
  assert.equal(vpn.state, 'connected')
  assert.equal(engine.leases.activeLease.refCount, 2)
  assert.equal(existsSync(leasePath), true)
  const lease = JSON.parse(readFileSync(leasePath, 'utf8'))
  assert.equal(lease.owner, 'smart-network')
  assert.equal(lease.owned, true)
  assert.equal(lease.refCount, 2)

  // Closing one tunnel must not disconnect the VPN while the other is active.
  first.socket.destroy()
  await sleep(80)
  assert.equal(vpn.disconnectCalls, 0)
  assert.equal(vpn.state, 'connected')
  assert.equal(engine.leases.activeLease.refCount, 1)
  second.socket.write('second-b')
  assert.equal((await second.reader.readExactly('second-b'.length)).toString('utf8'), 'second-b')

  // Closing the last tunnel releases the lease and disconnects.
  second.socket.destroy()
  await waitFor(() => vpn.disconnectCalls === 1, { label: 'last tunnel close releases lease' })
  assert.equal(vpn.connectCalls, 1)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(engine.leases.activeLease, null)
  assert.equal(existsSync(leasePath), false)
})

test('an externally connected VPN is reused for proxy traffic and never disconnected', async (t) => {
  const echo = await startEchoHttp(t)
  const tcpEcho = await startEchoTcp(t)
  const vpn = new FakeVpn()
  vpn.state = 'connected'
  const { engine, leasePath } = createEngine(t, { vpn })
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => {
      if (host === 'github.com') return { host: '127.0.0.1', port: echo.port }
      if (host === 'api.github.com') return { host: '127.0.0.1', port: tcpEcho.port }
      return { host, port: targetPort }
    },
  })

  const httpResponse = await proxyHttpRequest({ port, targetUrl: 'http://github.com/zen' })
  assert.equal(httpResponse.status, 200)
  const tunnel = await openTunnel(port, 'api.github.com:443')
  assert.equal(tunnel.firstLine, 'HTTP/1.1 200 Connection Established')
  tunnel.socket.write('external-ok')
  assert.equal((await tunnel.reader.readExactly('external-ok'.length)).toString('utf8'), 'external-ok')
  tunnel.socket.destroy()
  await sleep(100)

  assert.equal(vpn.connectCalls, 0)
  assert.equal(vpn.disconnectCalls, 0)
  assert.equal(vpn.state, 'connected')
  assert.equal(existsSync(leasePath), false)
  assert.equal((await engine.status()).mode, 'external')
})

test('a failed provider connect returns 502 for HTTP and CONNECT without leaving a lease behind', async (t) => {
  const echo = await startEchoHttp(t)
  const tcpEcho = await startEchoTcp(t)
  const vpn = new FakeVpn()
  vpn.failConnect = true
  const { engine, leasePath } = createEngine(t, { vpn })
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => {
      if (host === 'github.com') return { host: '127.0.0.1', port: echo.port }
      if (host === 'api.github.com') return { host: '127.0.0.1', port: tcpEcho.port }
      return { host, port: targetPort }
    },
  })

  const response = await proxyHttpRequest({ port, targetUrl: 'http://github.com/zen' })
  assert.equal(response.status, 502)
  assert.match(response.body, /VPN 路由无法建立/)
  assert.match(response.body, /已确保 VPN 断开/)
  await waitFor(() => vpn.disconnectCalls === 1, { label: 'failed connect cleanup' })
  assert.equal(vpn.connectCalls, 1)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)

  const tunnel = await openTunnel(port, 'api.github.com:443')
  assert.equal(tunnel.firstLine, 'HTTP/1.1 502 Bad Gateway')
  const body = await tunnel.reader.readUntilEnd()
  assert.match(body, /VPN 路由无法建立/)
  await waitFor(() => vpn.disconnectCalls === 2, { label: 'failed CONNECT cleanup' })
  assert.equal(vpn.connectCalls, 2)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)
})

test('upstream failures return 502 and still release the lease (HTTP and CONNECT)', async (t) => {
  const closedPort = await freeClosedPort()
  const { engine, vpn, leasePath } = createEngine(t)
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (
      host === 'github.com' || host === 'api.github.com'
        ? { host: '127.0.0.1', port: closedPort }
        : { host, port: targetPort }
    ),
  })

  const direct = await proxyHttpRequest({ port, targetUrl: `http://127.0.0.1:${closedPort}/` })
  assert.equal(direct.status, 502)
  assert.match(direct.body, /无法连接上游/)
  assert.equal(vpn.connectCalls, 0, 'a direct failure never touches the VPN')

  const response = await proxyHttpRequest({ port, targetUrl: 'http://github.com/zen' })
  assert.equal(response.status, 502)
  await waitFor(() => vpn.disconnectCalls === 1, { label: 'HTTP upstream failure release' })
  assert.equal(vpn.connectCalls, 1)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)

  const tunnel = await openTunnel(port, 'api.github.com:443')
  assert.equal(tunnel.firstLine, 'HTTP/1.1 502 Bad Gateway')
  await tunnel.reader.readUntilEnd()
  await waitFor(() => vpn.disconnectCalls === 2, { label: 'CONNECT upstream failure release' })
  assert.equal(vpn.connectCalls, 2)
  assert.equal(vpn.state, 'disconnected')
  assert.equal(existsSync(leasePath), false)
})

test('closing the proxy tears down tunnels, releases the shared lease and stops listening', async (t) => {
  const echo = await startEchoTcp(t)
  const { engine, vpn, leasePath } = createEngine(t)
  const { proxy, port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (host === 'api.github.com' ? { host: '127.0.0.1', port: echo.port } : { host, port: targetPort }),
  })
  const tunnel = await openTunnel(port, 'api.github.com:443')
  assert.equal(tunnel.firstLine, 'HTTP/1.1 200 Connection Established')
  tunnel.socket.write('before-close')
  assert.equal((await tunnel.reader.readExactly('before-close'.length)).toString('utf8'), 'before-close')
  assert.equal(vpn.state, 'connected')
  assert.equal(existsSync(leasePath), true)

  await proxy.close()
  await waitFor(() => vpn.disconnectCalls === 1, { label: 'proxy close releases lease' })
  assert.equal(vpn.state, 'disconnected')
  assert.equal(engine.leases.activeLease, null)
  assert.equal(existsSync(leasePath), false)
  await waitFor(() => tunnel.socket.destroyed || tunnel.reader.ended, { label: 'client tunnel closed' })

  await assert.rejects(
    new Promise((resolve, reject) => {
      const probe = netConnect({ host: '127.0.0.1', port })
      probe.once('connect', () => { probe.destroy(); resolve() })
      probe.once('error', reject)
    }),
    /ECONNREFUSED/,
  )
  assert.equal((await engine.status()).mode, 'idle')
})

test('a client that aborts while the provider is still connecting does not leak the lease', async (t) => {
  const echo = await startEchoTcp(t)
  const vpn = new FakeVpn()
  vpn.connectDelayMs = 150
  const { engine, leasePath } = createEngine(t, { vpn })
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (host === 'api.github.com' ? { host: '127.0.0.1', port: echo.port } : { host, port: targetPort }),
  })

  const socket = netConnect({ host: '127.0.0.1', port })
  socket.on('error', () => {})
  await once(socket, 'connect')
  socket.write('CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n')
  // Wait until the proxy has started connecting the provider, then abort.
  await waitFor(() => vpn.connectCalls === 1, { label: 'provider connect started' })
  socket.destroy()

  // The provider may reach "connected" only briefly before the handler notices
  // the aborted client and releases the lease, so poll for the final release
  // rather than for an intermediate state.
  await waitFor(() => vpn.disconnectCalls === 1, { label: 'lease released after client abort' })
  assert.equal(vpn.connectCalls, 1)
  assert.deepEqual(vpn.log, ['connect', 'disconnect'])
  assert.equal(vpn.state, 'disconnected')
  assert.equal(engine.leases.activeLease, null)
  assert.equal(existsSync(leasePath), false)
})

test('proxy works without a provider for direct traffic while VPN routes fail clearly', async (t) => {
  const echo = await startEchoHttp(t)
  const home = mkdtempSync(join(tmpdir(), 'sn-proxy-noprovider-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { SMART_NETWORK_HOME: home }
  const dir = mkdtempSync(join(tmpdir(), 'sn-proxy-noprovider-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = normalizeConfig({
    stateDir: join(dir, 'runtime'),
    watchdog: false,
    postConnectSettleMs: 0,
  }, env)
  const engine = new SmartNetworkEngine({
    config,
    env,
    policy,
    fetchImpl: async () => {
      throw new Error('not used')
    },
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })
  t.after(() => engine.dispose())
  const { port } = await startProxy(t, engine, {
    mapUpstream: (host, targetPort) => (host === 'github.com' ? { host: '127.0.0.1', port: echo.port } : { host, port: targetPort }),
  })

  const direct = await proxyHttpRequest({ port, targetUrl: `http://127.0.0.1:${echo.port}/hello` })
  assert.equal(direct.status, 200)
  assert.equal(JSON.parse(direct.body).url, '/hello')

  const vpnRoute = await proxyHttpRequest({ port, targetUrl: 'http://github.com/zen' })
  assert.equal(vpnRoute.status, 502)
  assert.match(vpnRoute.body, /尚未配置 VPN provider/)
  assert.equal((await engine.status()).mode, 'unconfigured')
})

test('non-loopback binding needs explicit allow-remote and loopback checks are strict', async (t) => {
  const { engine } = createEngine(t)
  assert.throws(
    () => new SmartNetworkProxy(engine, { host: '0.0.0.0', port: 0 }),
    (error) => error.code === 'E_PROXY_BIND' && /拒绝在非回环地址/.test(error.message),
  )
  assert.throws(
    () => new SmartNetworkProxy(engine, { host: '192.168.1.10', port: 0 }),
    (error) => error.code === 'E_PROXY_BIND',
  )

  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('127.5.5.5'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::ffff:10.0.0.5'), false)
  assert.equal(isLoopbackAddress('10.0.0.5'), false)
  assert.equal(isLoopbackAddress('192.168.1.2'), false)
  assert.equal(isLoopbackAddress('8.8.8.8'), false)
  assert.equal(isLoopbackAddress(undefined), false)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('example.com'), false)

  // Explicit opt-in allows binding 0.0.0.0; loopback clients still work.
  const echo = await startEchoHttp(t)
  const allowing = new SmartNetworkProxy(engine, { host: '0.0.0.0', port: 0, allowRemote: true })
  const address = await allowing.listen()
  t.after(() => allowing.close())
  assert.equal(address.host, '0.0.0.0')
  const response = await proxyHttpRequest({ port: address.port, targetUrl: `http://127.0.0.1:${echo.port}/allowed` })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).url, '/allowed')
})

test('proxy CLI starts on an ephemeral loopback port, serves direct traffic and stops gracefully on abort', async (t) => {
  const echo = await startEchoHttp(t)
  const home = mkdtempSync(join(tmpdir(), 'sn-proxy-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = mkdtempSync(join(tmpdir(), 'sn-proxy-cli-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(home, 'fake-vpn.mjs')
  const stateFile = join(home, 'state.json')
  const logFile = join(home, 'calls.log')
  const providerFile = join(home, 'provider.json')
  writeFileSync(stateFile, JSON.stringify({ state: 'disconnected' }))
  writeFileSync(script, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    "const [stateFile, logFile, command = 'status'] = process.argv.slice(2)",
    'appendFileSync(logFile, `${command}\\n`)',
    "const read = () => JSON.parse(readFileSync(stateFile, 'utf8'))",
    "const write = (state) => writeFileSync(stateFile, JSON.stringify({ state }))",
    "if (command === 'status') console.log(read().state)",
    "else if (command === 'ip') console.log(read().state === 'connected' ? '203.0.113.9' : 'Unknown')",
    "else if (command === 'connect') { write('connected'); console.log('connected') }",
    "else if (command === 'disconnect') { write('disconnected'); console.log('disconnected') }",
    'else process.exitCode = 2',
  ].join('\n'))
  writeFileSync(providerFile, JSON.stringify({
    schema: 'smart-network.provider/1',
    type: 'command',
    name: 'cli-fake-vpn',
    command: process.execPath,
    commands: {
      status: [script, stateFile, logFile, 'status'],
      connect: [script, stateFile, logFile, 'connect'],
      disconnect: [script, stateFile, logFile, 'disconnect'],
      ip: [script, stateFile, logFile, 'ip'],
    },
    states: { connected: ['connected'], disconnected: ['disconnected'] },
  }, null, 2))

  const env = { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: providerFile, SMART_NETWORK_STATE_DIR: dir }
  const controller = new AbortController()
  let out = ''
  let err = ''
  const running = runCli(['proxy', '--port', '0', '--json'], {
    env,
    signal: controller.signal,
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  let startup = null
  await waitFor(() => {
    // JSON mode prints one pretty-printed payload; parse succeeds only once the whole document arrived.
    try {
      startup = JSON.parse(out)
      return true
    } catch {
      return false
    }
  }, { label: 'proxy startup JSON' })
  assert.equal(startup.ok, true)
  assert.equal(startup.command, 'proxy')
  assert.equal(startup.listening.host, '127.0.0.1')
  assert.ok(startup.listening.port > 0)
  assert.equal(startup.proxy, `127.0.0.1:${startup.listening.port}`)
  assert.equal(startup.allowRemote, false)
  assert.match(startup.pacHint, /smart-network pac --proxy 127\.0\.0\.1:\d+/)

  const response = await proxyHttpRequest({ port: startup.listening.port, targetUrl: `http://127.0.0.1:${echo.port}/cli-direct` })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.body).url, '/cli-direct')

  controller.abort()
  const code = await running
  assert.equal(code, 0, err)
  assert.equal(err, '')
  assert.equal(out, `${JSON.stringify(startup, null, 2)}\n`, 'json mode prints only the startup payload')
  assert.equal(out.includes('代理已停止'), false)
  assert.equal(existsSync(logFile), false, 'direct proxy traffic must not invoke the provider')
  assert.equal(existsSync(join(dir, 'lease.json')), false)
})

test('runCli proxy rejects non-loopback host without allow-remote and returns 2', async () => {
  let out = ''
  let err = ''
  const code = await runCli(['proxy', '--host', '0.0.0.0', '--json'], {
    env: {},
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  assert.equal(code, 2)
  assert.equal(err, '')
  const payload = JSON.parse(out)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'E_USAGE')
  assert.match(payload.error.message, /拒绝在非回环地址/)
})
