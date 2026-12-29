#!/usr/bin/env node
/**
 * Detached lease watchdog.
 *
 * It is started only after this process has opened a VPN connection through the
 * configured provider. If the process disappears or stops renewing its lease
 * beyond the deadline, the watchdog loads the same provider configuration and
 * disconnects it, so a crashed task cannot leave the machine stuck on the VPN.
 * Foreign leases (owner !== "smart-network" or owned !== true) are never
 * touched.
 */
import { appendFileSync, readFileSync, unlinkSync } from 'node:fs'
import { loadProviderConfigFile, createProvider } from './provider.js'

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback
}

const leasePath = argument('--lease')
const providerPath = argument('--provider')
const disconnectTimeoutMs = Number(argument('--disconnect-timeout', '15000'))
const rawPoll = Number(argument('--poll', '1000'))
const pollMs = Math.max(50, Number.isFinite(rawPoll) ? rawPoll : 1000)
const logPath = leasePath ? `${leasePath}.watchdog.log` : null
const startedAt = Date.now()
const giveUpAt = startedAt + Math.max(120000, disconnectTimeoutMs * 6)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function log(message) {
  if (!logPath) return
  try {
    appendFileSync(logPath, `${new Date().toISOString()} [watchdog ${process.pid}] ${message}\n`)
  } catch {
    // A logging failure must not stop the disconnect failsafe.
  }
}

function readLease() {
  try {
    const raw = readFileSync(leasePath, 'utf8')
    const lease = JSON.parse(raw)
    if (!lease || lease.owner !== 'smart-network' || typeof lease.id !== 'string') return { kind: 'foreign' }
    return { kind: 'lease', lease }
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'gone' }
    return { kind: 'transient' }
  }
}

function removeIfSame(token) {
  const current = readLease()
  if (current.kind === 'gone') return true
  if (current.kind === 'lease' && current.lease.id !== token) return false
  try {
    unlinkSync(leasePath)
    return true
  } catch {
    return false
  }
}

let provider = null
let providerConfig = null

async function getProvider() {
  if (provider) return provider
  if (!providerConfig) providerConfig = loadProviderConfigFile(providerPath)
  provider = await createProvider(providerConfig, { env: process.env })
  return provider
}

if (!leasePath || !providerPath) {
  process.exitCode = 2
} else {
  log('started')
  for (;;) {
    const current = readLease()
    if (current.kind === 'gone') {
      log('lease removed; exiting')
      break
    }
    if (current.kind === 'foreign') {
      log('lease is not owned by smart-network; exiting without disconnecting')
      break
    }
    if (current.kind === 'transient') {
      await sleep(pollMs)
      continue
    }
    const lease = current.lease
    if (lease.owned !== true || typeof lease.expiresAt !== 'number') {
      log('lease is not an owned lease; exiting without disconnecting')
      break
    }
    if (Date.now() <= lease.expiresAt) {
      await sleep(Math.min(pollMs, Math.max(50, lease.expiresAt - Date.now() + 50)))
      continue
    }
    if (Date.now() >= giveUpAt) {
      log(`gave up after repeated release failures for lease ${lease.id}`)
      process.exitCode = 1
      break
    }
    try {
      const currentProvider = await getProvider()
      const state = await currentProvider.getState()
      if (state === 'disconnected') {
        if (removeIfSame(lease.id)) {
          log(`lease ${lease.id} expired; VPN already disconnected; exiting`)
          break
        }
        await sleep(pollMs)
        continue
      }
      log(`lease ${lease.id} expired in state ${state}; disconnecting`)
      const timeoutMs = Math.max(1000, Number.isFinite(disconnectTimeoutMs) ? disconnectTimeoutMs : 15000)
      let timer = null
      const timed = Promise.race([
        currentProvider.disconnect(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`disconnect timed out after ${timeoutMs + 5000} ms`)), timeoutMs + 5000)
        }),
      ])
      try {
        await timed
      } finally {
        clearTimeout(timer)
      }
      const after = await currentProvider.getState()
      if (after !== 'disconnected') throw new Error(`state after disconnect is ${after}`)
      if (removeIfSame(lease.id)) {
        log(`lease ${lease.id} released by watchdog`)
        break
      }
      log(`lease ${lease.id} released, but another lease now owns the file; exiting`)
      break
    } catch (error) {
      log(`release attempt failed: ${error instanceof Error ? error.message : String(error)}`)
      provider = null
      await sleep(2000)
    }
  }
}
