/**
 * "http" provider adapter: any VPN controllable through an HTTP API.
 *
 * Endpoints are declarative. `${ENV_NAME}` references in url, headers and body
 * are expanded from the environment at request time, so tokens stay out of the
 * provider file. Redirects are not followed (a 3xx is an error), and error
 * messages never include expanded header values.
 */
import {
  ProviderError,
  assertKnownKeys,
  compileStates,
  errorMessage,
  expandEnvDeep,
  expandEnvString,
  isObject,
  nonEmptyString,
  parseStateText,
  pickInteger,
  readJsonPath,
  waitForProviderState,
} from './shared.js'

export const HTTP_DEFAULTS = {
  timeoutMs: 10000,
  connectTimeoutMs: 45000,
  disconnectTimeoutMs: 15000,
  pollMs: 500,
}

const ALLOWED_KEYS = [
  'schema', 'type', 'name', 'description', 'endpoints', 'states',
  'timeoutMs', 'connectTimeoutMs', 'disconnectTimeoutMs', 'pollMs',
]
const ENDPOINT_KEYS = ['url', 'method', 'headers', 'body', 'jsonPath']
const ENDPOINT_NAMES = ['status', 'connect', 'disconnect', 'ip']
const REQUIRED_ENDPOINTS = ['status', 'connect', 'disconnect']
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']
const ENV_REF = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function validateUrlTemplate(template, where) {
  if (!nonEmptyString(template)) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 必须是非空 URL 字符串（可含 \${ENV_NAME} 引用）`)
  }
  if (template.length > 8192 || /[\u0000-\u001f\u007f\s]/.test(template)) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 含空白或控制字符，或长度超过 8192`)
  }
  let parsed
  try {
    parsed = new URL(template.replace(ENV_REF, 'placeholder'))
  } catch {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 不是合法 URL：${template.slice(0, 160)}（可含 \${ENV_NAME} 引用）`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 只支持 http:// 或 https://`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 不要在 URL 中内嵌用户名或密码（token 请改用 headers 与 \${ENV_NAME}）`)
  }
  return template
}

function validateEndpoint(raw, name) {
  const where = `provider.endpoints.${name}`
  if (!isObject(raw)) throw new ProviderError('E_PROVIDER_CONFIG', `${where} 必须是对象`)
  assertKnownKeys(raw, ENDPOINT_KEYS, where)
  const url = validateUrlTemplate(raw.url, `${where}.url`)
  let method = 'GET'
  if (raw.method !== undefined) {
    if (typeof raw.method !== 'string' || !METHODS.includes(raw.method.toUpperCase())) {
      throw new ProviderError('E_PROVIDER_CONFIG', `${where}.method 只允许 ${METHODS.join('/')}（得到：${JSON.stringify(raw.method)}）`)
    }
    method = raw.method.toUpperCase()
  }
  let headers
  if (raw.headers !== undefined) {
    if (!isObject(raw.headers)) throw new ProviderError('E_PROVIDER_CONFIG', `${where}.headers 必须是字符串键值对象`)
    headers = {}
    for (const [key, value] of Object.entries(raw.headers)) {
      if (!HEADER_NAME.test(key)) throw new ProviderError('E_PROVIDER_CONFIG', `${where}.headers 含非法 header 名：${JSON.stringify(key)}`)
      if (typeof value !== 'string' || /[\r\n\u0000]/.test(value)) {
        throw new ProviderError('E_PROVIDER_CONFIG', `${where}.headers.${key} 必须是单行字符串（可引用 \${ENV_NAME}）`)
      }
      headers[key] = value
    }
  }
  if (raw.body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where}.body 不能与 ${method} 一起使用`)
  }
  let jsonPath
  if (raw.jsonPath !== undefined) {
    if (!nonEmptyString(raw.jsonPath)) throw new ProviderError('E_PROVIDER_CONFIG', `${where}.jsonPath 必须是非空字符串（例如 "data.state"）`)
    jsonPath = raw.jsonPath.trim()
  }
  return {
    url,
    method,
    ...(headers !== undefined ? { headers } : {}),
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    ...(jsonPath !== undefined ? { jsonPath } : {}),
  }
}

