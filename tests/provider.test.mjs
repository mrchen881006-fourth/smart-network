import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  PROVIDER_SCHEMA,
  ProviderError,
  createProvider,
  loadProviderConfigFile,
  parseProviderConfigText,
  validateProviderConfig,
} from '../provider.js'
import {
  compileStates,
  expandEnvDeep,
  parseStateText,
  readJsonPath,
} from '../providers/shared.js'
import { SmartNetworkEngine, normalizeConfig } from '../engine.js'
import { loadPolicy } from '../policy.js'
import { runCli } from '../cli.js'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const examplesDir = fileURLToPath(new URL('../examples/providers', import.meta.url))
const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }]
const BIN = fileURLToPath(new URL('../bin/smart-network.mjs', import.meta.url))

function tempDir(t, prefix = 'sn-provider-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function tempEnv(t) {
  const home = tempDir(t, 'sn-provider-home-')
  return { env: { SMART_NETWORK_HOME: home }, home }
}

async function invoke(args, env) {
  let out = ''
  let err = ''
  const code = await runCli(args, {
    env,
    stdout: (text) => { out += text },
    stderr: (text) => { err += text },
  })
  return { code, out, err }
}

function loadExample(name) {
  return loadProviderConfigFile(join(examplesDir, name))
}

function exampleHttpConfig(baseUrl, extra = {}) {
  const auth = { Authorization: 'Bearer ${TEST_TOKEN}' }
  return {
    schema: PROVIDER_SCHEMA,
    type: 'http',
    name: 'test-http-vpn',
    endpoints: {
      status: { url: `${baseUrl}/status`, method: 'GET', headers: auth, jsonPath: 'data.state' },
      connect: { url: `${baseUrl}/connect`, method: 'POST', headers: { ...auth, 'X-Api-Key': '${TEST_KEY}' }, body: { profile: 'work' } },
      disconnect: { url: `${baseUrl}/disconnect`, method: 'POST', headers: auth },
      ip: { url: `${baseUrl}/ip`, method: 'GET', headers: auth, jsonPath: 'ip' },
    },
    states: { connected: ['connected'], disconnected: ['disconnected'], connecting: ['connecting'], disconnecting: ['disconnecting'] },
    pollMs: 30,
    timeoutMs: 500,
    connectTimeoutMs: 2000,
    disconnectTimeoutMs: 2000,
    ...extra,
  }
}

async function startServer(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections?.()
    }),
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

function createFakeCommandVpn(t) {
  const dir = tempDir(t, 'sn-provider-cmd-')
  const stateFile = join(dir, 'state.json')
  const logFile = join(dir, 'calls.log')
  const script = join(dir, 'fake-vpn.mjs')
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
  const provider = {
    schema: PROVIDER_SCHEMA,
    type: 'command',
    name: 'fake-command-vpn',
    command: process.execPath,
    commands: {
      status: [script, stateFile, logFile, 'status'],
      connect: [script, stateFile, logFile, 'connect'],
      disconnect: [script, stateFile, logFile, 'disconnect'],
      ip: [script, stateFile, logFile, 'ip'],
    },
    states: { connected: ['connected'], disconnected: ['disconnected'], connecting: ['connecting'], disconnecting: ['disconnecting'] },
    pollMs: 30,
  }
  const configFile = join(dir, 'provider.json')
  writeFileSync(configFile, JSON.stringify(provider, null, 2))
  return {
    dir,
    script,
    stateFile,
    logFile,
    configFile,
    provider,
    setState(state) { writeFileSync(stateFile, JSON.stringify({ state })) },
    calls() {
      return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []
    },
  }
}

