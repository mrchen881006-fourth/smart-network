import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runCli } from '../cli.js'
import { SmartNetworkEngine, normalizeConfig } from '../engine.js'
import { loadPolicy } from '../policy.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const binPath = fileURLToPath(new URL('../bin/smart-network.mjs', import.meta.url))
const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]

function spawnCli(args, env = {}) {
  const result = spawnSync(process.execPath, [binPath, ...args], {
    cwd: packageRoot,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  })
  if (result.error) throw result.error
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function tempStateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sn-cli-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * Local fake VPN exposed through the generic "command" provider schema.
 * It only reads/writes a JSON state file; no real tunnel is ever touched.
 */
function createFakeVpnCli(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sn-cli-vpn-'))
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
    "else if (command === 'ip') console.log(read().state === 'connected' ? '10.88.0.2' : 'Unknown')",
    "else if (command === 'connect') { write('connected'); console.log('Connected') }",
    "else if (command === 'disconnect') { write('disconnected'); console.log('Disconnected') }",
    'else process.exitCode = 2',
  ].join('\n'))
  writeFileSync(providerFile, JSON.stringify({
    schema: 'smart-network.provider/1',
    type: 'command',
    name: 'fake-vpn',
    command: process.execPath,
    commands: {
      status: [script, stateFile, logFile, 'status'],
      connect: [script, stateFile, logFile, 'connect'],
      disconnect: [script, stateFile, logFile, 'disconnect'],
      ip: [script, stateFile, logFile, 'ip'],
    },
    states: {
      connected: ['connected'],
      disconnected: ['disconnected'],
      connecting: ['connecting'],
      disconnecting: ['disconnecting'],
    },
    pollMs: 50,
  }, null, 2))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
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

test('CLI --help and --version print Chinese usage and the package version', () => {
  const help = spawnCli(['--help'])
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /查表式智能网络独立 CLI/)
  for (const token of [
    'status', 'needs', 'plan <url>', 'fetch <url>', '--need <id>', '--json',
    'SMART_NETWORK_STATE_DIR', 'SMART_NETWORK_PROVIDER', 'provider', 'proxy', 'pac', 'doctor',
    '退出码', '安全边界', 'command', 'http', 'module', 'unconfigured',
  ]) {
    assert.ok(help.stdout.includes(token), `help should mention ${token}`)
  }
  const version = spawnCli(['--version'])
  assert.equal(version.code, 0, version.stderr)
  assert.equal(version.stdout.trim(), 'smart-network 1.0.0')
  const versionJson = spawnCli(['--version', '--json'])
  assert.equal(versionJson.code, 0, versionJson.stderr)
  assert.deepEqual(JSON.parse(versionJson.stdout), { ok: true, command: 'version', name: 'smart-network', version: '1.0.0' })
})

test('CLI needs lists the shared policy in JSON and Chinese text', () => {
  const asJson = spawnCli(['needs', '--json'])
  assert.equal(asJson.code, 0, asJson.stderr)
  const payload = JSON.parse(asJson.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.command, 'needs')
  assert.equal(payload.policyVersion, 1)
  assert.equal(payload.defaultRoute, 'direct')
  assert.equal(payload.needs.length, policy.needs.length)
  const github = payload.needs.find((need) => need.id === 'github')
  assert.equal(github.route, 'vpn')
  assert.ok(github.domains.includes('github.com'))
  assert.ok(payload.needs.find((need) => need.id === 'ip-check'))
  assert.equal(payload.needs.find((need) => need.id === 'custom').route, 'vpn')
  assert.equal(payload.needs.find((need) => need.id === 'local').route, 'direct')

  const human = spawnCli(['needs'])
  assert.equal(human.code, 0, human.stderr)
  assert.match(human.stdout, /路由表/)
  assert.ok(human.stdout.includes('GitHub / 开源代码'))
  assert.ok(human.stdout.includes('ip-check'))
})

