/**
 * Local HTTP proxy for the smart-network product.
 *
 * Supported:
 *   - Plain HTTP proxy requests in absolute-form (http://host/path) or
 *     origin-form with a Host header. Arbitrary method, body and headers are
 *     streamed; hop-by-hop headers are removed.
 *   - HTTPS (and any TCP) tunnelling via CONNECT host:port.
 *
 * Routing: hostname -> policy. A VPN-matched host acquires a reference-counted
 * lease from the engine's LeaseManager before the upstream connection is made;
 * direct/local/domestic/unknown hosts never take a lease. The VPN is
 * disconnected once the last connection using the lease has closed. An
 * externally connected VPN yields no lease and is never disconnected.
 *
 * Security: by default the server binds to 127.0.0.1 only and rejects
 * non-loopback clients. It never edits system proxy settings. `--allow-remote`
 * is an explicit opt-in that removes both restrictions and prints a warning.
 */
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { isIP } from 'node:net'
import { SmartNetworkError, errorMessage } from './errors.js'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  let value = address.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value.startsWith('::ffff:')) value = value.slice('::ffff:'.length)
  if (value === '::1') return true
  if (isIP(value) === 4) return value.startsWith('127.')
  return false
}

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (value === 'localhost' || value === '::1') return true
  return isIP(value) === 4 && value.startsWith('127.')
}

function formatHost(host) {
  return isIP(host) === 6 ? `[${host}]` : host
}

function formatAuthority(host, port, defaultPort) {
  return port === defaultPort ? formatHost(host) : `${formatHost(host)}:${port}`
}

function normalizeHostname(raw) {
  let value = String(raw ?? '').trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  while (value.endsWith('.')) value = value.slice(0, -1)
  if (!value || value.length > 253) throw new Error('目标主机名为空或过长')
  if (/[\s/\\@?#[\]:]/.test(value)) throw new Error(`目标主机名不合法：${JSON.stringify(raw)}`)
  return value
}

function parsePort(text, where) {
  if (!/^\d{1,5}$/.test(String(text))) throw new Error(`${where}端口不合法：${text}`)
  const port = Number(text)
  if (port < 1 || port > 65535) throw new Error(`${where}端口必须在 1–65535 之间：${text}`)
  return port
}

/** Parse `host:port` (CONNECT) or `host[:port]` (Host header). */
function parseHostPort(raw, { requirePort, defaultPort, where }) {
  const value = String(raw ?? '').trim()
  if (!value || /[\s/\\@]/.test(value)) throw new Error(`${where}不合法：${JSON.stringify(raw)}`)
  let host
  let portText = null
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0) throw new Error(`${where}的 IPv6 地址缺少右方括号`)
    host = value.slice(1, close)
    const rest = value.slice(close + 1)
    if (rest.startsWith(':')) portText = rest.slice(1)
    else if (rest !== '') throw new Error(`${where}不合法：${JSON.stringify(raw)}`)
    if (isIP(host) !== 6) throw new Error(`${where}不是合法的 IPv6 地址：${host}`)
    host = host.toLowerCase()
  } else {
    const index = value.lastIndexOf(':')
    if (index >= 0) {
      if (value.indexOf(':') !== index) throw new Error(`${where}的 IPv6 地址需要用方括号包裹`)
      host = value.slice(0, index)
      portText = value.slice(index + 1)
      if (portText === '') throw new Error(`${where}缺少端口`)
      host = normalizeHostname(host)
    } else {
      host = normalizeHostname(value)
    }
  }
  if (portText === null) {
    if (requirePort) throw new Error(`${where}缺少端口（应为 host:port）`)
    return { host, port: defaultPort }
  }
  return { host, port: parsePort(portText, where) }
}

