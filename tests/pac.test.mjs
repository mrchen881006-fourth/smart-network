import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { generatePac, parseProxyAddress, vpnDomains } from '../pac.js'
import { loadPolicy } from '../policy.js'
import { runCli } from '../cli.js'

const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))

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

function compilePac(pac) {
  // 1) Syntax check as a plain script.
  new vm.Script(pac)
  // 2) Also verify it can be embedded in a Function body and called.
  const viaFunction = new Function('url', 'host', `${pac}\nreturn FindProxyForURL(url, host);`)
  assert.equal(viaFunction('https://example.org/', 'example.org'), 'DIRECT')
  // 3) Production-style evaluation in a fresh context.
  const find = vm.runInNewContext(`${pac}\nFindProxyForURL`, {})
  return (url, host) => find(url, host)
}

test('generated PAC has valid JavaScript and routes VPN domains to PROXY, local/domestic/unknown to DIRECT', () => {
  const pac = generatePac(policy, '127.0.0.1:8787')
  const find = compilePac(pac)
  const proxy = 'PROXY 127.0.0.1:8787'

  for (const host of [
    'github.com',
    'api.github.com',
    'raw.githubusercontent.com',
    'github.io',
    'cdn.github.io',
    'API.GITHUB.COM',
    'api.github.com.',
    'custom.example',
    'api.custom.example',
    'scholar.google.com',
    'checkip.amazonaws.com',
  ]) {
    assert.equal(find(`https://${host}/`, host), proxy, `${host} should use the local proxy`)
  }
  assert.equal(find('https://github.com:8443/x', 'github.com'), proxy, 'PAC matches by host regardless of port')
  assert.equal(find('http://api.github.com./zen', 'api.github.com.'), proxy)

  for (const host of [
    'www.baidu.com',
    'www.gov.cn',
    'example.org',
    'example.com',
    'notgithub.com',
    'github.com.evil.example',
    'mygithub.com',
    'localhost',
    '127.0.0.1',
    '192.168.1.1',
    'printer.lan',
    'intranet',
    'custom.example.org',
    '',
  ]) {
    assert.equal(find(`http://${host}/`, host), 'DIRECT', `${host} should stay direct`)
  }
  assert.equal(find('https://example.org/', undefined), 'DIRECT')
  assert.equal(pac.includes('PROXY 127.0.0.1:8787'), true)
  assert.equal(/function FindProxyForURL\s*\(url,\s*host\)/.test(pac), true)
  assert.equal(/password|token|Authorization/i.test(pac), false)
})

test('PAC generation honors custom proxy addresses and rejects injection-shaped values', () => {
  const domains = vpnDomains(policy)
  assert.ok(domains.includes('github.com'))
  assert.ok(domains.includes('custom.example'))
  assert.ok(domains.includes('scholar.google.com'))
  assert.equal(domains.includes('baidu.com'), false)
  assert.equal(new Set(domains).size, domains.length)

  const lan = compilePac(generatePac(policy, '10.0.0.5:9999'))
  assert.equal(lan('https://api.github.com/', 'api.github.com'), 'PROXY 10.0.0.5:9999')
  assert.equal(lan('https://www.baidu.com/', 'www.baidu.com'), 'DIRECT')

  const v6 = compilePac(generatePac(policy, '[::1]:8787'))
  assert.equal(v6('https://api.github.com/', 'api.github.com'), 'PROXY [::1]:8787')

  const named = compilePac(generatePac(policy, 'proxy.internal:8888'))
  assert.equal(named('https://api.github.com/', 'api.github.com'), 'PROXY proxy.internal:8888')

  for (const good of ['127.0.0.1:8787', 'localhost:8787', '[::1]:8787', '10.0.0.5:80']) {
    assert.equal(typeof parseProxyAddress(good).text, 'string', good)
  }
  for (const bad of [
    '',
    '127.0.0.1',
    '127.0.0.1:',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '127.0.0.1:notaport',
    '127.0.0.1:8787; DIRECT',
    '127.0.0.1:8787\nreturn PROXY evil:1',
    'http://127.0.0.1:8787',
    '[::1:8787',
    'bad host:8787',
    'single:8787',
  ]) {
    assert.throws(() => parseProxyAddress(bad), Error, `expected rejection for ${JSON.stringify(bad)}`)
  }
  assert.throws(() => generatePac(policy, "127.0.0.1:8787'; alert(1); //"), /非法字符/)
})

