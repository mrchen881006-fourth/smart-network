/**
 * "module" provider adapter: an escape hatch for VPNs whose control surface
 * does not fit the declarative command/HTTP shapes.
 *
 * The module exports `createProvider(config, helpers)` (sync or async) and
 * returns `{ getState, connect, disconnect, getIp? }`. Module code runs with
 * the user's privileges, so only point `modulePath` at code you trust.
 */
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ProviderError,
  assertKnownKeys,
  delay,
  errorMessage,
  isObject,
  nonEmptyString,
  normalizeReturnedState,
} from './shared.js'

const ALLOWED_KEYS = ['schema', 'type', 'name', 'description', 'modulePath', 'options']

export function validateModuleProvider(raw, context = {}) {
  const baseDir = context.baseDir ?? process.cwd()
  assertKnownKeys(raw, ALLOWED_KEYS, 'provider')
  if (!nonEmptyString(raw.modulePath)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'module 类型需要 modulePath（指向导出 createProvider 的 .mjs/.js/.cjs 文件的路径）')
  }
  if (raw.name !== undefined && !nonEmptyString(raw.name)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.name 必须是非空字符串')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.description 必须是字符串')
  }
  if (raw.options !== undefined && !isObject(raw.options)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.options 必须是对象（原样传给 createProvider）')
  }
  const modulePath = resolve(baseDir, raw.modulePath)
  let stat = null
  try {
    stat = statSync(modulePath)
  } catch {
    stat = null
  }
  if (!stat || !stat.isFile()) {
    throw new ProviderError('E_PROVIDER_CONFIG', `modulePath 指向的文件不存在：${modulePath}（相对路径按 provider 配置文件所在目录解析）`)
  }
  let normalizedOptions
  if (raw.options !== undefined) {
    try {
      normalizedOptions = JSON.parse(JSON.stringify(raw.options))
    } catch (error) {
      throw new ProviderError('E_PROVIDER_CONFIG', `provider.options 必须可序列化为 JSON：${errorMessage(error)}`)
    }
  }
  return {
    schema: 'smart-network.provider/1',
    type: 'module',
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    modulePath,
    ...(normalizedOptions !== undefined ? { options: normalizedOptions } : {}),
  }
}

export async function createModuleProvider(config, helpers = {}) {
  if (!existsSync(config.modulePath)) {
    throw new ProviderError('E_PROVIDER_MODULE', `module provider 文件不存在：${config.modulePath}`)
  }
  let loaded
  try {
    loaded = await import(pathToFileURL(config.modulePath).href)
  } catch (error) {
    throw new ProviderError('E_PROVIDER_MODULE', `无法加载 module provider：${config.modulePath}：${errorMessage(error)}`, { cause: error })
  }
  const factory = typeof loaded.createProvider === 'function'
    ? loaded.createProvider
    : typeof loaded.default?.createProvider === 'function'
      ? loaded.default.createProvider
      : null
  if (!factory) {
    throw new ProviderError('E_PROVIDER_MODULE', `module provider 未导出 createProvider(config, helpers) 函数：${config.modulePath}`)
  }
  const env = helpers.env ?? process.env
  const moduleHelpers = {
    env,
    fetch: helpers.fetchImpl ?? ((url, init) => globalThis.fetch(url, init)),
    sleep: (ms) => delay(ms),
    log: typeof helpers.log === 'function' ? helpers.log : (message) => process.stderr.write(`[provider ${config.name ?? 'module'}] ${message}\n`),
  }
  const received = { ...config, options: config.options ?? {} }
  let instance
  try {
    instance = await factory(received, moduleHelpers)
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw new ProviderError('E_PROVIDER_MODULE', `module provider 的 createProvider 执行失败：${errorMessage(error)}`, { cause: error })
  }
  if (!isObject(instance)) {
    throw new ProviderError('E_PROVIDER_MODULE', 'module provider 的 createProvider 必须返回 { getState, connect, disconnect, getIp? } 对象')
  }
  for (const method of ['getState', 'connect', 'disconnect']) {
    if (typeof instance[method] !== 'function') {
      throw new ProviderError('E_PROVIDER_MODULE', `module provider 返回对象缺少 ${method}() 方法`)
    }
  }
  const label = `module provider（${config.name ?? config.modulePath}）`
  return {
    type: 'module',
    name: config.name ?? 'module',
    async getState() {
      return normalizeReturnedState(await instance.getState(), label)
    },
    async connect() {
      await instance.connect()
    },
    async disconnect() {
      await instance.disconnect()
    },
    async getIp() {
      if (typeof instance.getIp !== 'function') return null
      const value = await instance.getIp()
      if (value === null || value === undefined) return null
      const text = String(value).trim()
      if (!text || /^unknown$/i.test(text)) return null
      return text
    },
  }
}
