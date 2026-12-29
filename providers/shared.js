/**
 * Shared helpers for provider adapters: error type, environment expansion,
 * state pattern compilation/parsing, JSON paths and bounded polling.
 *
 * Canonical provider states are lower-case:
 *   connected | disconnected | connecting | disconnecting | unknown
 */

export const CANONICAL_STATES = ['connected', 'disconnected', 'connecting', 'disconnecting']
export const KNOWN_STATES = new Set([...CANONICAL_STATES, 'unknown'])

// "disconnected" contains "connected" and "disconnecting" contains
// "connecting", so the unambiguous states are tested first.
const STATE_MATCH_ORDER = ['disconnected', 'disconnecting', 'connected', 'connecting']

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

export class ProviderError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    if (options.cause !== undefined) this.cause = options.cause
    if (options.details !== undefined) this.details = options.details
  }
}

export function errorMessage(error) {
  if (error instanceof Error) {
    const code = typeof error.code === 'string' ? error.code : ''
    return code && !error.message.includes(code) ? `${error.message} (${code})` : error.message
  }
  return String(error)
}

export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function assertKnownKeys(value, allowed, where) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new ProviderError(
      'E_PROVIDER_CONFIG',
      `${where} 含未知字段：${unknown.join('、')}；允许的字段：${allowed.join('、')}`,
    )
  }
}

export function pickInteger(value, key, fallback, bounds, where) {
  const raw = value?.[key]
  if (raw === undefined) return fallback
  const { min, max } = bounds
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new ProviderError(
      'E_PROVIDER_CONFIG',
      `${where}.${key} 必须是 ${min}–${max} 的整数（得到：${JSON.stringify(raw)}）`,
    )
  }
  return raw
}

export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new ProviderError('E_ABORTED', typeof reason === 'string' ? reason : 'request aborted')
}

/**
 * Replace `${ENV_NAME}` references in one string. A reference to an unset
 * variable is a configuration error; literal text is left untouched. Error
 * messages only mention the variable name and field, never other values.
 */
export function expandEnvString(value, env, where) {
  if (typeof value !== 'string') return value
  return value.replace(ENV_REF, (_match, name) => {
    const resolved = env?.[name]
    if (resolved === undefined) {
      throw new ProviderError('E_PROVIDER_ENV', `环境变量 ${name} 未设置（${where} 引用了 \${${name}}）`)
    }
    return String(resolved)
  })
}

/** Recursively expand env references in strings, arrays and plain objects. */
export function expandEnvDeep(value, env, where) {
  if (typeof value === 'string') return expandEnvString(value, env, where)
  if (Array.isArray(value)) return value.map((item, index) => expandEnvDeep(item, env, `${where}[${index}]`))
  if (isObject(value)) {
    const result = {}
    for (const [key, item] of Object.entries(value)) result[key] = expandEnvDeep(item, env, `${where}.${key}`)
    return result
  }
  return value
}

/** Parse the `/pattern/flags` shorthand used in JSON configs. */
function parseRegexShorthand(value) {
  if (!value.startsWith('/')) return null
  const last = value.lastIndexOf('/')
  if (last <= 0) {
    throw new ProviderError('E_PROVIDER_CONFIG', `正则写法无效：${value.slice(0, 80)}（应为 /pattern/flags）`)
  }
  const source = value.slice(1, last)
  const flags = value.slice(last + 1)
  return { source, flags }
}

