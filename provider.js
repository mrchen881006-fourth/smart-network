/**
 * Provider configuration for the smart-network product.
 *
 * A provider is the only thing that knows how to talk to a particular VPN.
 * Three types are supported:
 *   - command: declarative CLI adapter (execFile, never a shell)
 *   - http:    declarative HTTP API adapter (env-expanded headers, JSON paths)
 *   - module:  user-supplied module exporting createProvider(config, helpers)
 *
 * This product ships no built-in provider and no default VPN binary path.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ProviderError, errorMessage, isObject, nonEmptyString } from './providers/shared.js'
import { validateCommandProvider, createCommandProvider, COMMAND_DEFAULTS } from './providers/command.js'
import { validateHttpProvider, createHttpProvider, HTTP_DEFAULTS } from './providers/http.js'
import { validateModuleProvider, createModuleProvider } from './providers/module.js'

export { ProviderError }
export const PROVIDER_SCHEMA = 'smart-network.provider/1'
export const PROVIDER_TYPES = ['command', 'http', 'module']

export const PROVIDER_HINT = [
  '尚未配置 VPN provider。',
  '运行 `smart-network provider set --file <provider.json>` 可从示例接入任意 CLI / HTTP API / 模块；',
  '示例见仓库 examples/providers/（command.example.json、http.example.json、module.example.json）。',
  '未配置时：plan/needs、直连 fetch、proxy 的直连流量与 PAC 仍可用；命中 VPN 规则的请求会明确失败而不会假装直连。',
].join(' ')

/** Network home: SMART_NETWORK_HOME or ~/.smart-network (holds provider.json + runtime/). */
export function networkHome(env = process.env) {
  const override = typeof env?.SMART_NETWORK_HOME === 'string' ? env.SMART_NETWORK_HOME.trim() : ''
  return override ? resolve(override) : join(homedir(), '.smart-network')
}

export function defaultProviderPath(env = process.env) {
  return join(networkHome(env), 'provider.json')
}

export function defaultStateDir(env = process.env) {
  return join(networkHome(env), 'runtime')
}

/**
 * Resolve which provider file a CLI invocation should read.
 * Precedence: --provider > SMART_NETWORK_PROVIDER > ~/.smart-network/provider.json.
 */
export function resolveProviderSource(providerOption, env = process.env) {
  if (providerOption !== undefined && providerOption !== null) {
    if (!nonEmptyString(providerOption)) {
      throw new ProviderError('E_PROVIDER_CONFIG', '--provider 需要一个非空的配置文件路径')
    }
    return { path: resolve(providerOption.trim()), fromDefault: false, source: 'cli' }
  }
  const fromEnv = typeof env?.SMART_NETWORK_PROVIDER === 'string' ? env.SMART_NETWORK_PROVIDER.trim() : ''
  if (fromEnv) return { path: resolve(fromEnv), fromDefault: false, source: 'env' }
  return { path: defaultProviderPath(env), fromDefault: true, source: 'default' }
}

/** Validate raw provider JSON and return a normalized, JSON-serializable config. */
export function validateProviderConfig(raw, options = {}) {
  const context = {
    baseDir: options.baseDir ?? process.cwd(),
    defaults: options.defaults ?? {},
    env: options.env ?? process.env,
  }
  if (!isObject(raw)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider 配置必须是一个 JSON 对象')
  }
  if (raw.schema !== PROVIDER_SCHEMA) {
    throw new ProviderError(
      'E_PROVIDER_CONFIG',
      `provider.schema 必须为 "${PROVIDER_SCHEMA}"（得到：${JSON.stringify(raw.schema)}）`,
    )
  }
  switch (raw.type) {
    case 'command':
      return validateCommandProvider(raw, context)
    case 'http':
      return validateHttpProvider(raw, context)
    case 'module':
      return validateModuleProvider(raw, context)
    default:
      throw new ProviderError(
        'E_PROVIDER_CONFIG',
        `provider.type 必须是 ${PROVIDER_TYPES.join(' / ')} 之一（得到：${JSON.stringify(raw.type)}）`,
      )
  }
}

/** Parse provider JSON text. `baseDir` anchors relative modulePath/cwd values. */
export function parseProviderConfigText(text, options = {}) {
  let raw
  try {
    raw = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new ProviderError('E_PROVIDER_CONFIG', `provider 配置不是合法 JSON：${errorMessage(error)}`, { cause: error })
  }
  return validateProviderConfig(raw, options)
}

/** Load and validate a provider JSON file. */
export function loadProviderConfigFile(filePath, options = {}) {
  const path = resolve(filePath)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ProviderError('E_PROVIDER_NOT_FOUND', `找不到 provider 配置文件：${path}`, { cause: error })
    }
    throw new ProviderError('E_PROVIDER_READ', `无法读取 provider 配置文件 ${path}：${errorMessage(error)}`, { cause: error })
  }
  return parseProviderConfigText(text, { ...options, baseDir: options.baseDir ?? dirname(path) })
}

/** Instantiate a validated provider config. */
export async function createProvider(config, helpers = {}) {
  switch (config?.type) {
    case 'command':
      return createCommandProvider(config, helpers)
    case 'http':
      return createHttpProvider(config, helpers)
    case 'module':
      return createModuleProvider(config, helpers)
    default:
      throw new ProviderError('E_PROVIDER_CONFIG', `未知 provider 类型：${JSON.stringify(config?.type)}`)
  }
}

/** Public, non-secret metadata for status/CLI output. */
export function providerInfo(config, source = {}) {
  return {
    configured: true,
    source: source.source ?? 'file',
    ...(source.path ? { path: source.path } : {}),
    type: config.type,
    name: config.name ?? config.type,
    schema: config.schema,
    ...(config.description ? { description: config.description } : {}),
  }
}

export { COMMAND_DEFAULTS, HTTP_DEFAULTS }