export function validateHttpProvider(raw, context = {}) {
  const defaults = { ...HTTP_DEFAULTS, ...(context.defaults ?? {}) }
  assertKnownKeys(raw, ALLOWED_KEYS, 'provider')
  if (raw.name !== undefined && !nonEmptyString(raw.name)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.name 必须是非空字符串')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.description 必须是字符串')
  }
  if (!isObject(raw.endpoints)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'http 类型需要 endpoints 对象（status/connect/disconnect/ip）')
  }
  assertKnownKeys(raw.endpoints, ENDPOINT_NAMES, 'provider.endpoints')
  const endpoints = {}
  for (const name of REQUIRED_ENDPOINTS) {
    if (raw.endpoints[name] === undefined) {
      throw new ProviderError('E_PROVIDER_CONFIG', `provider.endpoints.${name} 是必填项`)
    }
    endpoints[name] = validateEndpoint(raw.endpoints[name], name)
  }
  if (raw.endpoints.ip !== undefined) endpoints.ip = validateEndpoint(raw.endpoints.ip, 'ip')

  compileStates(raw.states, 'provider.states')
  const states = {}
  for (const state of ['connected', 'disconnected', 'connecting', 'disconnecting']) {
    if (raw.states[state] !== undefined) {
      states[state] = Array.isArray(raw.states[state]) ? raw.states[state] : [raw.states[state]]
    }
  }

  return {
    schema: 'smart-network.provider/1',
    type: 'http',
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    endpoints,
    states,
    timeoutMs: pickInteger(raw, 'timeoutMs', defaults.timeoutMs, { min: 100, max: 300000 }, 'provider'),
    connectTimeoutMs: pickInteger(raw, 'connectTimeoutMs', defaults.connectTimeoutMs, { min: 100, max: 300000 }, 'provider'),
    disconnectTimeoutMs: pickInteger(raw, 'disconnectTimeoutMs', defaults.disconnectTimeoutMs, { min: 100, max: 300000 }, 'provider'),
    pollMs: pickInteger(raw, 'pollMs', defaults.pollMs, { min: 10, max: 10000 }, 'provider'),
  }
}

