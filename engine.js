/**
 * Smart-network execution engine.
 *
 * The engine never writes host network configuration. It consults the lookup
 * table, keeps unknown/local/domestic traffic direct, and for a positive VPN
 * match it leases the user-configured VPN provider for exactly one GET request:
 * connect, fetch, then disconnect only the connection this tool opened. A
 * detached watchdog is the crash failsafe. The same lease manager is shared
 * with the local proxy, so a VPN acquired by either path is reference-counted.
 */
import { promises as dns } from 'node:dns'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SmartNetworkError, errorMessage } from './errors.js'
import { LeaseManager } from './lease.js'
import {
  PROVIDER_HINT,
  createProvider,
  defaultProviderPath,
  defaultStateDir,
  loadProviderConfigFile,
  providerInfo,
  validateProviderConfig,
} from './provider.js'
import { KNOWN_STATES } from './providers/shared.js'
import {
  PolicyError,
  isIP,
  isLocalHostname,
  isNonPublicIp,
  parseTarget,
  publicPolicy,
  resolvePlan,
} from './policy.js'

export { SmartNetworkError }

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const ACTIVE_STATES = new Set(['connecting', 'disconnecting'])
const TEXTUAL_TYPES = [
  'text/',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/ecmascript',
  'application/rss+xml',
  'application/atom+xml',
  'application/x-www-form-urlencoded',
  'application/yaml',
  'application/x-yaml',
]

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function clampInt(value, fallback, min, max) {
  const number = Number.isInteger(value) ? value : fallback
  return Math.min(max, Math.max(min, number))
}

function envInteger(env, name) {
  const raw = env?.[name]
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) ? parsed : undefined
}

function delay(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new SmartNetworkError('E_ABORTED', typeof reason === 'string' ? reason : 'request aborted')
}

export function normalizeConfig(raw, env = process.env) {
  const value = isObject(raw) ? raw : {}
  const environment = isObject(env) ? env : {}
  const leaseMs = clampInt(value.leaseMs, 45000, 5000, 300000)
  const fetchTimeoutMs = clampInt(value.fetchTimeoutMs, 30000, 3000, 300000)
  const connectTimeoutMs = clampInt(value.connectTimeoutMs, 45000, 5000, 120000)
  const disconnectTimeoutMs = clampInt(value.disconnectTimeoutMs, 15000, 3000, 60000)
  return {
    provider: providerSource(value, environment),
    providerFromDefault: isProviderDefault(value, environment),
    providerSource: providerSourceKind(value, environment),
    providerBaseDir: nonEmptyString(value.providerBaseDir)
      ? resolve(value.providerBaseDir.trim())
      : process.cwd(),
    stateDir: resolve(
      nonEmptyString(value.stateDir)
        ? value.stateDir.trim()
        : nonEmptyString(environment.SMART_NETWORK_STATE_DIR)
          ? environment.SMART_NETWORK_STATE_DIR.trim()
          : defaultStateDir(environment),
    ),
    connectTimeoutMs,
    fetchTimeoutMs,
    disconnectTimeoutMs,
    postConnectSettleMs: clampInt(
      value.postConnectSettleMs ?? envInteger(environment, 'SMART_NETWORK_POST_CONNECT_SETTLE_MS'),
      600,
      0,
      5000,
    ),
    fetchRetries: clampInt(
      value.fetchRetries ?? envInteger(environment, 'SMART_NETWORK_FETCH_RETRIES'),
      1,
      0,
      3,
    ),
    fetchRetryDelayMs: clampInt(
      value.fetchRetryDelayMs ?? envInteger(environment, 'SMART_NETWORK_FETCH_RETRY_DELAY_MS'),
      800,
      0,
      10000,
    ),
    leaseMs,
    heartbeatMs: clampInt(value.heartbeatMs, Math.min(5000, Math.floor(leaseMs / 3)), 1000, 10000),
    pollMs: clampInt(value.pollMs, 500, 100, 2000),
    maxResponseBytes: clampInt(value.maxResponseBytes, 1024 * 1024, 1024, 5 * 1024 * 1024),
    maxResponseChars: clampInt(value.maxResponseChars, 12000, 1000, 100000),
    maxRedirects: clampInt(value.maxRedirects, 3, 0, 5),
    watchdog: value.watchdog !== false,
  }
}

