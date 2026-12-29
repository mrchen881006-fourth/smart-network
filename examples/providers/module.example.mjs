/**
 * Example "module" provider for smart-network.
 *
 * This is a STATE-FILE DEMO, not a real VPN: connect() writes "connected" to a
 * local JSON file and getIp() returns a documentation-only IP address
 * (198.51.100.10, RFC 5737). It never creates a tunnel and never touches
 * system networking. Use it to try the CLI, proxy and PAC end to end without a
 * real VPN, and as a template for wrapping a VPN that has no usable CLI/API.
 *
 * Contract: export createProvider(config, helpers) returning
 *   { getState(), connect(), disconnect(), getIp?() }
 * States must be one of: connected | disconnected | connecting | disconnecting.
 * connect()/disconnect() must resolve only once the state has been reached.
 *
 * helpers: { env, fetch, sleep, log }
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

export function createProvider(config, helpers = {}) {
  const options = config.options ?? {}
  const defaultState = join(homedir(), '.myvpn-demo-state.json')
  const stateFile = typeof options.stateFile === 'string' && options.stateFile.trim() !== ''
    ? expandHome(options.stateFile.trim())
    : defaultState
  const demoIp = typeof options.ip === 'string' && options.ip.trim() !== '' ? options.ip.trim() : '198.51.100.10'
  const latencyMs = Number.isInteger(options.latencyMs) && options.latencyMs >= 0 ? Math.min(options.latencyMs, 10000) : 20
  const log = typeof helpers.log === 'function' ? helpers.log : () => {}
  const sleep = typeof helpers.sleep === 'function' ? helpers.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  function readState() {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : { state: 'disconnected' }
    } catch {
      return { state: 'disconnected' }
    }
  }

  function writeState(next) {
    mkdirSync(dirname(stateFile), { recursive: true })
    const payload = JSON.stringify(next)
    const temp = `${stateFile}.${process.pid}.tmp`
    try {
      writeFileSync(temp, payload, 'utf8')
      renameSync(temp, stateFile)
    } catch {
      writeFileSync(stateFile, payload, 'utf8')
    }
  }

  return {
    async getState() {
      const state = String(readState().state ?? 'disconnected').toLowerCase()
      return ['connected', 'disconnected', 'connecting', 'disconnecting'].includes(state) ? state : 'disconnected'
    },
    async connect() {
      log(`demo connect -> ${stateFile}`)
      writeState({ state: 'connecting' })
      if (latencyMs > 0) await sleep(latencyMs)
      writeState({ state: 'connected', ip: demoIp })
    },
    async disconnect() {
      if (readState().state === 'disconnected') return
      log(`demo disconnect -> ${stateFile}`)
      writeState({ state: 'disconnecting' })
      if (latencyMs > 0) await sleep(latencyMs)
      writeState({ state: 'disconnected' })
    },
    async getIp() {
      const current = readState()
      return current.state === 'connected' ? (current.ip ?? demoIp) : null
    },
  }
}