function snippetOf(text, max = 200) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function createHttpProvider(config, helpers = {}) {
  const env = helpers.env ?? process.env
  const fetchImpl = helpers.fetchImpl ?? ((url, init) => globalThis.fetch(url, init))
  const states = compileStates(config.states)

  async function request(name, timeoutMs) {
    const endpoint = config.endpoints[name]
    if (!endpoint) return null
    const where = `provider.endpoints.${name}`
    const url = expandEnvString(endpoint.url, env, `${where}.url`)
    const headers = endpoint.headers ? expandEnvDeep(endpoint.headers, env, `${where}.headers`) : {}
    const body = endpoint.body !== undefined ? expandEnvDeep(endpoint.body, env, `${where}.body`) : undefined
    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
    if (body !== undefined && !hasContentType) headers['content-type'] = 'application/json'
    const method = endpoint.method
    const label = `${method} ${endpoint.url}`

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new ProviderError('E_PROVIDER_TIMEOUT', `HTTP provider 请求超时（${timeoutMs} ms）：${label}`))
    }, timeoutMs)
    timer.unref?.()
    try {
      let response
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw new ProviderError('E_PROVIDER_TIMEOUT', `HTTP provider 请求超时（${timeoutMs} ms）：${label}`, { cause: error })
        }
        const cause = error?.cause?.code || error?.cause?.message || errorMessage(error)
        throw new ProviderError('E_PROVIDER_HTTP', `HTTP provider 请求失败（${label}）：${cause}`, { cause: error })
      }
      let text
      try {
        text = await response.text()
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw new ProviderError('E_PROVIDER_TIMEOUT', `HTTP provider 读取响应超时（${timeoutMs} ms）：${label}`, { cause: error })
        }
        throw new ProviderError('E_PROVIDER_HTTP', `读取 HTTP provider 响应失败（${label}）：${errorMessage(error)}`, { cause: error })
      }
      if (text.length > 1024 * 1024) text = text.slice(0, 1024 * 1024)
      if (response.status < 200 || response.status >= 300) {
        const snippet = snippetOf(text)
        throw new ProviderError(
          'E_PROVIDER_HTTP_STATUS',
          `HTTP provider 接口 ${label} 返回 HTTP ${response.status}${snippet ? `：${snippet}` : ''}`,
        )
      }
      return { text, status: response.status }
    } finally {
      clearTimeout(timer)
    }
  }

  function jsonField(endpoint, text, label) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new ProviderError('E_PROVIDER_PARSE', `${label} 响应不是合法 JSON，无法读取 jsonPath "${endpoint.jsonPath}"：${errorMessage(error)}`)
    }
    const value = readJsonPath(parsed, endpoint.jsonPath)
    if (value === undefined) {
      throw new ProviderError('E_PROVIDER_PARSE', `${label} 响应的 JSON 中不存在路径 "${endpoint.jsonPath}"`)
    }
    return value
  }

  async function getState() {
    const endpoint = config.endpoints.status
    const { text } = await request('status', config.timeoutMs)
    let raw = text
    if (endpoint.jsonPath) {
      const value = jsonField(endpoint, text, 'status')
      if (value === null || value === undefined) {
        throw new ProviderError('E_PROVIDER_STATE', `status 响应的 jsonPath "${endpoint.jsonPath}" 为 null；无法判断 VPN 状态`)
      }
      if (typeof value === 'object') {
        throw new ProviderError('E_PROVIDER_STATE', `status 响应的 jsonPath "${endpoint.jsonPath}" 不是标量，无法映射为状态`)
      }
      raw = String(value)
    }
    const state = parseStateText(raw, states)
    if (state === 'unknown') {
      throw new ProviderError(
        'E_PROVIDER_STATE',
        `无法从 status 响应识别当前 VPN 状态：${snippetOf(endpoint.jsonPath ? raw : text) || '(空响应)'}。请检查 provider.states 映射${endpoint.jsonPath ? '' : '，或为 status 端点配置 jsonPath'}。`,
      )
    }
    return state
  }

  async function getIp() {
    const endpoint = config.endpoints.ip
    if (!endpoint) return null
    const { text } = await request('ip', config.timeoutMs)
    let raw = text
    if (endpoint.jsonPath) {
      const value = jsonField(endpoint, text, 'ip')
      if (value === null || value === undefined) return null
      if (typeof value === 'object') {
        throw new ProviderError('E_PROVIDER_PARSE', `ip 响应的 jsonPath "${endpoint.jsonPath}" 不是标量`)
      }
      raw = String(value)
    }
    const first = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    if (!first || /^unknown$/i.test(first)) return null
    return first
  }

  async function connect() {
    await request('connect', config.timeoutMs)
    await waitForProviderState(() => getState(), ['connected'], {
      timeoutMs: config.connectTimeoutMs,
      pollMs: config.pollMs,
      label: '当前 VPN ',
    })
    return 'connected'
  }

  async function disconnect() {
    let state = null
    try {
      state = await getState()
    } catch {
      state = null
    }
    if (state === 'disconnected') return 'disconnected'
    const startedAt = Date.now()
    let requestError = null
    try {
      await request('disconnect', config.timeoutMs)
    } catch (error) {
      requestError = error
    }
    if (requestError) {
      let after = null
      try {
        after = await getState()
      } catch {
        after = null
      }
      if (after === 'disconnected') return 'disconnected'
      throw new ProviderError(
        'E_PROVIDER_DISCONNECT',
        `断开请求失败：${errorMessage(requestError)}${after ? `；当前状态：${after}` : ''}`,
        { cause: requestError },
      )
    }
    const remaining = config.disconnectTimeoutMs - (Date.now() - startedAt)
    await waitForProviderState(() => getState(), ['disconnected'], {
      timeoutMs: Math.max(100, remaining),
      pollMs: config.pollMs,
      label: '当前 VPN ',
    })
    return 'disconnected'
  }

  return {
    type: 'http',
    name: config.name ?? 'http',
    getState,
    getIp,
    connect,
    disconnect,
  }
}
