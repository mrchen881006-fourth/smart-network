/**
 * "command" provider adapter: any VPN controllable through a CLI.
 *
 * The executable is invoked directly with execFile (never through a shell) and
 * the argument arrays come only from the user's provider configuration. The
 * adapter only runs the configured status/connect/disconnect/ip commands; it
 * never edits VPN profiles, regions, protocols or system network settings.
 */
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import {
  CANONICAL_STATES,
  ProviderError,
  assertKnownKeys,
  compileStates,
  errorMessage,
  expandEnvDeep,
  isObject,
  nonEmptyString,
  parseStateText,
  pickInteger,
  waitForProviderState,
} from './shared.js'

export const COMMAND_DEFAULTS = {
  timeoutMs: 10000,
  connectTimeoutMs: 45000,
  disconnectTimeoutMs: 15000,
  pollMs: 500,
}

const ALLOWED_KEYS = [
  'schema', 'type', 'name', 'description', 'command', 'commands', 'states',
  'timeoutMs', 'connectTimeoutMs', 'disconnectTimeoutMs', 'pollMs', 'cwd', 'env',
]
const ALLOWED_COMMAND_KEYS = ['status', 'connect', 'disconnect', 'ip']
const REQUIRED_COMMANDS = ['status', 'connect', 'disconnect']

function validateArgArray(value, where) {
  if (!Array.isArray(value)) {
    throw new ProviderError('E_PROVIDER_CONFIG', `${where} 必须是字符串数组（直接传给 execFile 的参数）`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.includes('\u0000')) {
      throw new ProviderError('E_PROVIDER_CONFIG', `${where}[${index}] 必须是不含 NUL 的字符串`)
    }
    return item
  })
}

export function validateCommandProvider(raw, context = {}) {
  const defaults = { ...COMMAND_DEFAULTS, ...(context.defaults ?? {}) }
  const baseDir = context.baseDir ?? process.cwd()
  assertKnownKeys(raw, ALLOWED_KEYS, 'provider')
  if (!nonEmptyString(raw.command)) {
    throw new ProviderError(
      'E_PROVIDER_CONFIG',
      'command 类型需要顶层 command：可直接执行的程序路径或命令名（例如 "myvpnctl" 或 "C:\\\\Program Files\\\\MyVPN\\\\myvpn.exe"）',
    )
  }
  if (raw.command.includes('\u0000')) throw new ProviderError('E_PROVIDER_CONFIG', 'provider.command 不能含 NUL')
  if (raw.name !== undefined && !nonEmptyString(raw.name)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.name 必须是非空字符串')
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new ProviderError('E_PROVIDER_CONFIG', 'provider.description 必须是字符串')
  }
  const commandsRaw = raw.commands
  if (!isObject(commandsRaw)) {
    throw new ProviderError('E_PROVIDER_CONFIG', 'command 类型需要 commands 对象（status/connect/disconnect/ip，各为参数数组）')
  }
  assertKnownKeys(commandsRaw, ALLOWED_COMMAND_KEYS, 'provider.commands')
  const commands = {}
  for (const key of REQUIRED_COMMANDS) {
    if (commandsRaw[key] === undefined) {
      throw new ProviderError('E_PROVIDER_CONFIG', `provider.commands.${key} 是必填项（字符串数组，可为空数组）`)
    }
    commands[key] = validateArgArray(commandsRaw[key], `provider.commands.${key}`)
  }
  if (commandsRaw.ip !== undefined) commands.ip = validateArgArray(commandsRaw.ip, 'provider.commands.ip')

  compileStates(raw.states, 'provider.states')
  const states = {}
  for (const state of CANONICAL_STATES) {
    if (raw.states[state] !== undefined) {
      states[state] = Array.isArray(raw.states[state]) ? raw.states[state] : [raw.states[state]]
    }
  }

  let env
  if (raw.env !== undefined) {
    if (!isObject(raw.env)) throw new ProviderError('E_PROVIDER_CONFIG', 'provider.env 必须是字符串键值对象')
    env = {}
    for (const [key, value] of Object.entries(raw.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new ProviderError('E_PROVIDER_CONFIG', `provider.env 的键不合法：${key}`)
      }
      if (typeof value !== 'string') {
        throw new ProviderError('E_PROVIDER_CONFIG', `provider.env.${key} 必须是字符串（可引用 \${ENV_NAME}，在运行时展开）`)
      }
      env[key] = value
    }
  }

  let cwd
  if (raw.cwd !== undefined) {
    if (!nonEmptyString(raw.cwd)) throw new ProviderError('E_PROVIDER_CONFIG', 'provider.cwd 必须是非空路径字符串')
    cwd = resolve(baseDir, raw.cwd)
  }

  const normalized = {
    schema: 'smart-network.provider/1',
    type: 'command',
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    command: raw.command,
    commands,
    states,
    timeoutMs: pickInteger(raw, 'timeoutMs', defaults.timeoutMs, { min: 100, max: 300000 }, 'provider'),
    connectTimeoutMs: pickInteger(raw, 'connectTimeoutMs', defaults.connectTimeoutMs, { min: 100, max: 300000 }, 'provider'),
    disconnectTimeoutMs: pickInteger(raw, 'disconnectTimeoutMs', defaults.disconnectTimeoutMs, { min: 100, max: 300000 }, 'provider'),
    pollMs: pickInteger(raw, 'pollMs', defaults.pollMs, { min: 10, max: 10000 }, 'provider'),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
  }
  return normalized
}

