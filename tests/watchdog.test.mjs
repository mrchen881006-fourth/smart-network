import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const watchdogPath = fileURLToPath(new URL('../watchdog.mjs', import.meta.url))

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sn-watch-'))
  const stateFile = join(dir, 'state.json')
  const disconnectCountFile = join(dir, 'disconnects.txt')
  const fakeCli = join(dir, 'fake-cli.mjs')
  const providerFile = join(dir, 'provider.json')
  writeFileSync(fakeCli, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    'const stateFile = process.argv[2]',
    'const countFile = process.argv[3]',
    "const command = process.argv[4] || ''",
    "if (command === 'status') {",
    "  console.log(JSON.parse(readFileSync(stateFile, 'utf8')).state)",
    "} else if (command === 'ip') {",
    "  const state = JSON.parse(readFileSync(stateFile, 'utf8')).state",
    "  console.log(state === 'connected' ? '10.88.0.2' : 'Unknown')",
    "} else if (command === 'disconnect') {",
    "  appendFileSync(countFile, 'disconnect\\n')",
    "  writeFileSync(stateFile, JSON.stringify({ state: 'disconnected' }))",
    "  console.log('disconnected')",
    "} else if (command === 'connect') {",
    "  writeFileSync(stateFile, JSON.stringify({ state: 'connected' }))",
    "  console.log('connected')",
    '} else {',
    '  process.exitCode = 2',
    '}',
  ].join('\n'))
  writeFileSync(providerFile, JSON.stringify({
    schema: 'smart-network.provider/1',
    type: 'command',
    name: 'fake-vpn',
    command: process.execPath,
    commands: {
      status: [fakeCli, stateFile, disconnectCountFile, 'status'],
      connect: [fakeCli, stateFile, disconnectCountFile, 'connect'],
      disconnect: [fakeCli, stateFile, disconnectCountFile, 'disconnect'],
      ip: [fakeCli, stateFile, disconnectCountFile, 'ip'],
    },
    states: {
      connected: ['connected'],
      disconnected: ['disconnected'],
      connecting: ['connecting'],
      disconnecting: ['disconnecting'],
    },
    pollMs: 50,
    disconnectTimeoutMs: 1500,
  }, null, 2))
  writeFileSync(stateFile, JSON.stringify({ state: 'connected' }))
  return {
    dir,
    stateFile,
    disconnectCountFile,
    providerFile,
    leaseFile: join(dir, 'lease.json'),
    setState(state) { writeFileSync(stateFile, JSON.stringify({ state })) },
    state() { return JSON.parse(readFileSync(stateFile, 'utf8')).state },
    disconnects() { return existsSync(disconnectCountFile) ? readFileSync(disconnectCountFile, 'utf8').trim().split('\n').filter(Boolean).length : 0 },
    cleanup() { rmSync(dir, { recursive: true, force: true }) },
  }
}

function startWatchdog(fixture, { withProvider = true } = {}) {
  const args = [
    watchdogPath,
    '--lease', fixture.leaseFile,
    ...(withProvider ? ['--provider', fixture.providerFile] : []),
    '--disconnect-timeout', '2000',
    '--poll', '100',
  ]
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`watchdog timed out; output: ${output}`))
    }, 12000)
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, output }) })
  })
  return { child, done }
}

function writeLease(path, lease) {
  writeFileSync(path, JSON.stringify(lease))
}

test('watchdog disconnects an expired owned lease and exits', async (t) => {
  const fixture = createFixture()
  t.after(fixture.cleanup)
  writeLease(fixture.leaseFile, {
    id: 'owned-expired',
    owner: 'smart-network',
    owned: true,
    pid: 999999,
    expiresAt: Date.now() - 1,
  })
  const { done } = startWatchdog(fixture)
  const result = await done
  assert.equal(result.code, 0, result.output)
  assert.equal(fixture.state(), 'disconnected')
  assert.equal(fixture.disconnects(), 1)
  assert.equal(existsSync(fixture.leaseFile), false)
  const log = readFileSync(`${fixture.leaseFile}.watchdog.log`, 'utf8')
  assert.match(log, /released by watchdog/)
})

test('watchdog leaves foreign leases and external VPN state untouched', async (t) => {
  const fixture = createFixture()
  t.after(fixture.cleanup)
  writeLease(fixture.leaseFile, {
    id: 'foreign-token',
    owner: 'another-program',
    owned: false,
    expiresAt: Date.now() - 1,
  })
  const { done } = startWatchdog(fixture)
  const result = await done
  assert.equal(result.code, 0, result.output)
  assert.equal(fixture.state(), 'connected')
  assert.equal(fixture.disconnects(), 0)
  assert.equal(existsSync(fixture.leaseFile), true)
})

test('watchdog waits for a live lease and exits when the owner removes it', async (t) => {
  const fixture = createFixture()
  t.after(fixture.cleanup)
  writeLease(fixture.leaseFile, {
    id: 'live-token',
    owner: 'smart-network',
    owned: true,
    expiresAt: Date.now() + 60000,
  })
  const { done } = startWatchdog(fixture)
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(fixture.state(), 'connected')
  assert.equal(fixture.disconnects(), 0)
  unlinkSync(fixture.leaseFile)
  const result = await done
  assert.equal(result.code, 0, result.output)
  assert.equal(fixture.state(), 'connected')
  assert.equal(fixture.disconnects(), 0)
})

test('watchdog without a lease or provider path exits with usage error and touches nothing', async (t) => {
  const fixture = createFixture()
  t.after(fixture.cleanup)
  const { done } = startWatchdog(fixture, { withProvider: false })
  const result = await done
  assert.equal(result.code, 2, result.output)
  assert.equal(fixture.state(), 'connected')
  assert.equal(fixture.disconnects(), 0)
})
