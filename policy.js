/**
 * Pure lookup-table routing policy for the smart-network plugin.
 *
 * The resolver is deliberately fail-closed: local/private destinations and
 * domestic rules always stay direct, unknown auto-detected domains stay direct,
 * and a VPN route requires a positive table match.
 */
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'

export { isIP }

export class PolicyError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PolicyError'
    this.code = code
  }
}

const NEED_ID = /^[a-z][a-z0-9-]{0,31}$/
const DOMAIN_PATTERN = /^\.?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function requireLocalizedText(value, field, id) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PolicyError('E_POLICY_INVALID', `${id}.${field} must be an object with en and zh strings`)
  }
  for (const lang of ['en', 'zh']) {
    if (!nonEmptyString(value[lang])) {
      throw new PolicyError('E_POLICY_INVALID', `${id}.${field}.${lang} must be a non-empty string`)
    }
  }
}

export function normalizeDomainPattern(value) {
  if (typeof value !== 'string') {
    throw new PolicyError('E_POLICY_INVALID', 'domain patterns must be strings')
  }
  let pattern = value.trim().toLowerCase()
  if (pattern.endsWith('.')) pattern = pattern.slice(0, -1)
  if (pattern.startsWith('*.')) pattern = pattern.slice(2)
  if (!DOMAIN_PATTERN.test(pattern) || pattern.startsWith('.') && pattern.length < 2) {
    throw new PolicyError('E_POLICY_INVALID', `invalid domain pattern: ${value}`)
  }
  if (!pattern.startsWith('.') && !pattern.includes('.')) {
    throw new PolicyError('E_POLICY_INVALID', `domain pattern must contain a dot or start with one: ${value}`)
  }
  return pattern
}

export function validatePolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyError('E_POLICY_INVALID', 'policy must be an object')
  }
  if (raw.version !== 1) throw new PolicyError('E_POLICY_INVALID', 'policy.version must be 1')
  if (raw.defaultRoute !== 'direct') {
    throw new PolicyError('E_POLICY_INVALID', 'policy.defaultRoute must be "direct" (fail-closed)')
  }
  if (!Array.isArray(raw.needs) || raw.needs.length === 0) {
    throw new PolicyError('E_POLICY_INVALID', 'policy.needs must be a non-empty array')
  }
  const seen = new Set()
  let autoCount = 0
  const needs = raw.needs.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PolicyError('E_POLICY_INVALID', 'each need must be an object')
    }
    if (typeof entry.id !== 'string' || !NEED_ID.test(entry.id)) {
      throw new PolicyError('E_POLICY_INVALID', `invalid need id: ${String(entry.id)}`)
    }
    if (seen.has(entry.id)) throw new PolicyError('E_POLICY_INVALID', `duplicate need id: ${entry.id}`)
    seen.add(entry.id)
    if (!['auto', 'direct', 'vpn'].includes(entry.route)) {
      throw new PolicyError('E_POLICY_INVALID', `${entry.id}.route must be auto, direct, or vpn`)
    }
    if (entry.route === 'auto') {
      autoCount += 1
      if (entry.id !== 'auto') throw new PolicyError('E_POLICY_INVALID', 'the auto route row must use id "auto"')
    }
    requireLocalizedText(entry.label, 'label', entry.id)
    requireLocalizedText(entry.description, 'description', entry.id)
    if (!nonEmptyString(entry.example)) throw new PolicyError('E_POLICY_INVALID', `${entry.id}.example is required`)
    parseHttpUrl(entry.example, `${entry.id}.example`)
    if (!Array.isArray(entry.domains)) throw new PolicyError('E_POLICY_INVALID', `${entry.id}.domains must be an array`)
    const domains = [...new Set(entry.domains.map(normalizeDomainPattern))]
    if (entry.route === 'auto' && domains.length !== 0) {
      throw new PolicyError('E_POLICY_INVALID', 'auto need must not declare domains')
    }
    if (entry.route === 'vpn') {
      if (domains.length === 0) throw new PolicyError('E_POLICY_INVALID', `vpn need ${entry.id} needs at least one domain`)
      for (const domain of domains) {
        if (domain.startsWith('.')) {
          throw new PolicyError('E_POLICY_INVALID', `vpn need ${entry.id} cannot use a broad TLD pattern: ${domain}`)
        }
      }
    }
    if (entry.route === 'direct' && entry.id !== 'local' && domains.length === 0) {
      throw new PolicyError('E_POLICY_INVALID', `direct need ${entry.id} needs at least one domain`)
    }
    return {
      id: entry.id,
      route: entry.route,
      label: { en: entry.label.en, zh: entry.label.zh },
      description: { en: entry.description.en, zh: entry.description.zh },
      example: entry.example.trim(),
      domains,
    }
  })
  if (autoCount !== 1 || !seen.has('auto')) {
    throw new PolicyError('E_POLICY_INVALID', 'policy must contain exactly one auto need with id "auto"')
  }
  if (!needs.some((need) => need.route === 'vpn')) {
    throw new PolicyError('E_POLICY_INVALID', 'policy must contain at least one vpn need')
  }
  return { version: 1, defaultRoute: 'direct', needs }
}