test('validateProviderConfig accepts the shipped examples and normalizes defaults', () => {
  const command = loadExample('command.example.json')
  assert.equal(command.schema, PROVIDER_SCHEMA)
  assert.equal(command.type, 'command')
  assert.equal(command.name, 'myvpn')
  assert.equal(command.command, 'myvpnctl')
  assert.deepEqual(command.commands.connect, ['connect'])
  assert.equal(command.timeoutMs, 10000)
  assert.equal(command.connectTimeoutMs, 45000)
  assert.equal(command.disconnectTimeoutMs, 15000)
  assert.equal(command.pollMs, 500)
  assert.equal(command.states.connected.length, 2)

  const http = loadExample('http.example.json')
  assert.equal(http.type, 'http')
  assert.equal(http.endpoints.status.method, 'GET')
  assert.equal(http.endpoints.connect.method, 'POST')
  assert.equal(http.endpoints.status.jsonPath, 'state')
  assert.equal(http.endpoints.status.headers.Authorization, 'Bearer ${MYVPN_TOKEN}')
  assert.equal(http.connectTimeoutMs, 45000)

  const moduleConfig = loadExample('module.example.json')
  assert.equal(moduleConfig.type, 'module')
  assert.equal(moduleConfig.modulePath, join(examplesDir, 'module.example.mjs'))
  assert.equal(moduleConfig.options.ip, '198.51.100.10')
  assert.equal(existsSync(moduleConfig.modulePath), true)

  const override = validateProviderConfig({ ...command, timeoutMs: 250, connectTimeoutMs: 1234, pollMs: 60 }, { defaults: { timeoutMs: 111, pollMs: 500 } })
  assert.equal(override.timeoutMs, 250)
  assert.equal(override.connectTimeoutMs, 1234)
  assert.equal(override.pollMs, 60)

  assert.throws(() => validateProviderConfig(null), (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_CONFIG')
})

test('validateProviderConfig rejects malformed or unsafe configs with clear errors', () => {
  const baseCommand = loadExample('command.example.json')
  const baseHttp = loadExample('http.example.json')
  const baseModule = loadExample('module.example.json')
  const cases = [
    [{ ...baseCommand, schema: 'other/1' }, /schema/],
    [{ ...baseCommand, schema: undefined }, /schema/],
    [{ ...baseCommand, type: 'magic' }, /provider\.type/],
    [{ ...baseCommand, unexpected: true }, /未知字段/],
    [{ ...baseCommand, command: '' }, /顶层 command/],
    [{ ...baseCommand, commands: { ...baseCommand.commands, disconnect: undefined } }, /commands\.disconnect/],
    [{ ...baseCommand, commands: { ...baseCommand.commands, status: 'status' } }, /字符串数组/],
    [{ ...baseCommand, commands: { ...baseCommand.commands, connect: [1] } }, /字符串/],
    [{ ...baseCommand, states: { connected: ['Connected'] } }, /states\.disconnected/],
    [{ ...baseCommand, states: { ...baseCommand.states, weird: ['x'] } }, /不是合法状态键/],
    [{ ...baseCommand, states: { ...baseCommand.states, connected: ['   '] } }, /不能为空字符串/],
    [{ ...baseCommand, states: { ...baseCommand.states, connected: ['/[/'] } }, /正则无效/],
    [{ ...baseCommand, timeoutMs: 1 }, /timeoutMs/],
    [{ ...baseCommand, cwd: '' }, /cwd/],
    [{ ...baseCommand, env: { 'BAD-KEY': 'x' } }, /env 的键不合法/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: undefined } }, /endpoints\.status/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { url: 'ftp://x/status' } } }, /http:\/\/ 或 https:\/\//],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { url: 'http://user:pass@127.0.0.1/status' } } }, /内嵌用户名或密码/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { ...baseHttp.endpoints.status, method: 'TRACE' } } }, /method/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { ...baseHttp.endpoints.status, headers: { 'Bad Header': 'x' } } } }, /非法 header 名/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { ...baseHttp.endpoints.status, headers: { Authorization: 'x\r\ny' } } } }, /单行字符串/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { url: 'http://127.0.0.1/status', method: 'GET', body: { a: 1 } } } }, /不能与 GET/],
    [{ ...baseHttp, endpoints: { ...baseHttp.endpoints, status: { url: 'http://127.0.0.1/status', jsonPath: '' } } }, /jsonPath/],
    [{ ...baseModule, modulePath: './missing-provider.mjs' }, /modulePath 指向的文件不存在/],
    [{ ...baseModule, options: [] }, /options 必须是对象/],
  ]
  for (const [raw, pattern] of cases) {
    assert.throws(
      () => validateProviderConfig(raw, { baseDir: examplesDir }),
      (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_CONFIG' && pattern.test(error.message),
      `expected rejection matching ${pattern} for ${JSON.stringify(raw).slice(0, 120)}`,
    )
  }
  assert.throws(() => parseProviderConfigText('{oops'), /不是合法 JSON/)
})

