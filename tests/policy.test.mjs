import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  PolicyError,
  isLocalHostname,
  isNonPublicIp,
  loadPolicy,
  parseTarget,
  resolvePlan,
  validatePolicy,
} from '../policy.js'

const policy = loadPolicy(fileURLToPath(new URL('../policy.json', import.meta.url)))

test('auto-detects known international domains with the most specific row', () => {
  const github = resolvePlan(policy, { target: 'https://api.github.com/repos/deepseek-ai/DeepSeek-V3' })
  assert.equal(github.route, 'vpn')
  assert.equal(github.needId, 'github')
  assert.equal(github.matchedRule, 'github.com')
  assert.equal(github.reason, 'international-domain-matched')

  const scholar = resolvePlan(policy, { target: 'scholar.google.com' })
  assert.equal(scholar.route, 'vpn')
  assert.equal(scholar.needId, 'global-research')
  assert.equal(scholar.matchedRule, 'scholar.google.com')

  const custom = resolvePlan(policy, { target: 'https://api.custom.example/v1' })
  assert.equal(custom.route, 'vpn')
  assert.equal(custom.needId, 'custom')
  assert.equal(custom.matchedRule, 'custom.example')
  assert.equal(resolvePlan(policy, { target: 'https://example.org/' }).route, 'direct')
})

test('domestic, .cn, local, private and unknown targets stay direct', () => {
  for (const target of [
    'https://www.baidu.com/',
    'https://www.gov.cn/',
    'https://example.org/',
    'http://localhost:3000/',
    'http://127.0.0.1/',
    'http://192.168.1.1/',
    'http://10.0.0.5/',
    'http://[::1]/',
    'http://printer.lan/',
    'http://intranet/',
  ]) {
    const plan = resolvePlan(policy, { target })
    assert.equal(plan.route, 'direct', target)
  }
  assert.equal(resolvePlan(policy, { target: 'https://www.gov.cn/' }).needId, 'domestic')
  assert.equal(resolvePlan(policy, { target: 'http://192.168.1.1/' }).reason, 'local-network-direct')
  assert.equal(resolvePlan(policy, { target: 'https://example.org/' }).reason, 'default-direct')
})

test('local guard overrides an explicitly selected VPN need', () => {
  const plan = resolvePlan(policy, { need: 'github', target: 'http://192.168.1.20/' })
  assert.equal(plan.route, 'direct')
  assert.equal(plan.matchedBy, 'local-guard')
  assert.equal(plan.reason, 'local-network-direct')
})

test('explicit international need requires a matching domain and otherwise fails closed', () => {
  const matched = resolvePlan(policy, { need: 'github', target: 'https://raw.githubusercontent.com/a/b/main/c' })
  assert.equal(matched.route, 'vpn')
  assert.equal(matched.matchedRule, 'githubusercontent.com')

  const mismatch = resolvePlan(policy, { need: 'github', target: 'https://example.org/' })
  assert.equal(mismatch.route, 'direct')
  assert.equal(mismatch.reason, 'target-outside-selected-need')

  const otherVpn = resolvePlan(policy, { need: 'github', target: 'https://api.openai.com/' })
  assert.equal(otherVpn.route, 'direct')
  assert.equal(otherVpn.reason, 'target-outside-selected-need')
})

test('direct need and need-only planning are deterministic and passive', () => {
  const direct = resolvePlan(policy, { need: 'domestic', target: 'https://example.org/' })
  assert.equal(direct.route, 'direct')
  assert.equal(direct.reason, 'selected-direct-need')

  const needOnly = resolvePlan(policy, { need: 'global-ai' })
  assert.equal(needOnly.route, 'vpn')
  assert.equal(needOnly.matchedBy, 'need-only')
  assert.equal(needOnly.target, null)

  assert.throws(() => resolvePlan(policy, { need: 'auto' }), (error) => error instanceof PolicyError && error.code === 'E_TARGET_REQUIRED')
  assert.throws(() => resolvePlan(policy, { need: 'auto', target: 'ftp://github.com/' }), (error) => error.code === 'E_INVALID_TARGET')
  assert.throws(() => resolvePlan(policy, { need: 'missing', target: 'https://github.com/' }), (error) => error.code === 'E_UNKNOWN_NEED')
})

test('hostname parsing tolerates case, trailing dots and bracket IPv6', () => {
  assert.equal(parseTarget('API.GITHUB.COM').host, 'api.github.com')
  assert.equal(parseTarget('https://api.github.com./zen').host, 'api.github.com')
  assert.equal(parseTarget('http://[::1]:3000/').host, '::1')
  assert.equal(isLocalHostname('::1'), true)
  assert.equal(isLocalHostname('1.1.1.1'), false)
  assert.equal(isNonPublicIp('172.31.255.255'), true)
  assert.equal(isNonPublicIp('172.32.0.1'), false)
  assert.equal(isNonPublicIp('169.254.169.254'), true)
  assert.equal(isNonPublicIp('2400:cb00::1'), false)
  assert.equal(isNonPublicIp('fe80::1'), true)
  assert.equal(isNonPublicIp('::ffff:127.0.0.1'), true)
})

test('policy validation rejects unsafe tables', () => {
  assert.throws(
    () => validatePolicy({ ...policy, defaultRoute: 'vpn' }),
    (error) => error instanceof PolicyError && error.code === 'E_POLICY_INVALID',
  )
  const broad = structuredClone(policy)
  broad.needs.find((item) => item.id === 'github').domains.push('.com')
  assert.throws(() => validatePolicy(broad), /broad TLD pattern/)
  const duplicate = structuredClone(policy)
  duplicate.needs.push(structuredClone(duplicate.needs[0]))
  assert.throws(() => validatePolicy(duplicate), /duplicate need id/)
})