export function loadPolicy(filePath) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new PolicyError('E_POLICY_LOAD', `cannot read policy ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return validatePolicy(parsed)
}

function stripBrackets(host) {
  const value = host.trim().toLowerCase().replace(/\.$/, '')
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
}

function parseHttpUrl(input, label = 'target') {
  if (typeof input !== 'string') throw new PolicyError('E_INVALID_TARGET', `${label} must be a string`)
  const raw = input.trim()
  if (raw.length === 0 || raw.length > 8192 || /[\u0000-\u001f\u007f\s]/.test(raw)) {
    throw new PolicyError('E_INVALID_TARGET', `${label} is empty, too long, or contains whitespace/control characters`)
  }
  let candidate = raw
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (candidate.startsWith('/') || candidate.startsWith('\\')) {
      throw new PolicyError('E_INVALID_TARGET', `${label} must be an http(s) URL or a domain name`)
    }
    candidate = `https://${candidate}`
  }
  let url
  try {
    url = new URL(candidate)
  } catch {
    throw new PolicyError('E_INVALID_TARGET', `${label} is not a valid URL or domain name`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PolicyError('E_INVALID_TARGET', `${label} must use http or https`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new PolicyError('E_INVALID_TARGET', `${label} must not embed a username or password`)
  }
  const host = stripBrackets(url.hostname)
  if (!host) throw new PolicyError('E_INVALID_TARGET', `${label} has no hostname`)
  return { url: url.toString(), host }
}

export function parseTarget(input) {
  return parseHttpUrl(input, 'target')
}

function ipv4Parts(address) {
  return address.split('.').map((part) => Number(part))
}

export function isNonPublicIp(host) {
  const value = stripBrackets(host).replace(/%.+$/, '')
  const version = isIP(value)
  if (version === 4) {
    const [a, b] = ipv4Parts(value)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (version === 6) {
    const lower = value.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    const first = parseInt(lower.split(':')[0] || '0', 16)
    if ((first & 0xfe00) === 0xfc00) return true
    if ((first & 0xffc0) === 0xfe80) return true
    if ((first & 0xff00) === 0xff00) return true
    if (lower.startsWith('::ffff:')) {
      const tail = lower.slice('::ffff:'.length)
      if (isIP(tail) === 4) return isNonPublicIp(tail)
    }
    return false
  }
  return false
}

export function isLocalHostname(host) {
  const value = stripBrackets(host)
  if (!value) return true
  if (isIP(value) !== 0) return isNonPublicIp(value)
  if (value === 'localhost' || value === 'local' || value === 'home.arpa') return true
  if (value.endsWith('.localhost') || value.endsWith('.local') || value.endsWith('.lan') || value.endsWith('.internal') || value.endsWith('.home.arpa')) {
    return true
  }
  // Single-label names are intranet hostnames, never public international targets.
  return !value.includes('.')
}

function matchesDomain(host, pattern) {
  return pattern.startsWith('.') ? host.endsWith(pattern) : host === pattern || host.endsWith(`.${pattern}`)
}

function findDomainMatch(host, needs) {
  let best = null
  for (const need of needs) {
    for (const pattern of need.domains) {
      if (!matchesDomain(host, pattern)) continue
      const specificity = pattern.length
      if (best === null || specificity > best.specificity) {
        best = { need, pattern, specificity }
      }
    }
  }
  return best
}

function needById(policy, id) {
  return policy.needs.find((need) => need.id === id)
}

/**
 * Resolve one need + optional target into a direct/vpn plan. This function is
 * pure and never touches the network, the VPN provider or any system setting.
 */
export function resolvePlan(policy, input) {
  const request = input && typeof input === 'object' ? input : {}
  const needId = typeof request.need === 'string' && request.need.trim().length > 0
    ? request.need.trim()
    : 'auto'
  const need = needById(policy, needId)
  if (!need) {
    throw new PolicyError('E_UNKNOWN_NEED', `unknown need "${needId}"; available: ${policy.needs.map((item) => item.id).join(', ')}`)
  }
  const rawTarget = request.target ?? request.url
  const hasTarget = typeof rawTarget === 'string' && rawTarget.trim().length > 0
  const target = hasTarget ? parseHttpUrl(rawTarget, 'target') : null
  const host = target?.host ?? null
  const routeRows = policy.needs.filter((item) => item.route !== 'auto')
  const localNeed = policy.needs.find((item) => item.id === 'local') ?? needById(policy, 'auto') ?? need
  const base = {
    needId: need.id,
    needLabel: need.label,
    target: target ? { ...target } : null,
    isPublicTarget: host !== null && !isLocalHostname(host),
  }

  if (host !== null && isLocalHostname(host)) {
    return {
      ...base,
      route: 'direct',
      matchedRule: null,
      matchedBy: 'local-guard',
      reason: 'local-network-direct',
      needId: localNeed.id,
      needLabel: localNeed.label,
    }
  }

  const directMatch = host === null
    ? null
    : findDomainMatch(host, routeRows.filter((item) => item.route === 'direct'))
  if (directMatch) {
    return {
      ...base,
      route: 'direct',
      needId: directMatch.need.id,
      needLabel: directMatch.need.label,
      matchedRule: directMatch.pattern,
      matchedBy: 'domain',
      reason: 'domestic-domain-direct',
    }
  }

  if (need.route === 'direct') {
    return {
      ...base,
      route: 'direct',
      matchedRule: null,
      matchedBy: hasTarget ? 'need' : 'need-only',
      reason: 'selected-direct-need',
    }
  }

  if (need.route === 'vpn') {
    if (!target) {
      return {
        ...base,
        route: 'vpn',
        matchedRule: null,
        matchedBy: 'need-only',
        reason: 'vpn-need-selected',
      }
    }
    const within = findDomainMatch(host, [need])
    if (within) {
      return {
        ...base,
        route: 'vpn',
        matchedRule: within.pattern,
        matchedBy: 'domain',
        reason: 'international-need-matched',
      }
    }
    return {
      ...base,
      route: 'direct',
      matchedRule: null,
      matchedBy: 'mismatch',
      reason: 'target-outside-selected-need',
    }
  }

  if (!target) {
    throw new PolicyError('E_TARGET_REQUIRED', 'auto detection requires a target URL or domain')
  }
  const vpnMatch = findDomainMatch(host, routeRows.filter((item) => item.route === 'vpn'))
  if (vpnMatch) {
    return {
      ...base,
      route: 'vpn',
      needId: vpnMatch.need.id,
      needLabel: vpnMatch.need.label,
      matchedRule: vpnMatch.pattern,
      matchedBy: 'domain',
      reason: 'international-domain-matched',
    }
  }
  return {
    ...base,
    route: 'direct',
    matchedRule: null,
    matchedBy: 'default',
    reason: 'default-direct',
  }
}

export function publicPolicy(policy) {
  return {
    version: policy.version,
    defaultRoute: policy.defaultRoute,
    needs: policy.needs.map((need) => ({
      id: need.id,
      route: need.route,
      label: need.label,
      description: need.description,
      example: need.example,
      domains: need.domains,
    })),
  }
}