function providerSource(value, environment) {
  if (isObject(value.provider)) return value.provider
  if (nonEmptyString(value.provider)) return resolve(value.provider.trim())
  const fromEnv = typeof environment.SMART_NETWORK_PROVIDER === 'string' ? environment.SMART_NETWORK_PROVIDER.trim() : ''
  if (fromEnv) return resolve(fromEnv)
  return defaultProviderPath(environment)
}

function isProviderDefault(value, environment) {
  if (isObject(value.provider) || nonEmptyString(value.provider)) return false
  return !(typeof environment.SMART_NETWORK_PROVIDER === 'string' && environment.SMART_NETWORK_PROVIDER.trim())
}

function providerSourceKind(value, environment) {
  if (isObject(value.provider)) return 'inline'
  if (nonEmptyString(value.provider)) return 'config'
  const fromEnv = typeof environment.SMART_NETWORK_PROVIDER === 'string' ? environment.SMART_NETWORK_PROVIDER.trim() : ''
  return fromEnv ? 'env' : 'default'
}

function isTextualContentType(contentType) {
  const value = (contentType ?? '').toLowerCase()
  if (value.length === 0) return true
  return TEXTUAL_TYPES.some((prefix) => value.includes(prefix)) || value.includes('+json') || value.includes('+xml')
}

async function readLimitedBody(response, maxBytes) {
  const contentType = response.headers.get('content-type') ?? ''
  if (!isTextualContentType(contentType)) {
    try {
      await response.body?.cancel()
    } catch {
      // The body may already be consumed or locked by the runtime.
    }
    return { binary: true, bytesRead: 0, truncated: false, text: '', upstreamContentLength: response.headers.get('content-length') }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    const truncated = buffer.byteLength > maxBytes
    const sliced = truncated ? buffer.subarray(0, maxBytes) : buffer
    return {
      binary: false,
      bytesRead: sliced.byteLength,
      truncated,
      text: new TextDecoder('utf-8', { fatal: false }).decode(sliced),
      upstreamContentLength: response.headers.get('content-length'),
    }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      if (total + value.byteLength > maxBytes) {
        const room = Math.max(0, maxBytes - total)
        if (room > 0) {
          chunks.push(Buffer.from(value.subarray(0, room)))
          total += room
        }
        truncated = true
        try {
          await reader.cancel()
        } catch {
          // Cancellation is best-effort after the cap is reached.
        }
        break
      }
      chunks.push(Buffer.from(value))
      total += value.byteLength
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The reader may already be closed by cancel().
    }
  }
  const buffer = Buffer.concat(chunks, Math.min(total, maxBytes))
  return {
    binary: false,
    bytesRead: buffer.byteLength,
    truncated,
    text: new TextDecoder('utf-8', { fatal: false }).decode(buffer),
    upstreamContentLength: response.headers.get('content-length'),
  }
}

function boundChars(text, maxChars) {
  const chars = Array.from(text)
  return { text: chars.length > maxChars ? chars.slice(0, maxChars).join('') : text, totalChars: chars.length, truncated: chars.length > maxChars }
}