test('PAC CLI supports stdout, JSON, -o file and rejects an invalid --proxy as usage error', async (t) => {
  const stdoutRun = await invoke(['pac', '--proxy', '127.0.0.1:9999'], {})
  assert.equal(stdoutRun.code, 0, stdoutRun.err)
  assert.equal(stdoutRun.err, '')
  assert.match(stdoutRun.out, /^\/\/ Smart Network PAC file/)
  assert.ok(stdoutRun.out.includes("return 'PROXY 127.0.0.1:9999';"))
  const findStdout = compilePac(stdoutRun.out)
  assert.equal(findStdout('https://api.github.com/zen', 'api.github.com'), 'PROXY 127.0.0.1:9999')
  assert.equal(findStdout('https://www.baidu.com/', 'www.baidu.com'), 'DIRECT')
  assert.equal(findStdout('https://example.org/', 'example.org'), 'DIRECT')

  const jsonRun = await invoke(['pac', '--proxy', '[::1]:8787', '--json'], {})
  assert.equal(jsonRun.code, 0, jsonRun.err)
  const payload = JSON.parse(jsonRun.out)
  assert.equal(payload.ok, true)
  assert.equal(payload.command, 'pac')
  assert.equal(payload.proxy, '[::1]:8787')
  assert.equal(payload.domains, vpnDomains(policy).length)
  assert.equal(typeof payload.content, 'string')
  const findJson = compilePac(payload.content)
  assert.equal(findJson('https://api.github.com/', 'api.github.com'), 'PROXY [::1]:8787')
  assert.equal(findJson('http://www.gov.cn/', 'www.gov.cn'), 'DIRECT')
  // JSON mode must not also print the raw PAC script.
  assert.equal(jsonRun.out.trimStart().startsWith('{'), true)

  const dir = mkdtempSync(join(tmpdir(), 'sn-pac-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'nested', 'smart.pac')
  const fileRun = await invoke(['pac', '--proxy', '127.0.0.1:8787', '-o', file, '--json'], {})
  assert.equal(fileRun.code, 0, fileRun.err)
  const filePayload = JSON.parse(fileRun.out)
  assert.equal(filePayload.ok, true)
  assert.equal(filePayload.file, file)
  assert.equal(filePayload.proxy, '127.0.0.1:8787')
  const content = readFileSync(file, 'utf8')
  assert.equal(content, generatePac(policy, '127.0.0.1:8787'))
  const findFile = compilePac(content)
  assert.equal(findFile('https://api.github.com/', 'api.github.com'), 'PROXY 127.0.0.1:8787')
  assert.equal(findFile('https://www.gov.cn/', 'www.gov.cn'), 'DIRECT')

  const humanFile = await invoke(['pac', '--proxy', '127.0.0.1:8787', '-o', file], {})
  assert.equal(humanFile.code, 0, humanFile.err)
  assert.match(humanFile.out, /已生成 PAC/)
  assert.match(humanFile.out, /VPN 规则域名/)

  const dashFile = await invoke(['pac', '--proxy', '127.0.0.1:8787', '-o', '-'], {})
  assert.equal(dashFile.code, 0, dashFile.err)
  assert.match(dashFile.out, /^\/\/ Smart Network PAC file/)

  const badProxy = await invoke(['pac', '--proxy', 'not-a-proxy', '--json'], {})
  assert.equal(badProxy.code, 2)
  assert.equal(badProxy.err, '')
  const badPayload = JSON.parse(badProxy.out)
  assert.equal(badPayload.ok, false)
  assert.equal(badPayload.error.code, 'E_USAGE')
  assert.match(badPayload.error.message, /--proxy 不合法/)

  const badProxyHuman = await invoke(['pac', '--proxy', 'not-a-proxy'], {})
  assert.equal(badProxyHuman.code, 2)
  assert.match(badProxyHuman.err, /--proxy 不合法/)

  const emptyOutput = await invoke(['pac', '--proxy', '127.0.0.1:8787', '-o', '', '--json'], {})
  assert.equal(emptyOutput.code, 2)
  assert.equal(JSON.parse(emptyOutput.out).error.code, 'E_USAGE')

  const missingValue = await invoke(['pac', '--proxy'], {})
  assert.equal(missingValue.code, 2)
  assert.equal(existsSync(join(dir, 'smart.pac')), false)
})