test('state parsing matches whole lines and regexes with disconnected-before-connected precedence', () => {
  const states = {
    connected: ['Connected', '/^connected$/i'],
    disconnected: ['Disconnected'],
    connecting: ['Connecting'],
    disconnecting: ['Disconnecting', '/disconnecting/i'],
  }
  const compiled = compileStates(states)
  assert.equal(parseStateText('Disconnected', compiled), 'disconnected')
  assert.equal(parseStateText('Connected', compiled), 'connected')
  assert.equal(parseStateText('connected\n', compiled), 'connected')
  assert.equal(parseStateText('CONNECTING', compiled), 'connecting')
  assert.equal(parseStateText('Disconnecting', compiled), 'disconnecting')
  assert.equal(parseStateText('status: Connected', compiled), 'unknown', 'plain strings match whole trimmed lines only')
  assert.equal(parseStateText('status: Connected', { ...states, connected: ['/connected$/i'] }), 'connected')
  assert.equal(parseStateText('Disconnected', { connected: ['/connect/i'], disconnected: ['/disconnect/i'] }), 'disconnected')
  assert.equal(parseStateText('Disconnecting...', { connected: ['/connect/i'], disconnecting: ['/disconnect/i'], connecting: ['/connect/i'], disconnected: ['disconnected'] }), 'disconnecting')
  assert.equal(parseStateText('something else', compiled), 'unknown')
  assert.equal(parseStateText('', compiled), 'unknown')
  assert.equal(parseStateText('Online', { connected: [{ regex: '^online$', flags: 'i' }], disconnected: ['offline'] }), 'connected')

  assert.throws(() => compileStates({ connected: ['/x/g'], disconnected: ['d'] }), /flags 只允许/)
  assert.throws(() => compileStates({ connected: [], disconnected: ['d'] }), /至少需要一个匹配项/)
  assert.throws(() => compileStates({ connected: ['c'], disconnected: ['d'], unknown: ['u'] }), /不是合法状态键/)
})

test('JSON paths and environment references expand safely and report missing variables', () => {
  assert.equal(readJsonPath({ data: { state: 'connected' } }, 'data.state'), 'connected')
  assert.equal(readJsonPath({ items: [{ ip: '1.2.3.4' }] }, 'items[0].ip'), '1.2.3.4')
  assert.equal(readJsonPath({ data: null }, 'data.state'), undefined)
  const expanded = expandEnvDeep({ Authorization: 'Bearer ${TOKEN}', nested: ['${TOKEN}-x'] }, { TOKEN: 's3cret' }, 'test')
  assert.deepEqual(expanded, { Authorization: 'Bearer s3cret', nested: ['s3cret-x'] })
  assert.throws(
    () => expandEnvDeep({ Authorization: 'Bearer ${MISSING_TOKEN}' }, {}, 'test'),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_ENV' && /MISSING_TOKEN/.test(error.message) && /test\.Authorization/.test(error.message),
  )
  // Literal text is preserved and no shell interpolation happens.
  assert.equal(expandEnvDeep('a$(whoami)`id`', {}, 'test'), 'a$(whoami)`id`')
})