function parseHttpProxyTarget(req) {
  const raw = typeof req.url === 'string' ? req.url : ''
  if (!raw) throw new Error('缺少请求目标')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url
    try {
      url = new URL(raw)
    } catch {
      throw new Error(`请求 URL 不合法：${raw.slice(0, 160)}`)
    }
    if (url.protocol !== 'http:') {
      throw new Error(
        url.protocol === 'https:'
          ? 'HTTPS 目标请使用 CONNECT 隧道（将代理地址配置给客户端后，客户端会自动 CONNECT）'
          : `不支持的协议：${url.protocol}`,
      )
    }
    if (url.username !== '' || url.password !== '') throw new Error('请求 URL 不得内嵌用户名或密码')
    const host = normalizeHostname(url.hostname)
    const port = url.port === '' ? 80 : parsePort(url.port, '目标')
    const path = `${url.pathname || '/'}${url.search}`
    return {
      host,
      port,
      path,
      authority: formatAuthority(host, port, 80),
      planUrl: `http://${formatAuthority(host, port, 80)}/`,
      label: `http://${formatAuthority(host, port, 80)}${path}`,
    }
  }
  if (!raw.startsWith('/')) throw new Error('仅支持绝对 URL（http://host/path）或带 Host 头的 /path 请求')
  const hostHeader = req.headers.host
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') {
    throw new Error('请求缺少 Host 头，无法确定目标主机')
  }
  const { host, port } = parseHostPort(hostHeader, { requirePort: false, defaultPort: 80, where: 'Host 头' })
  return {
    host,
    port,
    path: raw,
    authority: formatAuthority(host, port, 80),
    planUrl: `http://${formatAuthority(host, port, 80)}/`,
    label: `http://${formatAuthority(host, port, 80)}${raw}`,
  }
}

function parseConnectTarget(raw) {
  const { host, port } = parseHostPort(raw, { requirePort: true, defaultPort: 443, where: 'CONNECT 目标' })
  return { host, port, authority: `${formatHost(host)}:${port}` }
}

function connectionTokens(headers) {
  const value = headers?.connection
  if (!value) return []
  return String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
}

function filterRequestHeaders(headers, authority) {
  const extraHop = new Set(connectionTokens(headers))
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || extraHop.has(lower)) continue
    if (value === undefined) continue
    result[lower] = value
  }
  result.host = authority
  return result
}

function filterResponseHeaders(headers) {
  const extraHop = new Set(connectionTokens(headers))
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || extraHop.has(lower)) continue
    if (value === undefined) continue
    result[lower] = value
  }
  return result
}

function writeHttpError(res, status, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(`${message}\n`, 'utf8')
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  })
  res.end(body)
}

function connectErrorResponse(status, reason, message) {
  const body = Buffer.from(`${message}\n`, 'utf8')
  return Buffer.concat([
    Buffer.from(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + `Content-Length: ${body.byteLength}\r\n`
      + 'Cache-Control: no-store\r\n'
      + 'Connection: close\r\n\r\n',
      'utf8',
    ),
    body,
  ])
}

function writeConnectError(socket, status, reason, message) {
  if (!socket || socket.destroyed || !socket.writable) return
  try {
    socket.end(connectErrorResponse(status, reason, message))
  } catch {
    // The client may have gone away while the error was being written.
  }
}

