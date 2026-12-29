import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runCli } from '../cli.js'

async function invoke(args, env = {}) {
  let out = ''
  let err = ''
  const code = await runCli(args, {
    env,
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  return { code, out, err }
}

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'sn-doctor-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

function createFakeCommandProvider(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sn-doctor-vpn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json')
  const logFile = join(dir, 'calls.log')
  const script = join(dir, 'fake-vpn.mjs')
  const providerFile = join(dir, 'provider.json')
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
    name: 'doctor-fake-vpn',
    command: process.execPath,
    commands: {
      status: [script, stateFile, logFile, 'status'],
      connect: [script, stateFile, logFile, 'connect'],
      disconnect: [script, stateFile, logFile, 'disconnect'],
      ip: [script, stateFile, logFile, 'ip'],
    },
    states: { connected: ['connected'], disconnected: ['disconnected'] },
    pollMs: 30,
  }, null, 2))
  return {
    providerFile,
    stateFile,
    logFile,
    setState(state) { writeFileSync(stateFile, JSON.stringify({ state })) },
    calls() {
      return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []
    },
  }
}

test('doctor without a provider succeeds with a warning and gives configuration guidance', async (t) => {
  const home = tempHome(t)
  const env = { SMART_NETWORK_HOME: home }
  const json = await invoke(['doctor', '--json'], env)
  assert.equal(json.code, 0, json.err)
  assert.equal(json.err, '')
  const payload = JSON.parse(json.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.command, 'doctor')
  assert.equal(payload.summary.fail, 0)
  assert.ok(payload.summary.warn >= 1)
  assert.equal(payload.status.mode, 'unconfigured')
  const ids = payload.checks.map((check) => check.id)
  for (const id of ['runtime', 'policy', 'provider', 'stateDir', 'lease', 'watchdog', 'safety']) {
    assert.ok(ids.includes(id), `doctor should include check ${id}`)
  }
  const providerCheck = payload.checks.find((check) => check.id === 'provider')
  assert.equal(providerCheck.status, 'warn')
  assert.match(providerCheck.message, /未配置 VPN provider/)
  assert.match(providerCheck.message, /provider set --file/)
  assert.equal(payload.checks.find((check) => check.id === 'stateDir').status, 'pass')
  assert.equal(payload.checks.find((check) => check.id === 'lease').status, 'pass')
  assert.equal(payload.checks.find((check) => check.id === 'watchdog').status, 'pass')
  assert.equal(payload.checks.find((check) => check.id === 'policy').status, 'pass')
  assert.equal(existsSync(join(home, 'provider.json')), false, 'doctor must not create a provider config')
  assert.equal(existsSync(join(home, 'runtime')), true, 'doctor may create the state directory for its probe')

  const human = await invoke(['doctor'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /智能网络诊断/)
  assert.match(human.out, /\[WARN\] provider/)
  assert.match(human.out, /未配置 VPN provider/)
  assert.match(human.out, /汇总：通过 \d+ · 警告 \d+ · 失败 0/)
  assert.equal(human.err, '')
})

test('doctor reports a configured command provider as healthy and never connects or disconnects', async (t) => {
  const fake = createFakeCommandProvider(t)
  const home = tempHome(t)
  const env = { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: fake.providerFile }
  const json = await invoke(['doctor', '--json'], env)
  assert.equal(json.code, 0, json.err)
  const payload = JSON.parse(json.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.summary.fail, 0)
  assert.equal(payload.status.mode, 'idle')
  const providerCheck = payload.checks.find((check) => check.id === 'provider')
  assert.equal(providerCheck.status, 'pass')
  assert.match(providerCheck.message, /doctor-fake-vpn/)
  assert.match(providerCheck.message, /当前状态 disconnected/)
  assert.equal(fake.calls().includes('connect'), false)
  assert.equal(fake.calls().includes('disconnect'), false)
  assert.equal(existsSync(join(home, 'runtime', 'lease.json')), false)

  fake.setState('connected')
  const connected = await invoke(['doctor', '--json'], env)
  assert.equal(connected.code, 0, connected.err)
  const connectedPayload = JSON.parse(connected.out)
  assert.equal(connectedPayload.status.mode, 'external')
  assert.match(connectedPayload.checks.find((check) => check.id === 'provider').message, /当前状态 connected/)
  assert.equal(fake.calls().includes('connect'), false)
  assert.equal(fake.calls().includes('disconnect'), false)
})

test('doctor warns about a leftover owned lease without disconnecting it', async (t) => {
  const fake = createFakeCommandProvider(t)
  fake.setState('connected')
  const home = tempHome(t)
  const env = { SMART_NETWORK_HOME: home, SMART_NETWORK_PROVIDER: fake.providerFile }
  const runtime = join(home, 'runtime')
  mkdirSync(runtime, { recursive: true })
  const leasePath = join(runtime, 'lease.json')
  writeFileSync(leasePath, JSON.stringify({ id: 'stale-lease', owner: 'smart-network', owned: true, expiresAt: Date.now() - 1 }))

  const json = await invoke(['doctor', '--json'], env)
  assert.equal(json.code, 0, json.err)
  const payload = JSON.parse(json.out)
  assert.equal(payload.ok, true)
  const leaseCheck = payload.checks.find((check) => check.id === 'lease')
  assert.equal(leaseCheck.status, 'warn')
  assert.match(leaseCheck.message, /发现未清理的自有租约文件/)
  assert.equal(existsSync(leasePath), true, 'doctor must not claim or delete the lease')
  assert.equal(fake.calls().includes('disconnect'), false)
  assert.equal(fake.stateFile ? JSON.parse(readFileSync(fake.stateFile, 'utf8')).state : null, 'connected')

  const human = await invoke(['doctor'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /\[WARN\] lease/)
  assert.match(human.out, /发现未清理的自有租约文件/)
})

test('doctor fails with exit 1 for an invalid provider config and still reports other checks', async (t) => {
  const home = tempHome(t)
  const env = { SMART_NETWORK_HOME: home }
  writeFileSync(join(home, 'provider.json'), JSON.stringify({
    schema: 'smart-network.provider/1',
    type: 'command',
    command: 'myvpnctl',
    commands: {},
    states: {},
  }))
  const json = await invoke(['doctor', '--json'], env)
  assert.equal(json.code, 1)
  assert.equal(json.err, '')
  const payload = JSON.parse(json.out)
  assert.equal(payload.ok, false)
  assert.equal(payload.summary.fail, 1)
  assert.equal(payload.status.mode, 'degraded')
  const providerCheck = payload.checks.find((check) => check.id === 'provider')
  assert.equal(providerCheck.status, 'fail')
  assert.match(providerCheck.message, /VPN provider 不可用/)
  assert.equal(payload.checks.find((check) => check.id === 'stateDir').status, 'pass')
})

test('status distinguishes unconfigured from degraded, exits 0 for both and prints guidance', async (t) => {
  const home = tempHome(t)
  const env = { SMART_NETWORK_HOME: home }

  const unconfiguredJson = await invoke(['status', '--json'], env)
  assert.equal(unconfiguredJson.code, 0, unconfiguredJson.err)
  let payload = JSON.parse(unconfiguredJson.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.status.mode, 'unconfigured')
  assert.equal(payload.status.vpnState, null)
  assert.equal(payload.status.vpnError, null)
  assert.equal(payload.status.provider.configured, false)
  assert.match(payload.status.provider.hint, /provider set --file/)
  const unconfiguredHuman = await invoke(['status'], env)
  assert.equal(unconfiguredHuman.code, 0, unconfiguredHuman.err)
  assert.match(unconfiguredHuman.out, /未配置 VPN provider/)
  assert.match(unconfiguredHuman.out, /配置指引：/)
  assert.match(unconfiguredHuman.out, /provider set --file/)
  assert.match(unconfiguredHuman.out, /当前 VPN 状态：—/)

  const missingPath = join(home, 'does-not-exist.json')
  const degradedJson = await invoke(['status', '--json', '--provider', missingPath], env)
  assert.equal(degradedJson.code, 0, degradedJson.err)
  payload = JSON.parse(degradedJson.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.status.mode, 'degraded')
  assert.equal(payload.status.provider.configured, false)
  assert.match(payload.status.vpnError, /找不到 provider 配置文件/)
  const degradedHuman = await invoke(['status', '--provider', missingPath], env)
  assert.equal(degradedHuman.code, 0, degradedHuman.err)
  assert.match(degradedHuman.out, /VPN 状态不可用/)
  assert.match(degradedHuman.out, /当前 VPN 错误：/)
  assert.match(degradedHuman.out, /配置指引：/)
  assert.match(degradedHuman.out, /找不到 provider 配置文件/)

  // An inline invalid provider config triggers degraded mode too, never a crash.
  const invalidHome = tempHome(t)
  writeFileSync(join(invalidHome, 'provider.json'), '{oops')
  const invalid = await invoke(['status', '--json'], { SMART_NETWORK_HOME: invalidHome })
  assert.equal(invalid.code, 0, invalid.err)
  payload = JSON.parse(invalid.out)
  assert.equal(payload.status.mode, 'degraded')
  assert.match(payload.status.vpnError, /不是合法 JSON/)
  assert.match(payload.status.provider.hint, /provider set --file/)
})