test('command provider drives a real child process: status, ip, connect, disconnect, env and cwd', async (t) => {
  const dir = tempDir(t, 'sn-provider-command-')
  const stateFile = join(dir, 'state.json')
  const script = join(dir, 'fake-vpn.mjs')
  writeFileSync(stateFile, JSON.stringify({ state: 'disconnected' }))
  writeFileSync(script, [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "const [stateFile, command = 'status'] = process.argv.slice(2)",
    "const read = () => JSON.parse(readFileSync(stateFile, 'utf8'))",
    "const write = (state) => writeFileSync(stateFile, JSON.stringify({ state }))",
    "if (command === 'status') console.log(read().state)",
    "else if (command === 'ip') console.log(read().state === 'connected' ? '203.0.113.7' : 'Unknown')",
    "else if (command === 'env') console.log(process.env.DEMO_ENV ?? 'missing')",
    "else if (command === 'cwd') console.log(process.cwd())",
    "else if (command === 'connect') { write('connected'); console.log('connected') }",
    "else if (command === 'disconnect') { write('disconnected'); console.log('disconnected') }",
    'else process.exitCode = 2',
  ].join('\n'))
  const raw = {
    schema: PROVIDER_SCHEMA,
    type: 'command',
    name: 'fake-command',
    command: process.execPath,
    commands: {
      status: [script, stateFile, 'status'],
      connect: [script, stateFile, 'connect'],
      disconnect: [script, stateFile, 'disconnect'],
      ip: [script, stateFile, 'env'],
    },
    states: { connected: ['connected'], disconnected: ['disconnected'] },
    env: { DEMO_ENV: '${DEMO_ENV_FROM_HELPER}' },
    pollMs: 20,
  }
  const config = validateProviderConfig(raw, { baseDir: dir })
  const provider = await createProvider(config, { env: { DEMO_ENV_FROM_HELPER: 'helper-value' } })
  assert.equal(await provider.getState(), 'disconnected')
  assert.equal(await provider.getIp(), 'helper-value', 'command env values are expanded from helpers.env')
  assert.equal(await provider.connect(), 'connected')
  assert.equal(await provider.getState(), 'connected')
  assert.equal(await provider.disconnect(), 'disconnected')
  assert.equal(await provider.getState(), 'disconnected')

  const cwdRaw = {
    ...raw,
    commands: { ...raw.commands, ip: [script, stateFile, 'cwd'] },
    cwd: '.',
    env: undefined,
  }
  const cwdConfig = validateProviderConfig(cwdRaw, { baseDir: dir })
  assert.equal(cwdConfig.cwd, dir)
  const cwdProvider = await createProvider(cwdConfig, { env: {} })
  const cwdIp = await cwdProvider.getIp()
  assert.equal(cwdIp.toLowerCase(), dir.toLowerCase())

  writeFileSync(stateFile, JSON.stringify({ state: 'connected' }))
  // connect() on an already connected provider still runs the command and confirms state.
  assert.equal(await provider.connect(), 'connected')
  assert.equal(await provider.getState(), 'connected')
})

test('command provider reports missing executables and unrecognized state output clearly', async (t) => {
  const dir = tempDir(t, 'sn-provider-command-err-')
  const missing = validateProviderConfig({
    schema: PROVIDER_SCHEMA,
    type: 'command',
    command: join(dir, 'no-such-vpn-binary-xyz'),
    commands: { status: [], connect: [], disconnect: [] },
    states: { connected: ['connected'], disconnected: ['disconnected'] },
    timeoutMs: 1500,
  }, { baseDir: dir })
  const provider = await createProvider(missing, { env: {} })
  await assert.rejects(provider.getState(), (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_COMMAND' && /找不到可执行文件/.test(error.message))

  const script = join(dir, 'weird.mjs')
  writeFileSync(script, "console.log('totally unknown output')\n")
  const weird = validateProviderConfig({
    schema: PROVIDER_SCHEMA,
    type: 'command',
    command: process.execPath,
    commands: { status: [script], connect: [script], disconnect: [script] },
    states: { connected: ['connected'], disconnected: ['disconnected'] },
    timeoutMs: 1500,
  }, { baseDir: dir })
  const weirdProvider = await createProvider(weird, { env: {} })
  await assert.rejects(
    weirdProvider.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_STATE' && /无法从状态命令输出识别当前 VPN 状态/.test(error.message) && /totally unknown output/.test(error.message),
  )
})

test('http provider talks to a local API, expands env headers, maps JSON paths and round-trips connect/disconnect', async (t) => {
  let state = 'disconnected'
  const seen = []
  const server = await startServer(async (req, res) => {
    const body = await readBody(req)
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], contentType: req.headers['content-type'], body })
    if (req.headers.authorization !== 'Bearer s3cret-token') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { state } }))
    } else if (req.url === '/connect') {
      if (req.headers['x-api-key'] !== 'k-123') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad key' }))
        return
      }
      state = 'connected'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    } else if (req.url === '/disconnect') {
      state = 'disconnected'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    } else if (req.url === '/ip') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ip: state === 'connected' ? '203.0.113.7' : null }))
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })
  t.after(server.close)

  const config = validateProviderConfig(exampleHttpConfig(server.url), { baseDir: packageRoot })
  const env = { TEST_TOKEN: 's3cret-token', TEST_KEY: 'k-123' }
  const provider = await createProvider(config, { env })
  assert.equal(await provider.getState(), 'disconnected')
  assert.equal(await provider.getIp(), null)
  assert.equal(await provider.connect(), 'connected')
  assert.equal(await provider.getState(), 'connected')
  assert.equal(await provider.getIp(), '203.0.113.7')
  assert.equal(await provider.disconnect(), 'disconnected')
  assert.equal(await provider.getState(), 'disconnected')
  assert.equal(await provider.getIp(), null)

  const connectCall = seen.find((call) => call.url === '/connect')
  assert.equal(connectCall.method, 'POST')
  assert.equal(connectCall.auth, 'Bearer s3cret-token')
  assert.equal(connectCall.apiKey, 'k-123')
  assert.equal(connectCall.contentType, 'application/json')
  assert.deepEqual(JSON.parse(connectCall.body), { profile: 'work' })
  assert.equal(seen.every((call) => call.auth === 'Bearer s3cret-token'), true)
  assert.equal(JSON.stringify(seen).includes('${TEST_TOKEN}'), false)

  // A missing env reference is a clear error at request time.
  const missingEnvProvider = await createProvider(config, { env: {} })
  await assert.rejects(
    missingEnvProvider.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_ENV' && /环境变量 TEST_TOKEN 未设置/.test(error.message) && /endpoints\.status\.headers\.Authorization/.test(error.message),
  )
})