test('CLI plan resolves international, domestic and mismatched targets without touching the network', () => {
  const github = spawnCli(['plan', 'https://api.github.com/zen', '--json'])
  assert.equal(github.code, 0, github.stderr)
  let payload = JSON.parse(github.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.plan.route, 'vpn')
  assert.equal(payload.plan.needId, 'github')
  assert.equal(payload.plan.matchedRule, 'github.com')

  const baidu = spawnCli(['plan', 'https://www.baidu.com/'])
  assert.equal(baidu.code, 0, baidu.stderr)
  assert.match(baidu.stdout, /本地直连/)
  assert.match(baidu.stdout, /仅查表/)
  assert.ok(baidu.stdout.includes('国内网站'))

  const mismatch = spawnCli(['plan', 'example.org', '--need', 'github', '--json'])
  assert.equal(mismatch.code, 0, mismatch.stderr)
  payload = JSON.parse(mismatch.stdout)
  assert.equal(payload.plan.route, 'direct')
  assert.equal(payload.plan.reason, 'target-outside-selected-need')
  assert.equal(payload.plan.target.url, 'https://example.org/')

  const local = spawnCli(['plan', 'http://127.0.0.1:8080/private', '--need', 'github', '--json'])
  assert.equal(local.code, 0, local.stderr)
  payload = JSON.parse(local.stdout)
  assert.equal(payload.plan.route, 'direct')
  assert.equal(payload.plan.reason, 'local-network-direct')
})

test('CLI status reads the configured command provider and reports idle/external modes without connecting or disconnecting', (t) => {
  const fake = createFakeVpnCli(t)
  const stateDir = tempStateDir(t)
  const env = { SMART_NETWORK_PROVIDER: fake.providerFile, SMART_NETWORK_STATE_DIR: stateDir }

  const idle = spawnCli(['status', '--json'], env)
  assert.equal(idle.code, 0, idle.stderr)
  let payload = JSON.parse(idle.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.command, 'status')
  assert.equal(payload.status.mode, 'idle')
  assert.equal(payload.status.vpnState, 'disconnected')
  assert.equal(payload.status.vpnOwnedByPlugin, false)
  assert.equal(payload.status.provider.configured, true)
  assert.equal(payload.status.provider.type, 'command')
  assert.equal(payload.status.provider.name, 'fake-vpn')
  assert.equal(payload.status.limits.postConnectSettleMs, 600)
  assert.equal(payload.status.limits.fetchRetries, 1)
  assert.equal(existsSync(join(stateDir, 'lease.json')), false)

  fake.setState('connected')
  const human = spawnCli(['status'], env)
  assert.equal(human.code, 0, human.stderr)
  assert.match(human.stdout, /外部 VPN 已连接（本工具不接管）/)
  assert.match(human.stdout, /当前 VPN 状态：connected/)
  assert.ok(human.stdout.includes('出口 IP：10.88.0.2'))
  assert.ok(human.stdout.includes('fake-vpn'))
  assert.equal(fake.calls().some((line) => line.startsWith('connect') || line.startsWith('disconnect')), false, 'status must not connect or disconnect')
})

test('CLI fetch refuses local/private targets with a clear exit code and no VPN call', (t) => {
  const fake = createFakeVpnCli(t)
  const stateDir = tempStateDir(t)
  const env = { SMART_NETWORK_PROVIDER: fake.providerFile, SMART_NETWORK_STATE_DIR: stateDir }

  const asJson = spawnCli(['fetch', 'http://127.0.0.1:9/private', '--json'], env)
  assert.equal(asJson.code, 1)
  const payload = JSON.parse(asJson.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.command, 'fetch')
  assert.equal(payload.error.code, 'E_LOCAL_FETCH_BLOCKED')
  assert.match(payload.error.message, /本地、内网或私有地址/)

  const human = spawnCli(['fetch', 'http://192.168.1.10/', '--need', 'github'], env)
  assert.equal(human.code, 1)
  assert.match(human.stderr, /错误（fetch） \[E_LOCAL_FETCH_BLOCKED\]/)
  assert.match(human.stderr, /本地、内网或私有地址/)
  assert.equal(fake.calls().length, 0, 'local targets are rejected before any provider call')
  assert.equal(existsSync(join(stateDir, 'lease.json')), false)
})

