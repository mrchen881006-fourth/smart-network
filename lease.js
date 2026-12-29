/**
 * VPN lease manager.
 *
 * One lease represents "this process opened the VPN and must close it later".
 * It is shared by all callers in the process: the one-shot fetch engine takes
 * one reference per request, while the local proxy takes one reference per
 * active connection/tunnel. The VPN is disconnected only when the reference
 * count reaches zero AND the lease belongs to this process. An already
 * connected external VPN yields `{leased:false, mode:"external"}` and is never
 * disconnected or reconnected.
 *
 * A lease file with a heartbeat deadline and a detached watchdog process are
 * the crash failsafe: if the process dies, the watchdog disconnects after the
 * lease expires. Every operation is serialized so two callers can never race
 * connect/disconnect.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SmartNetworkError, errorMessage } from './errors.js'
import { KNOWN_STATES } from './providers/shared.js'

const ACTIVE_STATES = new Set(['connecting', 'disconnecting'])

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new SmartNetworkError('E_ABORTED', typeof reason === 'string' ? reason : 'request aborted')
}

export class LeaseManager {
  constructor(options = {}) {
    this.config = options.config
    this.resolveProvider = options.resolveProvider
    this.env = options.env ?? process.env
    this.watchdogPath = options.watchdogPath ?? fileURLToPath(new URL('./watchdog.mjs', import.meta.url))
    this.spawnWatchdog = options.spawnWatchdog ?? ((leasePath) => this._defaultSpawnWatchdog(leasePath))
    this.leasePath = join(this.config.stateDir, 'lease.json')
    this.watchdogProviderPath = join(this.config.stateDir, 'watchdog-provider.json')
    this.activeLease = null
    this.heartbeatTimer = null
    this.releaseFailure = null
    this.queue = Promise.resolve()
    this.disposed = false
  }

  _enqueue(task) {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => {})
    return run
  }

  async _readState(provider) {
    try {
      const raw = await provider.getState()
      const state = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (!KNOWN_STATES.has(state)) {
        return { state: null, error: `无法识别的 VPN 状态：${String(raw).slice(0, 80) || '(空)'}` }
      }
      return { state, error: null }
    } catch (error) {
      return { state: null, error: errorMessage(error) }
    }
  }

  async _safeIp(provider) {
    try {
      const value = await provider.getIp?.()
      if (value === null || value === undefined) return null
      const text = String(value).trim()
      if (!text || /^unknown$/i.test(text)) return null
      return text
    } catch {
      return null
    }
  }

  async _waitForIdle(provider, initialState, signal) {
    const deadline = Date.now() + this.config.connectTimeoutMs
    let state = initialState
    if (state === 'unknown') {
      throw new SmartNetworkError('E_VPN_STATUS', '当前 VPN 状态无法识别（unknown），未发起连接', { status: 503 })
    }
    while (ACTIVE_STATES.has(state) && Date.now() < deadline) {
      await delay(this.config.pollMs, signal)
      const next = await this._readState(provider)
      if (next.error) throw new SmartNetworkError('E_VPN_STATUS', `无法读取当前 VPN 状态：${next.error}`, { status: 503 })
      state = next.state
      if (state === 'connected') return { mode: 'external', state }
      if (state === 'disconnected') return { mode: 'owned', state }
      if (state === 'unknown') {
        throw new SmartNetworkError('E_VPN_STATUS', '当前 VPN 状态无法识别（unknown），未发起连接', { status: 503 })
      }
    }
    throw new SmartNetworkError('E_VPN_BUSY', `当前 VPN 正处于其他操作状态（${state ?? '未知'}），未发起连接`, { status: 503 })
  }

  /** Acquire one reference to a VPN lease. */
  acquire(options = {}) {
    return this._enqueue(() => this._acquire(options))
  }

  async _acquire({ targetHost = null, signal } = {}) {
    if (signal?.aborted) throw abortError(signal)
    if (this.disposed) throw new SmartNetworkError('E_DISPOSED', '智能网络正在卸载')
    const resolved = await this.resolveProvider()
    const provider = resolved.provider

    if (this.activeLease) {
      this.activeLease.refCount = (this.activeLease.refCount ?? 1) + 1
      try {
        this._writeLease(this.activeLease)
      } catch {
        // The in-memory reference count is authoritative; the file is refreshed on the next heartbeat.
      }
      return {
        leased: true,
        mode: 'leased',
        stateBefore: this.activeLease.stateBefore ?? 'disconnected',
        stateAfter: 'connected',
        vpnIp: this.activeLease.vpnIp ?? null,
        token: this.activeLease.id,
        joined: true,
        provider,
      }
    }

    const initial = await this._readState(provider)
    if (initial.error) {
      throw new SmartNetworkError('E_VPN_STATUS', `无法读取当前 VPN 状态：${initial.error}`, { status: 503 })
    }
    if (initial.state === 'connected') {
      return {
        leased: false,
        mode: 'external',
        stateBefore: 'connected',
        stateAfter: 'connected',
        vpnIp: await this._safeIp(provider),
        token: null,
        provider,
      }
    }
    if (initial.state !== 'disconnected') {
      const waited = await this._waitForIdle(provider, initial.state, signal)
      if (waited.mode === 'external') {
        return {
          leased: false,
          mode: 'external',
          stateBefore: 'connected',
          stateAfter: 'connected',
          vpnIp: await this._safeIp(provider),
          token: null,
          provider,
        }
      }
    }

    const lease = {
      id: randomUUID(),
      owner: 'smart-network',
      pid: process.pid,
      owned: true,
      targetHost,
      refCount: 1,
      stateBefore: 'disconnected',
      createdAt: Date.now(),
      startedAt: Date.now(),
      expiresAt: Date.now() + this.config.leaseMs,
    }
    this.activeLease = lease
    try {
      this._ensureStateDir()
      this._writeLease(lease)
      if (this.config.watchdog && resolved.config) {
        this._writeWatchdogProvider(resolved.config)
        try {
          this.spawnWatchdog(this.leasePath)
        } catch {
          // The in-process finally still releases; the watchdog is defense in depth.
        }
      }
      this._startHeartbeat(lease)
    } catch (error) {
      this.activeLease = null
      this._stopHeartbeat()
      this._removeLeaseFileIfOwned(lease.id)
      throw new SmartNetworkError('E_LEASE_WRITE', `无法创建 VPN 租约文件：${errorMessage(error)}`, { status: 500, cause: error })
    }

    try {
      await provider.connect()
      const connected = await this._readState(provider)
      if (connected.error || connected.state !== 'connected') {
        throw new SmartNetworkError(
          'E_VPN_CONNECT_FAILED',
          `当前 VPN 未进入 connected 状态${connected.error ? `：${connected.error}` : `（当前 ${connected.state ?? '未知'}）`}`,
        )
      }
      // Some providers report connected before the tunnel/routes are usable.
      // Wait briefly, then re-check that the leased tunnel is still up.
      if (this.config.postConnectSettleMs > 0) {
        await delay(this.config.postConnectSettleMs, signal)
        const settled = await this._readState(provider)
        if (settled.error || settled.state !== 'connected') {
          throw new SmartNetworkError(
            'E_VPN_CONNECT_FAILED',
            `当前 VPN 在连接后稳定等待 ${this.config.postConnectSettleMs} ms 后未保持 connected 状态${settled.error ? `：${settled.error}` : `（当前 ${settled.state ?? '未知'}）`}`,
          )
        }
      }
      lease.vpnIp = await this._safeIp(provider)
      return {
        leased: true,
        mode: 'leased',
        stateBefore: 'disconnected',
        stateAfter: 'connected',
        vpnIp: lease.vpnIp,
        token: lease.id,
        lease,
        provider,
      }
    } catch (error) {
      const cleanup = await this._releaseInternal(lease, provider)
      const tail = cleanup.ok ? '；已确保 VPN 断开' : `；自动断开未确认，看门狗会重试：${cleanup.error}`
      if (error instanceof SmartNetworkError) {
        error.message = `${error.message}${tail}`
        throw error
      }
      throw new SmartNetworkError('E_VPN_CONNECT_FAILED', `无法建立 VPN 临时通道：${errorMessage(error)}${tail}`, {
        status: 503,
        cause: error,
      })
    }
  }

  /** Release one reference. The VPN is disconnected when the last one is gone. */
  release(token) {
    if (!token) return Promise.resolve({ ok: true, released: false, stateAfter: null })
    return this._enqueue(() => this._releaseByToken(token))
  }

  async _releaseByToken(token) {
    const lease = this.activeLease
    if (!lease || lease.id !== token) {
      return { ok: true, released: false, stateAfter: null, alreadyReleased: true }
    }
    lease.refCount = Math.max(0, (lease.refCount ?? 1) - 1)
    if (lease.refCount > 0) {
      try {
        this._writeLease(lease)
      } catch {
        // The in-memory reference count is authoritative; the file is refreshed on the next heartbeat.
      }
      return { ok: true, released: false, stateAfter: 'connected', stillHeld: true, refCount: lease.refCount }
    }
    let resolved
    try {
      resolved = await this.resolveProvider()
    } catch (error) {
      return this._failRelease(lease, `无法加载 VPN provider：${errorMessage(error)}`)
    }
    return this._releaseInternal(lease, resolved.provider)
  }

  _failRelease(lease, message) {
    this._stopHeartbeat()
    if (this.activeLease?.id === lease.id) this.activeLease = null
    lease.released = false
    lease.endedAt = Date.now()
    this.releaseFailure = { at: Date.now(), message }
    return { ok: false, released: false, stateAfter: null, error: message }
  }

  async _releaseInternal(lease, provider) {
    this._stopHeartbeat()
    let error = null
    try {
      await provider.disconnect()
    } catch (caught) {
      error = caught
    }
    let stateAfter = null
    const after = await this._readState(provider)
    if (!after.error) stateAfter = after.state
    const ok = stateAfter === 'disconnected'
    if (this.activeLease?.id === lease.id) this.activeLease = null
    lease.released = ok
    lease.endedAt = Date.now()
    lease.stateAfter = stateAfter
    if (ok) {
      this.releaseFailure = null
      this._removeLeaseFileIfOwned(lease.id)
      return { ok: true, stateAfter, released: true }
    }
    const message = error ? errorMessage(error) : `断开后状态仍为 ${stateAfter ?? '未知'}`
    this.releaseFailure = { at: Date.now(), message }
    return { ok: false, stateAfter, released: false, error: message }
  }

  /** Force-release the active lease regardless of its reference count (shutdown only). */
  releaseAll() {
    return this._enqueue(async () => {
      const lease = this.activeLease
      if (!lease) return { ok: true, released: false, stateAfter: null }
      let resolved
      try {
        resolved = await this.resolveProvider()
      } catch (error) {
        return this._failRelease(lease, `无法加载 VPN provider：${errorMessage(error)}`)
      }
      lease.refCount = 1
      return this._releaseInternal(lease, resolved.provider)
    })
  }

  _ensureStateDir() {
    mkdirSync(this.config.stateDir, { recursive: true })
  }

  _writeLease(lease) {
    this._ensureStateDir()
    const payload = JSON.stringify(lease)
    const temp = `${this.leasePath}.${process.pid}.tmp`
    try {
      writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, this.leasePath)
    } catch {
      writeFileSync(this.leasePath, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        unlinkSync(temp)
      } catch {
        // Temp cleanup is best-effort.
      }
    }
  }

  _writeWatchdogProvider(providerConfig) {
    this._ensureStateDir()
    writeFileSync(this.watchdogProviderPath, `${JSON.stringify(providerConfig, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  _removeLeaseFileIfOwned(token) {
    try {
      const current = JSON.parse(readFileSync(this.leasePath, 'utf8'))
      if (current?.id !== token) return
    } catch {
      // If the file is missing or unreadable after a confirmed disconnect,
      // removing it is safe and lets the watchdog exit.
    }
    try {
      unlinkSync(this.leasePath)
    } catch {
      // Already removed by the watchdog.
    }
  }

  _startHeartbeat(lease) {
    this._stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.activeLease?.id !== lease.id) return
      lease.expiresAt = Date.now() + this.config.leaseMs
      try {
        this._writeLease(lease)
      } catch {
        // The last successfully written expiry still bounds the watchdog.
      }
    }, this.config.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  _defaultSpawnWatchdog(leasePath) {
    if (!this.config.watchdog) return null
    const child = spawn(
      process.execPath,
      [
        this.watchdogPath,
        '--lease', leasePath,
        '--provider', this.watchdogProviderPath,
        '--disconnect-timeout', String(this.config.disconnectTimeoutMs),
        '--poll', String(Math.min(1000, this.config.pollMs)),
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
    )
    child.on('error', () => {})
    child.unref()
    return child
  }

  async recoverStaleLease() {
    let raw
    try {
      raw = readFileSync(this.leasePath, 'utf8')
    } catch {
      return { recovered: false }
    }
    let lease
    try {
      lease = JSON.parse(raw)
    } catch {
      return { recovered: false, error: 'lease file is not valid JSON' }
    }
    if (!lease || lease.owner !== 'smart-network' || lease.owned !== true || typeof lease.id !== 'string') {
      return { recovered: false }
    }
    if (this.activeLease?.id === lease.id) {
      return { recovered: false, error: 'lease is active in this process' }
    }
    let resolved
    try {
      resolved = await this.resolveProvider()
    } catch (error) {
      return { recovered: false, error: errorMessage(error) }
    }
    try {
      await resolved.provider.disconnect()
      const after = await this._readState(resolved.provider)
      if (after.error) return { recovered: false, error: after.error }
      if (after.state !== 'disconnected') {
        return { recovered: false, error: `断开后状态仍为 ${after.state ?? '未知'}` }
      }
      this._removeLeaseFileIfOwned(lease.id)
      this.releaseFailure = null
      return { recovered: true, leaseId: lease.id }
    } catch (error) {
      return { recovered: false, error: errorMessage(error) }
    }
  }

  async dispose() {
    this.disposed = true
    const lease = this.activeLease
    if (!lease) {
      this._stopHeartbeat()
      return
    }
    try {
      let resolved
      try {
        resolved = await this.resolveProvider()
      } catch (error) {
        this._failRelease(lease, `无法加载 VPN provider：${errorMessage(error)}`)
        return
      }
      lease.refCount = 1
      await this._releaseInternal(lease, resolved.provider)
    } catch {
      // The detached watchdog remains responsible if release cannot complete.
    }
  }
}