export class SmartNetworkProxy {
  constructor(engine, options = {}) {
    this.engine = engine
    this.host = options.host ?? '127.0.0.1'
    this.port = options.port ?? 8787
    this.allowRemote = options.allowRemote === true
    this.mapUpstream = typeof options.mapUpstream === 'function'
      ? options.mapUpstream
      : ((host, port) => ({ host, port }))
    this.upstreamTimeoutMs = Number.isFinite(options.upstreamTimeoutMs) ? Math.max(0, options.upstreamTimeoutMs) : 120000
    if (!this.allowRemote && !isLoopbackHost(this.host)) {
      throw new SmartNetworkError(
        'E_PROXY_BIND',
        `拒绝在非回环地址 ${this.host} 上监听。默认只允许 127.0.0.1；如确需局域网共享，请显式加 --allow-remote 并自行评估未授权访问风险。`,
        { status: 400 },
      )
    }
    if (!Number.isInteger(this.port) || this.port < 0 || this.port > 65535) {
      throw new SmartNetworkError('E_PROXY_BIND', `代理端口必须是 0–65535 的整数（得到：${this.port}）`, { status: 400 })
    }
    this.sockets = new Set()
    this.inflightAcquires = new Set()
    this.pendingReleases = new Set()
    this.stats = { requests: 0, tunnels: 0, leasesAcquired: 0, errors: 0 }
    this.listening = false
    this.closing = false
    this.closed = false
    this.closePromise = null
    this.addressInfo = null
    this.lastError = null
    this.server = createServer((req, res) => {
      this._handleRequest(req, res).catch((error) => {
        this.stats.errors += 1
        if (!res.headersSent) writeHttpError(res, 502, `代理错误：${errorMessage(error)}`)
        else res.destroy()
      })
    })
    this.server.on('connect', (req, socket, head) => {
      try {
        this._handleConnect(req, socket, head)
      } catch (error) {
        this.stats.errors += 1
        writeConnectError(socket, 502, 'Bad Gateway', `代理错误：${errorMessage(error)}`)
      }
    })
    this.server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    })
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => {})
    })
    this.server.on('error', (error) => {
      this.lastError = error
    })
  }

  async listen() {
    if (this.listening) return this.addressInfo
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      this.server.once('error', onError)
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', onError)
        resolve()
      })
    }).catch((error) => {
      throw new SmartNetworkError('E_PROXY_LISTEN', `无法监听 ${this.host}:${this.port}：${error?.code ?? errorMessage(error)}`, { cause: error })
    })
    this.listening = true
    const address = this.server.address()
    this.addressInfo = { host: address.address, port: address.port, family: address.family }
    return this.addressInfo
  }

  /** Address to advertise in a PAC file / printed hint. */
  pacProxyAddress() {
    const info = this.addressInfo
    if (!info) return `127.0.0.1:${this.port}`
    const host = info.host === '0.0.0.0' || info.host === '::' ? '127.0.0.1' : info.host
    return isIP(host) === 6 ? `[${host}]:${info.port}` : `${host}:${info.port}`
  }

  _peerAllowed(req) {
    if (this.allowRemote) return true
    return isLoopbackAddress(req.socket?.remoteAddress)
  }

  _trackRelease(promise) {
    const tracked = Promise.resolve(promise)
    this.pendingReleases.add(tracked)
    const done = () => {
      this.pendingReleases.delete(tracked)
    }
    tracked.then(done, done)
    return tracked
  }

  _acquireLease(host) {
    const pending = this.engine.leases.acquire({ targetHost: host })
    this.inflightAcquires.add(pending)
    const done = () => {
      this.inflightAcquires.delete(pending)
    }
    pending.then(done, done)
    return pending
  }

  _mapUpstream(host, port) {
    const mapped = this.mapUpstream(host, port)
    if (!mapped || typeof mapped !== 'object') throw new Error('mapUpstream 必须返回 { host, port }')
    const destHost = String(mapped.host ?? host)
    const destPort = Number(mapped.port ?? port)
    if (!destHost || !Number.isInteger(destPort) || destPort < 1 || destPort > 65535) {
      throw new Error(`mapUpstream 返回了无效的上游地址：${JSON.stringify(mapped)}`)
    }
    return { host: destHost, port: destPort }
  }

  async _handleRequest(req, res) {
    if (this.closing) {
      writeHttpError(res, 503, '代理正在关闭，请稍后重试。')
      return
    }
    if (!this._peerAllowed(req)) {
      this.stats.errors += 1
      writeHttpError(res, 403, '仅接受本机回环客户端；如需局域网共享请显式使用 --allow-remote 并自行承担风险。')
      return
    }
    let target
    try {
      target = parseHttpProxyTarget(req)
    } catch (error) {
      this.stats.errors += 1
      writeHttpError(res, 400, `请求目标无效：${errorMessage(error)}`)
      return
    }
    let plan
    try {
      plan = this.engine.plan({ target: target.planUrl })
    } catch (error) {
      this.stats.errors += 1
      writeHttpError(res, 400, `路由判定失败：${errorMessage(error)}`)
      return
    }
    this.stats.requests += 1

    let leaseToken = null
    let released = false
    let upstreamReq = null
    let settled = false
    const release = () => {
      if (released || !leaseToken) return
      released = true
      this._trackRelease(this.engine.leases.release(leaseToken))
    }
    res.once('close', () => {
      settled = true
      if (!res.writableFinished) {
        try {
          upstreamReq?.destroy()
        } catch {
          // Upstream is already gone.
        }
      }
      release()
    })

    if (plan.route === 'vpn') {
      let lease
      try {
        lease = await this._acquireLease(target.host)
      } catch (error) {
        this.stats.errors += 1
        writeHttpError(res, 502, `VPN 路由无法建立（${target.host}）：${errorMessage(error)}`)
        return
      }
      leaseToken = lease.token ?? null
      if (lease.leased) this.stats.leasesAcquired += 1
      if (settled || res.destroyed || req.socket?.destroyed) {
        release()
        return
      }
    }

    let destination
    try {
      destination = this._mapUpstream(target.host, target.port)
    } catch (error) {
      this.stats.errors += 1
      writeHttpError(res, 502, `上游地址无效：${errorMessage(error)}`)
      return
    }

    let headers
    try {
      headers = filterRequestHeaders(req.headers, target.authority)
    } catch (error) {
      this.stats.errors += 1
      writeHttpError(res, 400, `请求头无效：${errorMessage(error)}`)
      return
    }

    try {
      upstreamReq = httpRequest(
        {
          host: destination.host,
          port: destination.port,
          method: req.method ?? 'GET',
          path: target.path,
          headers,
          timeout: this.upstreamTimeoutMs,
        },
        (upstreamRes) => {
          if (res.destroyed) {
            upstreamRes.destroy()
            return
          }
          try {
            res.writeHead(
              upstreamRes.statusCode ?? 502,
              upstreamRes.statusMessage ?? '',
              filterResponseHeaders(upstreamRes.headers),
            )
          } catch (error) {
            upstreamRes.destroy()
            if (!res.headersSent) writeHttpError(res, 502, `转发响应失败：${errorMessage(error)}`)
            else res.destroy()
            return
          }
          upstreamRes.on('error', () => {
            res.destroy()
          })
          upstreamRes.pipe(res)
        },
      )
    } catch (error) {
      this.stats.errors += 1
      writeHttpError(res, 502, `无法发起上游请求：${errorMessage(error)}`)
      return
    }

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error(`上游 ${this.upstreamTimeoutMs} ms 内无响应`))
    })
    upstreamReq.on('error', (error) => {
      this.stats.errors += 1
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) {
        writeHttpError(res, 502, `无法连接上游 ${target.authority}：${error?.code ?? errorMessage(error)}`)
      } else {
        res.destroy()
      }
    })
    req.on('aborted', () => {
      try {
        upstreamReq.destroy()
      } catch {
        // The upstream request may not have started yet.
      }
    })
    req.pipe(upstreamReq)
  }

  _handleConnect(req, clientSocket, head) {
    if (this.closing) {
      writeConnectError(clientSocket, 503, 'Service Unavailable', '代理正在关闭，请稍后重试。')
      return
    }
    if (!this._peerAllowed(req)) {
      this.stats.errors += 1
      writeConnectError(clientSocket, 403, 'Forbidden', '仅接受本机回环客户端；如需局域网共享请显式使用 --allow-remote 并自行承担风险。')
      return
    }
    let target
    try {
      target = parseConnectTarget(req.url)
    } catch (error) {
      this.stats.errors += 1
      writeConnectError(clientSocket, 400, 'Bad Request', `CONNECT 目标无效：${errorMessage(error)}`)
      return
    }
    let plan
    try {
      plan = this.engine.plan({ target: `https://${target.authority}/` })
    } catch (error) {
      this.stats.errors += 1
      writeConnectError(clientSocket, 400, 'Bad Request', `路由判定失败：${errorMessage(error)}`)
      return
    }
    this.stats.tunnels += 1
    clientSocket.pause()

    let leaseToken = null
    let released = false
    let finished = false
    let responded = false
    let upstream = null
    const release = () => {
      if (released || !leaseToken) return
      released = true
      this._trackRelease(this.engine.leases.release(leaseToken))
    }
    const cleanup = () => {
      if (finished) return
      finished = true
      try {
        clientSocket.destroy()
      } catch {
        // Already closed.
      }
      try {
        upstream?.destroy()
      } catch {
        // Already closed.
      }
      release()
    }
    clientSocket.once('close', cleanup)
    clientSocket.once('error', cleanup)

    ;(async () => {
      try {
        if (plan.route === 'vpn') {
          let lease
          try {
            lease = await this._acquireLease(target.host)
          } catch (error) {
            this.stats.errors += 1
            writeConnectError(clientSocket, 502, 'Bad Gateway', `VPN 路由无法建立（${target.host}）：${errorMessage(error)}`)
            cleanup()
            return
          }
          leaseToken = lease.token ?? null
          if (lease.leased) this.stats.leasesAcquired += 1
          if (finished || clientSocket.destroyed) {
            release()
            return
          }
        }
        let destination
        try {
          destination = this._mapUpstream(target.host, target.port)
        } catch (error) {
          this.stats.errors += 1
          writeConnectError(clientSocket, 502, 'Bad Gateway', `上游地址无效：${errorMessage(error)}`)
          cleanup()
          return
        }
        upstream = netConnect({ host: destination.host, port: destination.port })
        upstream.once('connect', () => {
          if (finished || clientSocket.destroyed) {
            cleanup()
            return
          }
          responded = true
          clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: smart-network/1.0.0\r\n\r\n')
          if (head && head.length > 0) upstream.write(head)
          upstream.pipe(clientSocket)
          clientSocket.pipe(upstream)
          clientSocket.resume()
        })
        upstream.once('close', cleanup)
        upstream.on('error', (error) => {
          this.stats.errors += 1
          if (!responded && !clientSocket.destroyed) {
            writeConnectError(clientSocket, 502, 'Bad Gateway', `无法连接上游 ${target.authority}：${error?.code ?? errorMessage(error)}`)
          }
          cleanup()
        })
      } catch (error) {
        this.stats.errors += 1
        if (!clientSocket.destroyed) {
          writeConnectError(clientSocket, 502, 'Bad Gateway', `代理错误：${errorMessage(error)}`)
        }
        cleanup()
      }
    })()
  }

  async close() {
    if (this.closed) return
    if (this.closing) {
      await this.closePromise
      return
    }
    this.closing = true
    this.closePromise = (async () => {
      const server = this.server
      const serverClosed = new Promise((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
      for (const socket of [...this.sockets]) {
        try {
          socket.destroy()
        } catch {
          // Socket already gone.
        }
      }
      try {
        server.closeAllConnections?.()
      } catch {
        // Older Node versions may not implement closeAllConnections.
      }
      await serverClosed
      for (let round = 0; round < 100; round += 1) {
        const pending = [...this.inflightAcquires, ...this.pendingReleases]
        if (pending.length === 0) break
        await Promise.allSettled(pending)
        await new Promise((resolve) => setImmediate(resolve))
      }
      if (this.engine.leases?.activeLease) {
        try {
          await this.engine.leases.releaseAll()
        } catch {
          // Watchdog remains the last-resort failsafe.
        }
      }
      this.closed = true
    })()
    await this.closePromise
  }
}

export function createProxyServer(engine, options = {}) {
  return new SmartNetworkProxy(engine, options)
}