test('http provider reports non-2xx, redirects, parse failures, timeouts and unknown states clearly', async (t) => {
  const server = await startServer((req, res) => {
    if (req.url === '/fail') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('daemon exploded')
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/status' })
      res.end('')
    } else if (req.url === '/bad-json') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('not json at all')
    } else if (req.url === '/missing-path') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { other: 'x' } }))
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: { state: 'connected' } }))
      }, 400)
    } else if (req.url === '/weird') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('mystery-mode')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { state: 'connected' }, ip: '203.0.113.8' }))
    }
  })
  t.after(server.close)

  function withStatus(path, extra = {}) {
    const base = exampleHttpConfig(server.url)
    return validateProviderConfig({
      ...base,
      ...extra,
      endpoints: { ...base.endpoints, status: { ...base.endpoints.status, url: `${server.url}${path}` } },
    })
  }
  const env = { TEST_TOKEN: 's3cret-token', TEST_KEY: 'k-123' }

  const fail = await createProvider(withStatus('/fail'), { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    fail.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_HTTP_STATUS' && /HTTP 500/.test(error.message) && /daemon exploded/.test(error.message) && !error.message.includes('s3cret-token'),
  )

  const redirect = await createProvider(withStatus('/redirect'), { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    redirect.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_HTTP_STATUS' && /HTTP 302/.test(error.message),
  )

  const badJson = await createProvider(withStatus('/bad-json'), { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    badJson.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_PARSE' && /不是合法 JSON/.test(error.message),
  )

  const missingPath = await createProvider(withStatus('/missing-path'), { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    missingPath.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_PARSE' && /不存在路径 "data\.state"/.test(error.message),
  )

  const slow = await createProvider(withStatus('/slow', { timeoutMs: 100 }), { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    slow.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_TIMEOUT' && /请求超时（100 ms）/.test(error.message),
  )

  const weirdBase = exampleHttpConfig(server.url)
  const weird = validateProviderConfig({
    ...weirdBase,
    endpoints: {
      ...weirdBase.endpoints,
      status: { url: `${server.url}/weird`, method: 'GET' },
    },
  })
  const weirdProvider = await createProvider(weird, { env, fetchImpl: globalThis.fetch })
  await assert.rejects(
    weirdProvider.getState(),
    (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_STATE' && /mystery-mode/.test(error.message),
  )
})

test('module provider loads the shipped demo, validates contracts and normalizes returned states', async (t) => {
  const dir = tempDir(t, 'sn-provider-module-')
  const stateFile = join(dir, 'demo-state.json')
  const config = validateProviderConfig({
    schema: PROVIDER_SCHEMA,
    type: 'module',
    name: 'demo',
    modulePath: join(examplesDir, 'module.example.mjs'),
    options: { stateFile, ip: '198.51.100.10', latencyMs: 5 },
  }, { baseDir: examplesDir })
  const provider = await createProvider(config, { env: {} })
  assert.equal(await provider.getState(), 'disconnected')
  assert.equal(await provider.getIp(), null)
  await provider.connect()
  assert.equal(await provider.getState(), 'connected')
  assert.equal(await provider.getIp(), '198.51.100.10')
  await provider.disconnect()
  assert.equal(await provider.getState(), 'disconnected')
  assert.equal(await provider.getIp(), null)

  const capitalized = join(dir, 'capitalized.mjs')
  writeFileSync(capitalized, [
    'export function createProvider() {',
    "  let state = 'Disconnected';",
    "  return { async getState() { return state }, async connect() { state = 'Connected' }, async disconnect() { state = 'Disconnected' }, async getIp() { return state === 'Connected' ? '203.0.113.5' : 'Unknown' } };",
    '}',
  ].join('\n'))
  const capConfig = validateProviderConfig({ schema: PROVIDER_SCHEMA, type: 'module', modulePath: capitalized }, { baseDir: dir })
  const capProvider = await createProvider(capConfig, { env: {} })
  assert.equal(await capProvider.getState(), 'disconnected')
  await capProvider.connect()
  assert.equal(await capProvider.getState(), 'connected')
  assert.equal(await capProvider.getIp(), '203.0.113.5')

  const noFactory = join(dir, 'no-factory.mjs')
  writeFileSync(noFactory, 'export const something = 1\n')
  const noFactoryConfig = validateProviderConfig({ schema: PROVIDER_SCHEMA, type: 'module', modulePath: noFactory }, { baseDir: dir })
  await assert.rejects(createProvider(noFactoryConfig, { env: {} }), (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_MODULE' && /未导出 createProvider/.test(error.message))

  const badShape = join(dir, 'bad-shape.mjs')
  writeFileSync(badShape, "export function createProvider() { return { async getState() { return 'connected' } } }\n")
  const badConfig = validateProviderConfig({ schema: PROVIDER_SCHEMA, type: 'module', modulePath: badShape }, { baseDir: dir })
  await assert.rejects(createProvider(badConfig, { env: {} }), (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_MODULE' && /缺少 connect\(\) 方法|缺少 getState/.test(error.message))

  const throwingFactory = join(dir, 'throws.mjs')
  writeFileSync(throwingFactory, "export function createProvider() { throw new Error('factory boom') }\n")
  const throwingConfig = validateProviderConfig({ schema: PROVIDER_SCHEMA, type: 'module', modulePath: throwingFactory }, { baseDir: dir })
  await assert.rejects(createProvider(throwingConfig, { env: {} }), (error) => error instanceof ProviderError && error.code === 'E_PROVIDER_MODULE' && /factory boom/.test(error.message))
})

test('an inline http provider works end-to-end through the engine: connect, fetch and release', async (t) => {
  let state = 'disconnected'
  let connectCalls = 0
  let disconnectCalls = 0
  const seenAuth = []
  const server = await startServer((req, res) => {
    seenAuth.push(req.headers.authorization)
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { state } }))
    } else if (req.url === '/connect') {
      connectCalls += 1
      state = 'connected'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    } else if (req.url === '/disconnect') {
      disconnectCalls += 1
      state = 'disconnected'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    } else if (req.url === '/ip') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ip: state === 'connected' ? '203.0.113.7' : null }))
    } else {
      res.writeHead(404)
      res.end('no')
    }
  })
  t.after(server.close)

  const dir = tempDir(t, 'sn-provider-engine-http-')
  const provider = exampleHttpConfig(server.url)
  // exampleHttpConfig uses Bearer ${TEST_TOKEN}; set it via the engine's env.
  const config = normalizeConfig({
    provider,
    stateDir: join(dir, 'runtime'),
    watchdog: false,
    pollMs: 30,
    postConnectSettleMs: 0,
    fetchRetries: 0,
    connectTimeoutMs: 2000,
    disconnectTimeoutMs: 1000,
  }, { TEST_TOKEN: 's3cret-token', TEST_KEY: 'k-123' })
  let fetchCalls = 0
  const engine = new SmartNetworkEngine({
    config,
    policy,
    env: { TEST_TOKEN: 's3cret-token', TEST_KEY: 'k-123' },
    fetchImpl: async () => {
      fetchCalls += 1
      assert.equal(state, 'connected', 'the HTTP provider must be connected while the target is fetched')
      return new Response('hello through http provider', { status: 200, headers: { 'content-type': 'text/plain' } })
    },
    resolveHost: async () => PUBLIC_IP,
    spawnWatchdog: () => {},
  })
  t.after(() => engine.dispose())

  const before = await engine.status()
  assert.equal(before.mode, 'idle')
  assert.equal(before.provider.type, 'http')
  assert.equal(before.provider.source, 'inline')

  const result = await engine.fetch({ need: 'github', url: 'https://api.github.com/zen' })
  assert.equal(result.route, 'vpn')
  assert.equal(result.vpn.leased, true)
  assert.equal(result.vpn.released, true)
  assert.equal(result.vpn.vpnIp, '203.0.113.7')
  assert.equal(result.body.text, 'hello through http provider')
  assert.equal(fetchCalls, 1)
  assert.equal(connectCalls, 1)
  assert.equal(disconnectCalls, 1)
  assert.equal(state, 'disconnected')
  assert.equal(seenAuth.every((value) => value === 'Bearer s3cret-token'), true)

  const after = await engine.status()
  assert.equal(after.mode, 'idle')
  assert.equal(after.vpnState, 'disconnected')
  assert.equal(existsSync(join(dir, 'runtime', 'lease.json')), false)
})

