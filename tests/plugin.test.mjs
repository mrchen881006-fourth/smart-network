import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, inject, name } from '../index.js'

function createMockCtx() {
  const tools = []
  const routes = []
  const disposers = []
  return {
    tools,
    routes,
    toolsRegistry: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(definition) {
        routes.push(definition)
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    async dispose() {
      for (const dispose of disposers.reverse()) {
        await dispose()
      }
    },
  }
}

function wireContext(ctx) {
  // index.js calls ctx.tools.register / ctx.webServer.register / ctx.effect.
  return {
    tools: ctx.toolsRegistry,
    webServer: ctx.webServer,
    effect: ctx.effect,
  }
}

test('DSH plugin exposes a generic smart_network tool and the authenticated API route', async (t) => {
  assert.equal(name, 'smart-network')
  assert.deepEqual(inject, ['tools', 'webServer'])

  const home = mkdtempSync(join(tmpdir(), 'sn-plugin-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const previousHome = process.env.SMART_NETWORK_HOME
  process.env.SMART_NETWORK_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.SMART_NETWORK_HOME
    else process.env.SMART_NETWORK_HOME = previousHome
  })

  const ctx = createMockCtx()
  apply(wireContext(ctx), { stateDir: join(home, 'runtime'), watchdog: false })
  t.after(() => ctx.dispose())

  assert.equal(ctx.tools.length, 1)
  const tool = ctx.tools[0]
  assert.equal(tool.name, 'smart_network')
  assert.equal(typeof tool.description, 'string')
  for (const token of ['provider', 'command', 'HTTP', 'module', 'Local/LAN', 'direct', 'unconfigured', 'never edits system proxies', 'egress']) {
    assert.ok(tool.description.toLowerCase().includes(token.toLowerCase()), `tool description should mention ${token}`)
  }
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'needs', 'plan', 'fetch'])
  assert.equal(tool.isConcurrencySafe(), true)

  assert.equal(ctx.routes.length, 1)
  assert.equal(ctx.routes[0].kind, 'prefix')
  assert.equal(ctx.routes[0].path, '/api/smart-network')
  assert.equal(ctx.routes[0].auth, 'required')
  assert.equal(typeof ctx.routes[0].handler, 'function')

  const exec = { signal: new AbortController().signal }
  const status = JSON.parse(await tool.execute({ action: 'status' }, exec))
  assert.equal(status.mode, 'unconfigured')
  assert.equal(status.provider.configured, false)
  assert.equal(status.vpnState, null)
  assert.equal(status.vpnOwnedByPlugin, false)
  assert.equal(status.safety.networkSettingsModified, false)
  assert.ok(status.policy.needCount >= 10)

  const needs = JSON.parse(await tool.execute({ action: 'needs' }, exec))
  assert.ok(needs.needs.some((need) => need.id === 'github' && need.route === 'vpn'))

  const plan = JSON.parse(await tool.execute({ action: 'plan', target: 'https://api.github.com/zen' }, exec))
  assert.equal(plan.route, 'vpn')
  assert.equal(plan.needId, 'github')

  const localPlan = JSON.parse(await tool.execute({ action: 'plan', target: 'http://192.168.1.1/' }, exec))
  assert.equal(localPlan.route, 'direct')

  await assert.rejects(
    tool.execute({ action: 'fetch', url: 'http://127.0.0.1:9/private' }, exec),
    (error) => error.code === 'E_LOCAL_FETCH_BLOCKED',
  )
  await assert.rejects(
    tool.execute({ action: 'fetch', url: 'https://api.github.com/zen' }, exec),
    (error) => error.code === 'E_PROVIDER_UNCONFIGURED',
  )
  await assert.rejects(
    tool.execute({ action: 'bogus' }, exec),
    /action must be one of status, needs, plan, fetch/,
  )
  await assert.rejects(tool.execute(null, exec), /arguments must be an object/)
})

test('DSH plugin accepts an inline provider object (command type) without reading user files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sn-plugin-provider-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.json')
  const script = join(dir, 'fake-vpn.mjs')
  writeFileSync(stateFile, JSON.stringify({ state: 'connected' }))
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs'",
    "const [stateFile] = process.argv.slice(2)",
    "console.log(JSON.parse(readFileSync(stateFile, 'utf8')).state)",
  ].join('\n'))

  const ctx = createMockCtx()
  apply(wireContext(ctx), {
    stateDir: join(dir, 'runtime'),
    watchdog: false,
    provider: {
      schema: 'smart-network.provider/1',
      type: 'command',
      name: 'inline-fake-vpn',
      command: process.execPath,
      commands: {
        status: [script, stateFile],
        connect: [script, stateFile],
        disconnect: [script, stateFile],
      },
      states: { connected: ['connected'], disconnected: ['disconnected'] },
    },
  })
  t.after(() => ctx.dispose())

  const tool = ctx.tools[0]
  const exec = { signal: new AbortController().signal }
  const status = JSON.parse(await tool.execute({ action: 'status' }, exec))
  assert.equal(status.mode, 'external')
  assert.equal(status.provider.configured, true)
  assert.equal(status.provider.type, 'command')
  assert.equal(status.provider.name, 'inline-fake-vpn')
  assert.equal(status.provider.source, 'inline')
  assert.equal(status.vpnState, 'connected')
  assert.equal(status.vpnError, null)
  assert.equal(status.vpnOwnedByPlugin, false)
})