function compilePattern(entry, where) {
  let source
  let flags = ''
  if (typeof entry === 'string') {
    if (entry.trim().length === 0) {
      throw new ProviderError('E_PROVIDER_CONFIG', `${where} 的状态匹配项不能为空字符串`)
    }
    const shorthand = parseRegexShorthand(entry)
    if (shorthand) {
      source = shorthand.source
      flags = shorthand.flags
    } else {
      return { kind: 'literal', value: entry.trim().toLowerCase() }
    }
  } else if (isObject(entry)) {
    if (typeof entry.regex !== 'string' || entry.regex.length === 0) {
      throw new ProviderError('E_PROVIDER_CONFIG', `${where} 的对象形式需要非空 regex 字符串`)
    }
    source = entry.regex
    if (entry.flags !== undefined) {
      if (typeof entry.flags !== 'string') throw new ProviderError('E_PROVIDER_CONFIG', `${where}.flags 必须是字符串`)
      flags = entry.flags
    }
  } else {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 的状态匹配项必须是字符串、{regex, flags} 或它们的数组`)
  }
  if (!/^[imsu]*$/.test(flags)) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 的正则 flags 只允许 i、m、s、u（得到：${flags || '(空)'}）`)
  }
  try {
    // Validate eagerly; a fresh RegExp is compiled per test so `lastIndex` never leaks.
    new RegExp(source, flags)
  } catch (error) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 的正则无效：${errorMessage(error)}`)
  }
  return { kind: 'regex', source, flags }
}

/**
 * Validate and normalize a provider `states` object. Returns arrays of
 * compiled pattern descriptors. At least connected + disconnected are needed.
 */
export function compileStates(raw, where = 'states') {
  if (!isObject(raw)) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 必须是对象，映射 connected/disconnected/connecting/disconnecting 到字符串或正则列表`)
  }
  for (const key of Object.keys(raw)) {
    if (!CANONICAL_STATES.includes(key)) {
      throw new ProviderError(
        'E_PROVIDER_CONFIG',
        `${where}.${key} 不是合法状态键；只允许 ${CANONICAL_STATES.join('、')}`,
      )
    }
  }
  const compiled = {}
  for (const state of CANONICAL_STATES) {
    if (raw[state] === undefined) {
      if (state === 'connected' || state === 'disconnected') {
        throw new ProviderError('E_PROVIDER_CONFIG', `${where}.${state} 是必填项`)
      }
      compiled[state] = []
      continue
    }
    const value = raw[state]
    const list = Array.isArray(value) ? value : [value]
    if (list.length === 0) throw new ProviderError('E_PROVIDER_CONFIG', `${where}.${state} 至少需要一个匹配项`)
    compiled[state] = list.map((entry, index) => compilePattern(entry, `${where}.${state}[${index}]`))
  }
  return compiled
}

function matchesPattern(pattern, line) {
  if (pattern.kind === 'literal') return line.trim().toLowerCase() === pattern.value
  return new RegExp(pattern.source, pattern.flags).test(line.trim())
}

/**
 * Map raw status output to a canonical state. Plain strings match a whole
 * trimmed line (case-insensitive); regexes are tested against each trimmed
 * line. Returns "unknown" when nothing matches.
 */
function isCompiledStates(states) {
  return (
    isObject(states)
    && Array.isArray(states.connected)
    && states.connected.length > 0
    && isObject(states.connected[0])
    && typeof states.connected[0].kind === 'string'
  )
}

export function parseStateText(text, states) {
  const compiled = isCompiledStates(states) ? states : compileStates(states)
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  for (const state of STATE_MATCH_ORDER) {
    for (const pattern of compiled[state] ?? []) {
      if (lines.some((line) => matchesPattern(pattern, line))) return state
    }
  }
  return 'unknown'
}

/** Resolve a dotted/bracket JSON path such as `data.state` or `items[0].ip`. */
export function readJsonPath(value, path) {
  if (path === undefined || path === null || path === '') return value
  if (typeof path !== 'string') return undefined
  const tokens = []
  const pattern = /\[(\d+)\]|([^.[\]]+)/g
  let match
  while ((match = pattern.exec(path)) !== null) {
    if (match[1] !== undefined) tokens.push(Number(match[1]))
    else tokens.push(match[2])
  }
  let current = value
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined
    if (typeof token === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[token]
    } else {
      if (typeof current !== 'object' || !(token in current)) return undefined
      current = current[token]
    }
  }
  return current
}

/**
 * Poll a state reader until one of `targets` is observed or the timeout
 * elapses. Reader errors are remembered and retried; the final failure
 * message includes the last state or error.
 */
export async function waitForProviderState(readState, targets, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : 15000
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(50, options.pollMs) : 500
  const label = options.label ?? '当前 VPN'
  const deadline = Date.now() + timeoutMs
  let lastState = null
  let lastError = null
  for (;;) {
    try {
      lastState = await readState()
      lastError = null
      if (targets.includes(lastState)) return lastState
    } catch (error) {
      lastError = errorMessage(error)
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(pollMs, remaining), options.signal)
  }
  const detail = lastError ? `读取状态失败：${lastError}` : `最后状态：${lastState ?? '未知'}`
  throw new ProviderError(
    'E_PROVIDER_STATE_TIMEOUT',
    `${label}在 ${timeoutMs} ms 内未进入 ${targets.join('/')} 状态（${detail}）`,
  )
}

/** Normalize a state value from a module provider to the canonical set. */
export function normalizeReturnedState(value, where = 'module provider') {
  const state = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!KNOWN_STATES.has(state)) {
    throw new ProviderError('E_PROVIDER_STATE', `${where} 返回了无法识别的状态：${String(value).slice(0, 80) || '(空)'}`)
  }
  return state
}