test('provider CLI: show (unconfigured/configured), set, test, stdin and --provider override', async (t) => {
  const fake = createFakeCommandVpn(t)
  const { env, home } = tempEnv(t)
  const target = join(home, 'provider.json')

  const unconfigured = await invoke(['provider', 'show', '--json'], env)
  assert.equal(unconfigured.code, 0, unconfigured.err)
  let payload = JSON.parse(unconfigured.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.action, 'show')
  assert.equal(payload.configured, false)
  assert.equal(payload.reason, 'unconfigured')
  assert.equal(payload.path, target)
  assert.match(payload.hint, /provider set --file/)
  const showHuman = await invoke(['provider', 'show'], env)
  assert.equal(showHuman.code, 0)
  assert.match(showHuman.out, /未配置/)

  const noProviderTest = await invoke(['provider', 'test', '--json'], env)
  assert.equal(noProviderTest.code, 1)
  payload = JSON.parse(noProviderTest.out)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'E_PROVIDER_NOT_CONFIGURED')
  assert.match(payload.error.message, /provider set --file/)

  const shown = await invoke(['provider', 'show', '--json', '--provider', fake.configFile], env)
  assert.equal(shown.code, 0, shown.err)
  payload = JSON.parse(shown.out)
  assert.equal(payload.configured, true)
  assert.equal(payload.source, 'cli')
  assert.equal(payload.provider.type, 'command')
  assert.equal(payload.config.name, 'fake-command-vpn')

  const set = await invoke(['provider', 'set', '--file', fake.configFile, '--json'], env)
  assert.equal(set.code, 0, set.err)
  payload = JSON.parse(set.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.action, 'set')
  assert.equal(payload.target, target)
  assert.equal(payload.type, 'command')
  assert.equal(existsSync(target), true)
  const written = JSON.parse(readFileSync(target, 'utf8'))
  assert.equal(written.schema, PROVIDER_SCHEMA)
  assert.equal(written.type, 'command')
  assert.equal(written.name, 'fake-command-vpn')
  assert.deepEqual(written.commands.status, fake.provider.commands.status)

  const showConfigured = await invoke(['provider', 'show', '--json'], env)
  assert.equal(showConfigured.code, 0, showConfigured.err)
  payload = JSON.parse(showConfigured.out)
  assert.equal(payload.configured, true)
  assert.equal(payload.source, 'default')
  assert.equal(payload.path, target)
  const humanShow = await invoke(['provider', 'show'], env)
  assert.equal(humanShow.code, 0)
  assert.match(humanShow.out, /Provider 配置（已校验）/)
  assert.match(humanShow.out, /fake-command-vpn/)

  const testIdle = await invoke(['provider', 'test', '--json'], env)
  assert.equal(testIdle.code, 0, testIdle.err)
  payload = JSON.parse(testIdle.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.state, 'disconnected')
  assert.equal(payload.ip, null)
  assert.equal(payload.provider.type, 'command')
  assert.equal(fake.calls().includes('connect'), false)
  assert.equal(fake.calls().includes('disconnect'), false)
  assert.equal(fake.calls().includes('status'), true)
  assert.equal(fake.calls().includes('ip'), true)

  fake.setState('connected')
  const testConnected = await invoke(['provider', 'test', '--json', '--provider', fake.configFile], env)
  assert.equal(testConnected.code, 0, testConnected.err)
  payload = JSON.parse(testConnected.out)
  assert.equal(payload.state, 'connected')
  assert.equal(payload.ip, '203.0.113.9')
  assert.equal(payload.provider.source, 'cli')
  const humanTest = await invoke(['provider', 'test'], env)
  assert.equal(humanTest.code, 0, humanTest.err)
  assert.match(humanTest.out, /Provider 测试通过/)
  assert.match(humanTest.out, /当前状态：connected/)
  assert.match(humanTest.out, /出口 IP：203\.0\.113\.9/)

  // Invalid input must not overwrite the previously valid config.
  const badFile = join(fake.dir, 'bad.json')
  writeFileSync(badFile, JSON.stringify({ ...fake.provider, commands: {} }))
  const before = readFileSync(target, 'utf8')
  const badSet = await invoke(['provider', 'set', '--file', badFile, '--json'], env)
  assert.equal(badSet.code, 1)
  payload = JSON.parse(badSet.out)
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'E_PROVIDER_CONFIG')
  assert.match(payload.error.message, /commands\.status/)
  assert.equal(readFileSync(target, 'utf8'), before)

  const missingFile = await invoke(['provider', 'set', '--file', join(fake.dir, 'none.json')], env)
  assert.equal(missingFile.code, 1)
  assert.match(missingFile.err, /E_PROVIDER_NOT_FOUND/)

  // --provider is not accepted for provider set (it always writes the default location).
  const conflict = await invoke(['provider', 'set', '--file', fake.configFile, '--provider', fake.configFile, '--json'], env)
  assert.equal(conflict.code, 2)
  assert.equal(JSON.parse(conflict.out).error.code, 'E_USAGE')
})