export function createCommandProvider(config, helpers = {}) {
  const env = helpers.env ?? process.env
  const states = compileStates(config.states)
  const commandLabel = (args) => [config.command, ...args].join(' ')

  function run(key, timeoutMs) {
    const args = config.commands[key]
    if (args === undefined) return Promise.resolve({ stdout: '', stderr: '' })
    let childEnv
    try {
      childEnv = { ...process.env, ...expandEnvDeep(config.env ?? {}, env, 'provider.env') }
    } catch (error) {
      return Promise.reject(error)
    }
    return new Promise((resolvePromise, rejectPromise) => {
      execFile(
        config.command,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          encoding: 'utf8',
          cwd: config.cwd,
          env: childEnv,
        },
        (error, stdout, stderr) => {
          if (error) {
            const code = error.code
            const detail = [String(stderr ?? '').trim(), String(stdout ?? '').trim()].filter(Boolean).join(' | ').slice(0, 300)
            if (error.killed || code === 'ETIMEDOUT') {
              rejectPromise(new ProviderError(
                'E_PROVIDER_TIMEOUT',
                `命令执行超时（${timeoutMs} ms）：${commandLabel(args)}`,
                { cause: error },
              ))
              return
            }
            if (code === 'ENOENT') {
              rejectPromise(new ProviderError(
                'E_PROVIDER_COMMAND',
                `找不到可执行文件 ${config.command}（命令：${commandLabel(args)}）。请确认已安装并在 PATH 中；Windows 请填 .exe 等可直接执行的文件，不要使用 .cmd/.bat（本工具不经 shell）。`,
                { cause: error },
              ))
              return
            }
            if (code === 'EACCES' || code === 'EINVAL' || code === 'EPERM') {
              rejectPromise(new ProviderError(
                'E_PROVIDER_COMMAND',
                `无法直接执行 ${config.command}（命令：${commandLabel(args)}，${code}）。请检查执行权限；Windows 请使用 .exe 而不是 .cmd/.bat（本工具不经 shell）。`,
                { cause: error },
              ))
              return
            }
            rejectPromise(new ProviderError(
              'E_PROVIDER_COMMAND',
              `命令失败（退出码 ${code ?? '未知'}）：${commandLabel(args)}${detail ? `：${detail}` : ''}`,
              { cause: error },
            ))
            return
          }
          resolvePromise({ stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() })
        },
      )
    })
  }

  async function getState() {
    const { stdout, stderr } = await run('status', config.timeoutMs)
    let state = parseStateText(stdout, states)
    if (state === 'unknown' && stderr) state = parseStateText(stderr, states)
    if (state === 'unknown') {
      const snippet = (stdout || stderr || '(空输出)').slice(0, 200)
      throw new ProviderError(
        'E_PROVIDER_STATE',
        `无法从状态命令输出识别当前 VPN 状态（命令：${commandLabel(config.commands.status)}）：${snippet}。请检查 provider.states 映射。`,
      )
    }
    return state
  }

  async function getIp() {
    if (!config.commands.ip) return null
    const { stdout } = await run('ip', config.timeoutMs)
    const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    if (!first || /^unknown$/i.test(first)) return null
    return first
  }

  async function connect() {
    const startedAt = Date.now()
    await run('connect', config.connectTimeoutMs)
    const remaining = config.connectTimeoutMs - (Date.now() - startedAt)
    await waitForProviderState(() => getState(), ['connected'], {
      timeoutMs: Math.max(100, remaining),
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
    let commandError = null
    try {
      await run('disconnect', config.disconnectTimeoutMs)
    } catch (error) {
      commandError = error
    }
    if (commandError) {
      let after = null
      try {
        after = await getState()
      } catch {
        after = null
      }
      if (after === 'disconnected') return 'disconnected'
      throw new ProviderError(
        'E_PROVIDER_DISCONNECT',
        `断开命令失败：${errorMessage(commandError)}${after ? `；当前状态：${after}` : ''}`,
        { cause: commandError },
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
    type: 'command',
    name: config.name ?? 'command',
    getState,
    getIp,
    connect,
    disconnect,
  }
}