test('CLI fetch performs a direct GET and prints JSON or Chinese output', async (t) => {
  const stateDir = tempStateDir(t)
  const config = normalizeConfig({
    stateDir,
    watchdog: false,
    postConnectSettleMs: 0,
    fetchRetries: 0,
  }, {})
  const seen = []
  const provider = {
    async getState() { return 'disconnected' },
    async getIp() { return null },
    async connect() { throw new Error('a direct fetch must not connect the VPN') },
    async disconnect() { throw new Error('a direct fetch must not disconnect the VPN') },
  }
  const engine = new SmartNetworkEngine({
    config,
    policy,
    provider,
    fetchImpl: async (url) => {
      seen.push(url)
      return new Response('<html>直接访问成功</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    },
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })

  let out = ''
  let err = ''
  const jsonCode = await runCli(['fetch', 'https://www.baidu.com/', '--json'], {
    engine,
    env: {},
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  assert.equal(jsonCode, 0, err)
  const payload = JSON.parse(out)
  assert.equal(payload.ok, true)
  assert.equal(payload.command, 'fetch')
  assert.equal(payload.result.route, 'direct')
  assert.equal(payload.result.vpn.leased, false)
  assert.equal(payload.result.vpn.mode, 'none')
  assert.equal(payload.result.http.status, 200)
  assert.equal(payload.result.body.text, '<html>直接访问成功</html>')
  assert.equal(payload.result.fetchAttempts, 1)

  out = ''
  err = ''
  const humanCode = await runCli(['fetch', 'https://www.baidu.com/'], {
    engine,
    env: {},
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  assert.equal(humanCode, 0, err)
  assert.match(out, /请求结果/)
  assert.match(out, /本地直连/)
  assert.match(out, /响应正文/)
  assert.ok(out.includes('<html>直接访问成功</html>'))
  assert.match(out, /未租用/)
  assert.match(out, /不适用（未建立租约）/)
  assert.deepEqual(seen, ['https://www.baidu.com/', 'https://www.baidu.com/'])
  assert.equal(existsSync(join(stateDir, 'lease.json')), false)
})

test('CLI usage errors exit with code 2 and a structured JSON error when requested', () => {
  const cases = [
    ['bogus'],
    ['plan'],
    ['fetch'],
    ['status', 'extra'],
    ['plan', 'https://example.org/', '--bad'],
    ['plan', 'https://example.org/', '--need'],
    ['status', '--need', 'github'],
    ['plan', 'ftp://github.com/'],
    ['plan', 'https://github.com/', '--need', 'no-such-need'],
    ['provider'],
    ['provider', 'bogus'],
    ['provider', 'set'],
    ['provider', 'show', 'extra'],
    ['provider', 'set', '--file', 'x.json', '--provider', 'y.json'],
    ['pac', '--proxy', 'not-a-proxy'],
    ['proxy', '--port', 'abc'],
    ['proxy', '--host', '0.0.0.0'],
    ['doctor', 'extra'],
  ]
  for (const args of cases) {
    const result = spawnCli(['--json', ...args])
    assert.equal(result.code, 2, `${args.join(' ')} -> ${result.stdout}${result.stderr}`)
    const payload = JSON.parse(result.stdout)
    assert.equal(payload.ok, false, args.join(' '))
    assert.equal(typeof payload.error.code, 'string')
    assert.equal(typeof payload.error.message, 'string')
    assert.equal(result.stderr, '', `${args.join(' ')} should keep stderr empty in JSON mode`)
  }
  const human = spawnCli(['bogus'])
  assert.equal(human.code, 2)
  assert.match(human.stderr, /错误/)
  assert.match(human.stderr, /未知命令/)
  assert.match(human.stderr, /smart-network --help/)
})

test('CLI fetch refusal in JSON mode keeps stdout machine-readable and stderr empty', (t) => {
  const fake = createFakeVpnCli(t)
  const stateDir = tempStateDir(t)
  const result = spawnCli(['fetch', 'http://localhost:3000/', '--json'], {
    SMART_NETWORK_PROVIDER: fake.providerFile,
    SMART_NETWORK_STATE_DIR: stateDir,
  })
  assert.equal(result.code, 1)
  assert.equal(result.stderr, '')
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'E_LOCAL_FETCH_BLOCKED')
  assert.equal(fake.calls().length, 0)
})