test('provider set --file - reads JSON from stdin and normalizes module paths to absolute paths', async (t) => {
  const fake = createFakeCommandVpn(t)
  const { env, home } = tempEnv(t)
  const stdinResult = spawnSync(process.execPath, [BIN, 'provider', 'set', '--file', '-', '--json'], {
    cwd: packageRoot,
    env: { ...process.env, ...env },
    input: JSON.stringify(fake.provider),
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  })
  assert.equal(stdinResult.status, 0, stdinResult.stderr)
  const stdinPayload = JSON.parse(stdinResult.stdout)
  assert.equal(stdinPayload.ok, true)
  assert.equal(stdinPayload.target, join(home, 'provider.json'))
  assert.equal(JSON.parse(readFileSync(join(home, 'provider.json'), 'utf8')).type, 'command')

  const moduleSet = await invoke(['provider', 'set', '--file', join(examplesDir, 'module.example.json'), '--json'], env)
  assert.equal(moduleSet.code, 0, moduleSet.err)
  const modulePayload = JSON.parse(moduleSet.out)
  assert.equal(modulePayload.type, 'module')
  const written = JSON.parse(readFileSync(join(home, 'provider.json'), 'utf8'))
  assert.equal(written.modulePath, join(examplesDir, 'module.example.mjs'))
  assert.equal(existsSync(written.modulePath), true)
  const shown = await invoke(['provider', 'show', '--json'], env)
  assert.equal(shown.code, 0, shown.err)
  assert.equal(JSON.parse(shown.out).config.modulePath, join(examplesDir, 'module.example.mjs'))
})