function reasonExplanation(plan) {
  switch (plan.reason) {
    case 'local-network-direct':
      return '本地/内网地址始终本地直连'
    case 'domestic-domain-direct':
      return `命中国内/直连规则 ${plan.matchedRule}`
    case 'selected-direct-need':
      return '所选需求属于本地直连'
    case 'vpn-need-selected':
      return '所选需求属于国际通道（尚未指定目标）'
    case 'target-outside-selected-need':
      return '目标域名不在所选国际需求的白名单内，按默认直连'
    case 'international-need-matched':
      return `命中海外规则 ${plan.matchedRule}`
    case 'international-domain-matched':
      return `命中海外规则 ${plan.matchedRule}`
    case 'default-direct':
      return '未命中任何国际规则，按默认直连'
    default:
      return plan.reason
  }
}

export class SmartNetworkEngine {
  constructor(options) {
    this.policy = options.policy
    this.config = options.config
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init))
    this.providerFetchImpl = options.providerFetchImpl ?? ((url, init) => globalThis.fetch(url, init))
    this.resolveHost = options.resolveHost ?? ((host) => dns.lookup(host, { all: true, verbatim: true }))
    this.watchdogPath = options.watchdogPath ?? fileURLToPath(new URL('./watchdog.mjs', import.meta.url))
    this.providerOverride = options.provider ?? options.vpn ?? null
    this.providerConfigOverride = options.providerConfig ?? null
    this._resolved = null
    this.vpnQueue = Promise.resolve()
    this.disposed = false
    this.leases = new LeaseManager({
      config: this.config,
      env: this.env,
      watchdogPath: this.watchdogPath,
      spawnWatchdog: options.spawnWatchdog,
      resolveProvider: () => this._resolveProvider(),
    })
  }

  listNeeds() {
    return publicPolicy(this.policy)
  }

  plan(input) {
    try {
      const plan = resolvePlan(this.policy, input)
      return { ...plan, explanation: reasonExplanation(plan) }
    } catch (error) {
      if (error instanceof PolicyError) {
        throw new SmartNetworkError(error.code, error.message, { status: 400, cause: error })
      }
      throw error
    }
  }

  async _resolveProvider() {
    if (this._resolved) return this._resolved
    if (this.providerOverride) {
      const info = {
        configured: true,
        source: 'injected',
        type: this.providerOverride.type ?? 'injected',
        name: this.providerOverride.name ?? 'injected',
      }
      this._resolved = { provider: this.providerOverride, config: this.providerConfigOverride ?? null, info, path: null }
      return this._resolved
    }
    const source = this.config.provider
    const providerKind = this.config.providerSource
    const defaults = {
      connectTimeoutMs: this.config.connectTimeoutMs,
      disconnectTimeoutMs: this.config.disconnectTimeoutMs,
      pollMs: this.config.pollMs,
    }
    try {
      let config
      let info
      let path = null
      if (isObject(source)) {
        config = validateProviderConfig(source, { baseDir: this.config.providerBaseDir, defaults })
        info = providerInfo(config, { source: 'inline' })
      } else {
        path = resolve(String(source))
        if (!existsSync(path)) {
          const fromDefault = this.config.providerFromDefault === true
          const sourceKind = fromDefault ? 'default' : providerKind === 'env' ? 'env' : 'explicit'
          const errorInfo = {
            configured: false,
            reason: fromDefault ? 'unconfigured' : 'missing',
            source: sourceKind,
            path,
            hint: PROVIDER_HINT,
          }
          const code = fromDefault ? 'E_PROVIDER_UNCONFIGURED' : 'E_PROVIDER_NOT_FOUND'
          const message = fromDefault
            ? PROVIDER_HINT
            : `找不到 provider 配置文件：${path}。请检查 --provider / SMART_NETWORK_PROVIDER 指向的路径，或运行 smart-network provider set --file <provider.json>。`
          throw new SmartNetworkError(code, message, { status: 503, details: { providerInfo: errorInfo } })
        }
        config = loadProviderConfigFile(path, { defaults })
        info = providerInfo(config, { source: 'file', path })
      }
      const provider = await createProvider(config, { env: this.env, fetchImpl: this.providerFetchImpl })
      this._resolved = { provider, config, info, path }
      return this._resolved
    } catch (error) {
      if (error instanceof SmartNetworkError) throw error
      const message = errorMessage(error)
      const errorInfo = {
        configured: false,
        reason: 'error',
        source: isObject(source) ? 'inline' : this.config.providerFromDefault ? 'default' : providerKind === 'env' ? 'env' : 'explicit',
        ...(isObject(source) ? {} : { path: resolve(String(source)) }),
        error: message,
        hint: PROVIDER_HINT,
      }
      const code = typeof error?.code === 'string' ? error.code : 'E_PROVIDER_UNAVAILABLE'
      throw new SmartNetworkError(code, `VPN provider 不可用：${message}`, { status: 503, cause: error, details: { providerInfo: errorInfo } })
    }
  }

  async _providerAttempt() {
    try {
      const resolved = await this._resolveProvider()
      return { ok: true, ...resolved }
    } catch (error) {
      const info = error?.details?.providerInfo ?? {
        configured: false,
        reason: 'error',
        error: errorMessage(error),
        hint: PROVIDER_HINT,
      }
      return { ok: false, error, info }
    }
  }

  async _safeState() {
    const attempt = await this._providerAttempt()
    if (!attempt.ok) {
      return { state: null, error: attempt.error.message, code: attempt.error.code ?? null, info: attempt.info }
    }
    try {
      const raw = await attempt.provider.getState()
      const state = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (!KNOWN_STATES.has(state)) {
        return { state: 'unknown', error: `无法识别的 VPN 状态：${String(raw).slice(0, 80) || '(空)'}`, code: 'E_PROVIDER_STATE', info: attempt.info }
      }
      if (state === 'unknown') {
        return { state: 'unknown', error: '当前 VPN 状态为 unknown（无法识别）', code: 'E_PROVIDER_STATE', info: attempt.info }
      }
      return { state, error: null, code: null, info: attempt.info }
    } catch (error) {
      return { state: null, error: errorMessage(error), code: error?.code ?? null, info: attempt.info }
    }
  }

  async _safeVpnIp() {
    const attempt = await this._providerAttempt()
    if (!attempt.ok) return null
    try {
      const value = await attempt.provider.getIp?.()
      if (value === null || value === undefined) return null
      const text = String(value).trim()
      return text && !/^unknown$/i.test(text) ? text : null
    } catch {
      return null
    }
  }

  async status() {
    const attempt = await this._providerAttempt()
    let state = null
    let stateError = null
    if (attempt.ok) {
      try {
        const raw = await attempt.provider.getState()
        const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
        if (!KNOWN_STATES.has(normalized)) {
          stateError = `无法识别的 VPN 状态：${String(raw).slice(0, 80) || '(空)'}`
        } else if (normalized === 'unknown') {
          state = 'unknown'
          stateError = '当前 VPN 状态为 unknown（无法识别）'
        } else {
          state = normalized
        }
      } catch (error) {
        stateError = errorMessage(error)
      }
    }
    const info = attempt.info
    const unconfigured = !attempt.ok && info?.reason === 'unconfigured'
    const error = unconfigured ? null : (!attempt.ok ? attempt.error.message : stateError)
    if (state === 'disconnected' && this.leases.releaseFailure) this.leases.releaseFailure = null

    let mode
    let summary
    if (this.leases.activeLease) {
      mode = 'active'
      summary = '当前 VPN 临时启用中（完成后自动恢复）'
    } else if (this.leases.releaseFailure) {
      mode = 'release_pending'
      summary = '当前 VPN 自动断开尚未确认，看门狗仍在重试'
    } else if (unconfigured) {
      mode = 'unconfigured'
      summary = '尚未配置 VPN provider；本地/国内/未知目标默认直连'
    } else if (!attempt.ok || stateError || state === null || state === 'unknown') {
      mode = 'degraded'
      summary = '当前 VPN 状态不可用；本地直连不受影响'
    } else if (state === 'connected' || ACTIVE_STATES.has(state)) {
      mode = 'external'
      summary = '当前 VPN 已由其他程序连接（本工具不接管）'
    } else {
      mode = 'idle'
      summary = '本地直连（VPN 未启动）'
    }
    const vpnIp = state === 'connected' ? await this._safeVpnIp() : null
    const activeLease = this.leases.activeLease
    return {
      mode,
      summary,
      vpnState: state,
      vpnError: error,
      vpnIp,
      provider: info,
      vpnOwnedByPlugin: activeLease !== null,
      activeLease: activeLease
        ? {
            targetHost: activeLease.targetHost ?? null,
            startedAt: activeLease.startedAt,
            expiresAt: activeLease.expiresAt,
            refCount: activeLease.refCount ?? 1,
          }
        : null,
      policy: publicPolicy(this.policy),
      limits: {
        connectTimeoutMs: this.config.connectTimeoutMs,
        fetchTimeoutMs: this.config.fetchTimeoutMs,
        disconnectTimeoutMs: this.config.disconnectTimeoutMs,
        postConnectSettleMs: this.config.postConnectSettleMs,
        fetchRetries: this.config.fetchRetries,
        fetchRetryDelayMs: this.config.fetchRetryDelayMs,
        leaseMs: this.config.leaseMs,
        maxResponseChars: this.config.maxResponseChars,
        maxResponseBytes: this.config.maxResponseBytes,
      },
      safety: {
        networkSettingsModified: false,
        localAlwaysDirect: true,
        unknownDefaultsDirect: true,
        onlyOneRequestPerLease: true,
        onlyDisconnectsOwnLease: true,
        crashWatchdog: this.config.watchdog,
      },
    }
  }

  async _ensurePublicTarget(host, signal) {
    if (isLocalHostname(host) || isNonPublicIp(host)) {
      throw new SmartNetworkError('E_LOCAL_FETCH_BLOCKED', '本地、内网或私有地址始终直连，不从智能网络代取', { status: 400 })
    }
    if (isIP(host) !== 0) return
    let addresses
    try {
      const lookup = Promise.resolve(this.resolveHost(host))
      const aborted = new Promise((_, reject) => {
        if (signal?.aborted) {
          reject(abortError(signal))
          return
        }
        signal?.addEventListener('abort', () => reject(abortError(signal)), { once: true })
      })
      addresses = await Promise.race([lookup, aborted])
    } catch (error) {
      if (error instanceof SmartNetworkError) throw error
      if (signal?.aborted) throw abortError(signal)
      throw new SmartNetworkError('E_DNS_FAILED', `无法解析目标主机 ${host}：${errorMessage(error)}`, { status: 502, cause: error })
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new SmartNetworkError('E_DNS_FAILED', `目标主机 ${host} 没有可用地址`, { status: 502 })
    }
    for (const item of addresses) {
      const address = typeof item === 'string' ? item : item?.address
      if (!address || isNonPublicIp(address)) {
        throw new SmartNetworkError('E_PRIVATE_ADDRESS', `目标主机 ${host} 解析到了非公网地址，已拒绝连接`, { status: 400 })
      }
    }
  }

  _validateUrlShape(urlString) {
    let parsed
    try {
      parsed = parseTarget(urlString)
    } catch (error) {
      throw new SmartNetworkError(error.code ?? 'E_INVALID_TARGET', errorMessage(error), { status: 400, cause: error })
    }
    return parsed
  }

  _assertAllowedPort(urlString) {
    const url = new URL(urlString)
    if (url.port !== '' && url.port !== '80' && url.port !== '443') {
      throw new SmartNetworkError('E_INVALID_TARGET', '只允许默认端口 80/443，拒绝使用其他端口', { status: 400 })
    }
  }

  _validateRedirect(plan, nextUrl) {
    const target = this._validateUrlShape(nextUrl)
    const nextPlan = this.plan({ need: plan.needId, target: target.url })
    if (nextPlan.route !== plan.route) {
      throw new SmartNetworkError(
        'E_REDIRECT_BLOCKED',
        `重定向目标 ${target.host} 的路由为 ${nextPlan.route}，与本次 ${plan.route} 通道不一致，已停止`,
        { status: 502, details: { redirectTarget: target.host, nextRoute: nextPlan.route } },
      )
    }
    if (plan.route === 'vpn' && nextPlan.needId !== plan.needId) {
      throw new SmartNetworkError('E_REDIRECT_BLOCKED', `重定向目标 ${target.host} 不在当前国际需求 ${plan.needId} 的规则内，已停止`, { status: 502 })
    }
    return target
  }

  async _fetchFollowing(plan, signal) {
    const startedAt = Date.now()
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new SmartNetworkError('E_FETCH_TIMEOUT', `请求超过 ${this.config.fetchTimeoutMs} ms 超时`))
    }, this.config.fetchTimeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort(signal.reason ?? new Error('Aborted'))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    try {
      let current = { url: plan.target.url, host: plan.target.host }
      const originalOrigin = new URL(current.url).origin
      const redirects = []
      const visited = new Set()
      for (let hop = 0; ; hop += 1) {
        if (visited.has(current.url)) {
          throw new SmartNetworkError('E_REDIRECT_LOOP', `检测到重定向循环：${current.host}`, { status: 502 })
        }
        visited.add(current.url)
        const parsed = this._validateUrlShape(current.url)
        if (hop > 0) this._validateRedirect(plan, parsed.url)
        this._assertAllowedPort(parsed.url)
        await this._ensurePublicTarget(parsed.host, controller.signal)
        let response
        try {
          response = await this.fetchImpl(parsed.url, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              accept: 'application/json, application/xml, text/xml, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1',
              'user-agent': 'smart-network/1.0.0',
            },
          })
        } catch (error) {
          if (controller.signal.aborted) {
            if (timedOut) throw new SmartNetworkError('E_FETCH_TIMEOUT', `请求超过 ${this.config.fetchTimeoutMs} ms 超时`, { status: 504, cause: error, retryable: true })
            throw abortError(signal)
          }
          const cause = error?.cause?.code || error?.cause?.message || errorMessage(error)
          throw new SmartNetworkError('E_FETCH_FAILED', `请求 ${parsed.host} 失败：${cause}`, { status: 502, cause: error, retryable: true })
        }
        const location = response.headers.get('location')
        if (REDIRECT_STATUS.has(response.status) && location) {
          try {
            await response.body?.cancel()
          } catch {
            // A redirect body is irrelevant.
          }
          if (hop >= this.config.maxRedirects) {
            throw new SmartNetworkError('E_TOO_MANY_REDIRECTS', `重定向次数超过上限 ${this.config.maxRedirects}`, { status: 502 })
          }
          let nextUrl
          try {
            nextUrl = new URL(location, parsed.url).toString()
          } catch {
            throw new SmartNetworkError('E_INVALID_REDIRECT', `服务器返回了无法解析的重定向地址：${location.slice(0, 200)}`, { status: 502 })
          }
          redirects.push({ status: response.status, from: parsed.host, to: new URL(nextUrl).host })
          current = { url: nextUrl, host: new URL(nextUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase() }
          continue
        }
        let body
        try {
          body = await readLimitedBody(response, this.config.maxResponseBytes)
        } catch (error) {
          if (controller.signal.aborted) {
            if (timedOut) throw new SmartNetworkError('E_FETCH_TIMEOUT', `读取响应超过 ${this.config.fetchTimeoutMs} ms 超时`, { status: 504, cause: error })
            throw abortError(signal)
          }
          throw new SmartNetworkError('E_RESPONSE_READ_FAILED', `读取 ${parsed.host} 的响应失败：${errorMessage(error)}`, { status: 502, cause: error })
        }
        const bounded = boundChars(body.text, this.config.maxResponseChars)
        const durationMs = Date.now() - startedAt
        const contentLength = Number.parseInt(body.upstreamContentLength ?? '', 10)
        return {
          request: {
            method: 'GET',
            url: parsed.url,
            host: parsed.host,
            originalOrigin,
          },
          http: {
            status: response.status,
            statusText: response.statusText ?? '',
            contentType: response.headers.get('content-type') ?? '',
            upstreamContentLength: Number.isFinite(contentLength) ? contentLength : null,
          },
          body: {
            text: body.binary ? '' : bounded.text,
            preview: body.binary ? '' : bounded.text.slice(0, 800),
            binary: body.binary,
            bytesRead: body.bytesRead,
            totalChars: body.binary ? 0 : bounded.totalChars,
            truncated: body.truncated || bounded.truncated,
          },
          redirects,
          durationMs,
          finalUrl: parsed.url,
          finalHost: parsed.host,
        }
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  _payloadFromFetch(plan, fetched) {
    return {
      route: plan.route,
      needId: plan.needId,
      needLabel: plan.needLabel,
      matchedRule: plan.matchedRule,
      matchedBy: plan.matchedBy,
      reason: plan.reason,
      explanation: plan.explanation,
      ...fetched,
      observedAt: new Date().toISOString(),
    }
  }

  async fetch(input, signal) {
    if (this.disposed) throw new SmartNetworkError('E_DISPOSED', '智能网络插件正在卸载')
    if (signal?.aborted) throw abortError(signal)
    const request = isObject(input) ? input : {}
    const rawUrl = request.url ?? request.target
    if (!nonEmptyString(rawUrl)) throw new SmartNetworkError('E_URL_REQUIRED', 'fetch 需要 url', { status: 400 })
    const urlShape = this._validateUrlShape(rawUrl.trim())
    const plan = this.plan({ need: request.need ?? 'auto', target: urlShape.url })
    if (isLocalHostname(plan.target.host) || isNonPublicIp(plan.target.host)) {
      throw new SmartNetworkError('E_LOCAL_FETCH_BLOCKED', '本地、内网或私有地址始终直连，智能网络只代取公网目标', { status: 400 })
    }
    this._assertAllowedPort(plan.target.url)
    await this._ensurePublicTarget(plan.target.host, signal)
    if (plan.route === 'direct') {
      const before = await this._safeState()
      const fetched = await this._fetchFollowing(plan, signal)
      const payload = this._payloadFromFetch(plan, fetched)
      let warning
      if (before.state === 'connected' || ACTIVE_STATES.has(before.state)) {
        warning = '当前 VPN 已由其他程序连接，本次直连请求可能仍经过系统 VPN；本工具未改变其状态。'
      } else if (before.error && before.code !== 'E_PROVIDER_UNCONFIGURED') {
        warning = `无法读取当前 VPN 状态（${before.error}）；本次直连请求未使用 VPN，若系统 VPN 正在连接，流量可能仍受其影响。`
      }
      payload.vpn = {
        mode: before.state === 'connected' ? 'external' : 'none',
        leased: false,
        released: false,
        stateBefore: before.state,
        stateAfter: before.state,
        vpnIp: before.state === 'connected' ? await this._safeVpnIp() : null,
      }
      if (warning) payload.warning = warning
      payload.fetchAttempts = 1
      payload.summary = `${before.state === 'connected' ? '本地直连（系统 VPN 外部已连接）' : '本地直连'} · ${plan.explanation} · HTTP ${fetched.http.status} · ${fetched.durationMs} ms`
      return payload
    }
    return this._enqueue(() => this._fetchWithVpnLease(plan, signal))
  }

  _enqueue(task) {
    const run = this.vpnQueue.then(task, task)
    this.vpnQueue = run.catch(() => {})
    return run
  }

  async _fetchFollowingWithRetry(plan, signal) {
    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        return { fetched: await this._fetchFollowing(plan, signal), attempts: attempt }
      } catch (error) {
        const retry = attempt <= this.config.fetchRetries
          && !signal?.aborted
          && error instanceof SmartNetworkError
          && error.retryable === true
        if (!retry) {
          if (attempt > 1 && error instanceof SmartNetworkError) error.message = `${error.message}（已尝试 ${attempt} 次）`
          throw error
        }
        if (this.config.fetchRetryDelayMs > 0) await delay(this.config.fetchRetryDelayMs, signal)
      }
    }
  }

  async _fetchWithVpnLease(plan, signal) {
    if (signal?.aborted) throw abortError(signal)
    let lease
    try {
      lease = await this.leases.acquire({ targetHost: plan.target.host, signal })
    } catch (error) {
      if (error instanceof SmartNetworkError) throw error
      throw new SmartNetworkError('E_VPN_CONNECT_FAILED', `无法建立 VPN 临时通道：${errorMessage(error)}`, { status: 503, cause: error })
    }
    let fetched = null
    let fetchError = null
    let fetchAttempts = 1
    let release = { ok: true, stateAfter: lease.stateAfter, released: false }
    let shared = false
    try {
      const outcome = await this._fetchFollowingWithRetry(plan, signal)
      fetched = outcome.fetched
      fetchAttempts = outcome.attempts
    } catch (error) {
      fetchError = error
    } finally {
      if (lease.leased) {
        release = await this.leases.release(lease.token)
        shared = release.stillHeld === true
      }
    }
    const autoReleased = lease.leased ? Boolean(release.ok && !shared) : false
    const releaseWarning = lease.leased && !release.ok && !shared
      ? `当前 VPN 自动断开未确认：${release.error}。看门狗仍在重试；请保持 VPN 服务运行并稍后检查状态。`
      : null
    const sharedWarning = shared
      ? '当前 VPN 租约仍由其他活动连接共享，本请求未触发断开；所有连接结束后会自动释放。'
      : null
    if (fetchError) {
      const suffix = releaseWarning || sharedWarning
      if (suffix) {
        if (fetchError instanceof SmartNetworkError) fetchError.message = `${fetchError.message}；${suffix}`
        else fetchError = new SmartNetworkError('E_FETCH_FAILED', `${errorMessage(fetchError)}；${suffix}`, { cause: fetchError })
      }
      throw fetchError
    }
    const payload = this._payloadFromFetch(plan, fetched)
    payload.fetchAttempts = fetchAttempts
    payload.vpn = {
      mode: lease.mode,
      leased: lease.leased,
      released: autoReleased,
      stateBefore: lease.stateBefore,
      stateAfter: lease.leased ? (release.stateAfter ?? null) : lease.stateAfter,
      vpnIp: lease.vpnIp ?? null,
    }
    if (releaseWarning) payload.warning = releaseWarning
    else if (sharedWarning) payload.warning = sharedWarning
    else if (!lease.leased) payload.warning = '当前 VPN 已由其他程序连接；本次使用现有系统 VPN，本工具未连接也未断开它。'
    const leaseText = lease.leased
      ? (shared ? '临时通道仍由其他连接共享' : release.ok ? '临时通道已完成并自动断开' : '临时通道已执行，自动断开待确认')
      : '沿用外部已连接的 VPN，未改变其状态'
    const attemptText = fetchAttempts > 1 ? ` · 第 ${fetchAttempts} 次尝试成功` : ''
    payload.summary = `国际通道 · ${plan.explanation} · HTTP ${fetched.http.status} · ${fetched.durationMs} ms${attemptText} · ${leaseText}`
    return payload
  }

  async recoverStaleLease() {
    return this.leases.recoverStaleLease()
  }

  async dispose() {
    this.disposed = true
    await this.leases.dispose()
  }
}
