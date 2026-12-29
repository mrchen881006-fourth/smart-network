/**
 * Standalone CLI for the smart-network product.
 *
 * It reuses the exact same policy table, lease manager, provider abstraction
 * and engine as the DSH plugin. The CLI never adds a second routing
 * implementation: it only parses arguments, prints Chinese/JSON output, and
 * maps failures to exit codes.
 *
 * Exit codes: 0 success; 1 execution/provider/network failure; 2 usage error.
 * No command ever edits the system proxy, DNS, routes, adapters, or VPN
 * region/protocol/settings.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadPolicy } from './policy.js'
import { SmartNetworkEngine, normalizeConfig } from './engine.js'
import { SmartNetworkError, errorMessage } from './errors.js'
import {
  PROVIDER_HINT,
  ProviderError,
  createProvider,
  defaultProviderPath,
  loadProviderConfigFile,
  parseProviderConfigText,
  providerInfo,
  resolveProviderSource,
} from './provider.js'
import { generatePac, parseProxyAddress, vpnDomains } from './pac.js'
import { SmartNetworkProxy } from './proxy.js'

const POLICY_PATH = fileURLToPath(new URL('./policy.json', import.meta.url))
const PACKAGE_PATH = fileURLToPath(new URL('./package.json', import.meta.url))
const packageJson = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8'))
export const VERSION = String(packageJson.version ?? '0.0.0')

const COMMANDS = new Set(['status', 'needs', 'plan', 'fetch', 'provider', 'proxy', 'pac', 'doctor'])
const PROVIDER_ACTIONS = new Set(['show', 'set', 'test'])
const USAGE_ERROR_CODES = new Set([
  'E_USAGE',
  'E_UNKNOWN_NEED',
  'E_INVALID_TARGET',
  'E_TARGET_REQUIRED',
  'E_URL_REQUIRED',
  'E_PROXY_BIND',
])

const MODE_LABELS = {
  idle: '本地直连（VPN 未启动）',
  active: '国际通道临时租约中',
  external: '外部 VPN 已连接（本工具不接管）',
  degraded: 'VPN 状态不可用（本地直连不受影响）',
  release_pending: '当前 VPN 自动断开待确认',
  unconfigured: '未配置 VPN provider（查表/直连可用）',
}

function usage() {
  return [
    `smart-network ${VERSION} — 查表式智能网络独立 CLI（VPN 无关，provider 可插拔）`,
    '',
    '定位：本地/内网/国内/未知目标默认直连；只有命中海外规则的请求才临时租用',
    '      当前配置的 VPN provider，并在结束（含失败/取消）后断开本工具建立的连接。',
    '',
    '用法：',
    '  smart-network status [--json]',
    '  smart-network needs [--json]',
    '  smart-network plan <url> [--need <id>] [--json]',
    '  smart-network fetch <url> [--need <id>] [--json]',
    '  smart-network provider show [--json] [--provider <path>]',
    '  smart-network provider set --file <provider.json> [--json]',
    '  smart-network provider test [--json] [--provider <path>]',
    '  smart-network proxy [--port 8787] [--host 127.0.0.1] [--allow-remote] [--json]',
    '  smart-network pac [--proxy 127.0.0.1:8787] [-o smart.pac] [--json]',
    '  smart-network doctor [--json]',
    '  smart-network --help',
    '  smart-network --version',
    '',
    '命令：',
    '  status            只读查看当前模式、provider 与 VPN 状态；不连接、不断开',
    '  needs             列出内置查表规则（需求、路由、域名、示例）',
    '  plan <url>        仅查表，不发起网络请求、不改变 VPN 状态（无 provider 也可用）',
    '  fetch <url>       按查表结果执行一次只读 GET；命中国际规则时临时租用当前 VPN，',
    '                    并在结束（含失败/取消）时断开本工具建立的连接',
    '  provider show     显示当前 provider 的来源、路径与规范化配置（已校验）',
    '  provider set      校验 --file 指定的 JSON 并写入默认位置 ~/.smart-network/provider.json',
    '  provider test     只读测试 provider：读取状态与出口 IP；不会 connect/disconnect',
    '  proxy             启动本地 HTTP 代理（HTTP 转发 + HTTPS CONNECT 隧道）；',
    '                    按 hostname 查表，命中 VPN 规则的连接共享同一租约，最后一个连接',
    '                    结束后才断开；仅监听 127.0.0.1 并拒绝非本机客户端；不改系统代理',
    '  pac               根据策略生成 PAC 脚本：VPN 规则域名 -> PROXY 代理，其余 DIRECT；',
    '                    输出到 stdout 或 -o 文件',
    '  doctor            只读体检：Node 版本、策略、provider、状态目录、遗留租约、看门狗',
    '',
    '选项：',
    '  --need <id>       指定需求 ID（默认 auto）。仅 plan/fetch 可用：auto 按域名查表；',
    '                    显式国际需求只放行该需求白名单内的域名，其余默认直连',
    '  --provider <path> 指定 provider 配置文件（默认 ~/.smart-network/provider.json；',
    '                    也可用环境变量 SMART_NETWORK_PROVIDER）。fetch/status/doctor/',
    '                    provider show/test/proxy 可用',
    '  --file <path>     provider set 的源 JSON 文件；用 - 从标准输入读取',
    '  --port <n>        proxy 监听端口（默认 8787；0 表示由系统分配，便于测试）',
    '  --host <h>        proxy 监听地址（默认 127.0.0.1；非回环地址必须同时加 --allow-remote）',
    '  --allow-remote    显式允许 proxy 监听非回环地址并接受非本机客户端（默认不接受；',
    '                    会扩大暴露面，请只在可信网络使用并自行做好访问控制）',
    '  --proxy <h:p>     pac 输出的代理地址（默认 127.0.0.1:8787）',
    '  -o, --output <f>  pac 输出文件（默认 stdout；- 也表示 stdout）',
    '  --json            输出机器可读 JSON（失败时也向 stdout 输出 JSON 错误，stderr 为空）',
    '  -h, --help        显示本帮助',
    '  --version         显示版本',
    '',
    'Provider（核心抽象；本产品不内置任何 VPN）：',
    '  schema 为 "smart-network.provider/1"，type 三选一：',
    '    command  任意 CLI 可控 VPN：顶层 command + commands.{status,connect,disconnect,ip}',
    '             参数数组（execFile 直接执行，不经 shell）+ states 状态映射',
    '    http     任意 HTTP API 可控 VPN：endpoints.{status,connect,disconnect,ip}（url/',
    '             method/headers/body/jsonPath），headers 等可用 ${ENV_NAME} 引用凭据',
    '    module   特殊 VPN：modulePath 指向导出 createProvider(config, helpers) 的模块',
    '  示例见 examples/providers/：command.example.json、http.example.json、',
    '  module.example.json + module.example.mjs。',
    '  配置来源优先级：--provider > SMART_NETWORK_PROVIDER > ~/.smart-network/provider.json。',
    '  没有 provider 时：status=unconfigured；plan/needs 与直连 fetch 仍可用；',
    '  命中 VPN 规则的 fetch/代理请求会明确失败（不会假装直连）。',
    '',
    '环境变量（显式 config > 环境变量 > 内置默认）：',
    '  SMART_NETWORK_PROVIDER                 provider 配置文件路径',
    '  SMART_NETWORK_STATE_DIR                租约与看门狗日志目录',
    '                                         （默认 ~/.smart-network/runtime）',
    '  SMART_NETWORK_HOME                     同时改默认 provider.json 与 runtime 的根目录',
    '                                         （默认 ~/.smart-network；测试/便携可用）',
    '  SMART_NETWORK_POST_CONNECT_SETTLE_MS   连接确认后、首次请求前的稳定等待（600）',
    '  SMART_NETWORK_FETCH_RETRIES            VPN 路由网络级失败重试次数（1）',
    '  SMART_NETWORK_FETCH_RETRY_DELAY_MS     重试前等待毫秒数（800）',
    '  HTTP(S)_PROXY / ALL_PROXY              说明：本工具不读取、也不修改这些变量；',
    '                                         它们是“让其他软件走本地代理”的客户端侧配置',
    '',
    '退出码：',
    '  0  命令完成。status 显示 unconfigured/degraded 时仍返回 0，并如实报告',
    '  1  执行失败：网络/VPN/provider 错误、策略拦截的本地/内网目标、内部错误或中止',
    '  2  用法错误：未知命令/选项、缺少 URL、未知需求、非法目标格式、非法端口等',
    '',
    '安全边界：',
    '  - fetch 只发送 GET；不提供 POST、上传、长连接或流式下载。',
    '  - 本地、内网、私有地址、国内规则和未命中规则的公网目标默认直连；',
    '    本地/内网目标不代取（proxy 为通用转发：直连规则本地转发，VPN 规则不带租约）。',
    '  - 只有命中规则的 VPN 路由才可能临时连接当前配置的 VPN provider；若 VPN 已由其他',
    '    程序连接则沿用且绝不断开；只断开本工具租约建立的连接；外部已有连接不接管。',
    '  - 租约期间系统出口可能短暂经过 VPN：若 provider 建立的是系统级隧道，本机其他',
    '    程序的流量在那段时间也可能走 VPN；租约结束后只断开自己建立的那条连接。',
    '  - 不修改系统代理、DNS、路由、网卡，也不修改 VPN 的区域、协议或设置。',
    '  - 需要用户自行提供已安装/已登录/可非交互控制的 VPN（或任意 CLI/HTTP API/模块）。',
    '    本工具不提供账号、节点或订阅，也不用于绕过地区限制。',
    '',
    '示例：',
    '  smart-network provider set --file examples/providers/command.example.json',
    '  smart-network provider test',
    '  smart-network status',
    '  smart-network plan https://api.github.com/zen',
    '  smart-network plan https://www.baidu.com/',
    '  smart-network fetch https://www.baidu.com/',
    '  smart-network fetch https://checkip.amazonaws.com/ --need ip-check --json',
    '  smart-network proxy --port 8787',
    '  smart-network pac --proxy 127.0.0.1:8787 -o smart.pac',
    '  smart-network doctor --json',
    '',
  ].join('\n')
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : []
  let json = false
  let help = false
  let version = false
  let allowRemote = false
  let need
  let provider
  let file
  let port
  let host
  let proxy
  let output
  let endOfOptions = false
  const positionals = []
  const takeValue = (index, flag) => {
    if (index + 1 >= args.length) return { error: `${flag} 需要一个值。` }
    return { value: args[index + 1] }
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (endOfOptions) {
      positionals.push(arg)
      continue
    }
    if (arg === '--') {
      endOfOptions = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--version' || arg === '-V') {
      version = true
      continue
    }
    if (arg === '--allow-remote') {
      allowRemote = true
      continue
    }
    const valueFlags = [
      ['--need', 'need'],
      ['--provider', 'provider'],
      ['--file', 'file'],
      ['--port', 'port'],
      ['--host', 'host'],
      ['--proxy', 'proxy'],
      ['--output', 'output'],
      ['-o', 'output'],
    ]
    let matched = false
    for (const [flag, key] of valueFlags) {
      if (arg === flag) {
        const taken = takeValue(index, flag)
        if (taken.error) return { error: taken.error, json, positionals }
        if (key === 'need') need = taken.value
        else if (key === 'provider') provider = taken.value
        else if (key === 'file') file = taken.value
        else if (key === 'port') port = taken.value
        else if (key === 'host') host = taken.value
        else if (key === 'proxy') proxy = taken.value
        else output = taken.value
        index += 1
        matched = true
        break
      }
      if (arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1)
        if (key === 'need') need = value
        else if (key === 'provider') provider = value
        else if (key === 'file') file = value
        else if (key === 'port') port = value
        else if (key === 'host') host = value
        else if (key === 'proxy') proxy = value
        else output = value
        matched = true
        break
      }
    }
    if (matched) continue
    if (arg.startsWith('-')) return { error: `未知选项：${arg}`, json, positionals }
    positionals.push(arg)
  }
  return { json, help, version, allowRemote, need, provider, file, port, host, proxy, output, positionals }
}

function createDefaultEngine(env, overrides = {}) {
  const raw = overrides.provider !== undefined ? { provider: overrides.provider } : {}
  const config = normalizeConfig(raw, env)
  const policy = loadPolicy(POLICY_PATH)
  return new SmartNetworkEngine({ config, policy, env })
}

function usageError(message) {
  const error = new Error(message)
  error.code = 'E_USAGE'
  return error
}

function exitCodeFor(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  return USAGE_ERROR_CODES.has(code) ? 2 : 1
}

function errorCode(error) {
  return typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'E_INTERNAL'
}

function writeLine(write, text = '') {
  write(`${text}\n`)
}

function writeJson(write, payload) {
  write(`${JSON.stringify(payload, null, 2)}\n`)
}

function reportError(writeOut, writeErr, { json, command, error }) {
  const code = errorCode(error)
  const message = errorMessage(error)
  if (json) {
    writeJson(writeOut, { ok: false, command: command ?? null, error: { code, message } })
    return
  }
  writeLine(writeErr, `错误${command ? `（${command}）` : ''} [${code}]：${message}`)
  if (code === 'E_USAGE') writeLine(writeErr, '提示：运行 smart-network --help 查看用法。')
}

function formatTime(milliseconds) {
  if (!Number.isFinite(milliseconds)) return '未知'
  try {
    return new Date(milliseconds).toISOString()
  } catch {
    return '未知'
  }
}

function sourceLabel(source) {
  switch (source) {
    case 'cli': return '--provider'
    case 'env': return 'SMART_NETWORK_PROVIDER'
    case 'default': return '默认路径'
    case 'file': return '配置文件'
    case 'inline': return '内联配置'
    default: return source ?? '未知'
  }
}

function routeText(route) {
  if (route === 'vpn') return '国际通道（vpn，fetch 时临时租用当前 VPN provider）'
  if (route === 'direct') return '本地直连（direct）'
  return String(route)
}

function shortRouteText(route) {
  if (route === 'vpn') return '国际通道'
  if (route === 'direct') return '本地直连'
  if (route === 'auto') return '自动查表'
  return String(route)
}

function formatStatus(status) {
  const lines = ['智能网络状态']
  const mode = MODE_LABELS[status.mode] ?? status.mode
  lines.push(`  模式：${mode}（${status.mode}）`)
  if (status.summary) lines.push(`  说明：${status.summary}`)
  const provider = status.provider
  if (provider) {
    if (provider.configured) {
      lines.push(`  Provider：${provider.name ?? provider.type}（类型 ${provider.type}，来源 ${sourceLabel(provider.source)}${provider.path ? `，${provider.path}` : ''}）`)
    } else {
      lines.push(`  Provider：未就绪（${provider.reason ?? 'error'}，来源 ${sourceLabel(provider.source)}${provider.path ? `，${provider.path}` : ''}）`)
    }
  }
  if (status.vpnError) lines.push(`  当前 VPN 错误：${status.vpnError}`)
  if (provider && !provider.configured && provider.hint) lines.push(`  配置指引：${provider.hint}`)
  lines.push(`  当前 VPN 状态：${status.vpnState ?? '—'}`)
  lines.push(`  出口 IP：${status.vpnIp ?? '（未连接或不可用）'}`)
  lines.push(`  本工具持有 VPN 租约：${status.vpnOwnedByPlugin ? '是' : '否'}`)
  if (status.activeLease) {
    lines.push(`  当前租约：目标 ${status.activeLease.targetHost ?? '未知'} · 引用计数 ${status.activeLease.refCount ?? 1} · 开始 ${formatTime(status.activeLease.startedAt)} · 到期 ${formatTime(status.activeLease.expiresAt)}`)
  }
  const policy = status.policy
  if (policy?.needs) {
    lines.push(`  规则表：策略 v${policy.version} · 默认${policy.defaultRoute === 'direct' ? '直连' : ` ${policy.defaultRoute}`} · ${policy.needs.length} 项需求`)
  }
  const limits = status.limits
  if (limits) {
    lines.push(`  连接时序：连接超时 ${limits.connectTimeoutMs} ms · 连接后稳定等待 ${limits.postConnectSettleMs ?? 0} ms · 单次请求超时 ${limits.fetchTimeoutMs} ms · VPN 路由网络失败重试 ${limits.fetchRetries ?? 0} 次（间隔 ${limits.fetchRetryDelayMs ?? 0} ms） · 断开超时 ${limits.disconnectTimeoutMs ?? '?'} ms`)
  }
  const safety = status.safety
  if (safety) {
    lines.push(`  安全边界：不修改系统网络设置=${safety.networkSettingsModified === false ? '是' : '否'} · 本地始终直连=${safety.localAlwaysDirect ? '是' : '否'} · 未知默认直连=${safety.unknownDefaultsDirect ? '是' : '否'} · 只断自有租约=${safety.onlyDisconnectsOwnLease ? '是' : '否'} · 崩溃看门狗=${safety.crashWatchdog ? '开' : '关'}`)
  }
  return lines.join('\n')
}

function formatNeeds(policy) {
  const lines = [`路由表（策略 v${policy.version}，默认直连，共 ${policy.needs.length} 项需求）`]
  for (const need of policy.needs) {
    lines.push('')
    lines.push(`- ${need.id} [${shortRouteText(need.route)}] ${need.label.zh}`)
    lines.push(`  说明：${need.description.zh}`)
    const domainText = need.domains.length > 0
      ? `${need.domains.length} 条域名规则（${need.domains.slice(0, 3).join(', ')}${need.domains.length > 3 ? ', …' : ''}）`
      : '无域名规则（按目标域名自动查表）'
    lines.push(`  规则：${domainText}`)
    lines.push(`  示例：${need.example}`)
  }
  lines.push('')
  lines.push('提示：使用 smart-network plan <url> 只查表；使用 --json 查看完整域名列表。')
  return lines.join('\n')
}

function formatPlan(plan) {
  const lines = ['路由计划（仅查表，不发起网络请求、不改变 VPN 状态）']
  lines.push(`  目标：${plan.target?.url ?? '（未指定）'}`)
  lines.push(`  需求：${plan.needId} · ${plan.needLabel?.zh ?? ''}`)
  lines.push(`  路由：${routeText(plan.route)}`)
  lines.push(`  命中规则：${plan.matchedRule ?? '无'}`)
  lines.push(`  匹配方式：${plan.matchedBy ?? '无'}`)
  lines.push(`  原因码：${plan.reason}`)
  lines.push(`  说明：${plan.explanation}`)
  return lines.join('\n')
}

function formatFetch(result) {
  const lines = ['请求结果']
  if (result.summary) lines.push(`  摘要：${result.summary}`)
  const needLabel = result.needLabel?.zh ?? ''
  lines.push(`  路由：${routeText(result.route)} · 需求：${needLabel ? `${needLabel}（${result.needId}）` : result.needId}${result.matchedRule ? ` · 命中：${result.matchedRule}` : ''}`)
  if (result.request) lines.push(`  请求：${result.request.method} ${result.request.url}`)
  if (result.http) {
    const meta = [
      result.http.contentType || null,
      `${result.durationMs ?? '?'} ms`,
      result.body ? `${result.body.bytesRead} 字节` : null,
      result.fetchAttempts ? `${result.fetchAttempts} 次尝试` : null,
    ].filter(Boolean)
    lines.push(`  响应：HTTP ${result.http.status}${result.http.statusText ? ` ${result.http.statusText}` : ''} · ${meta.join(' · ')}`)
  }
  if (result.finalUrl) lines.push(`  最终地址：${result.finalUrl}`)
  if (Array.isArray(result.redirects)) lines.push(`  重定向：${result.redirects.length} 次`)
  const vpn = result.vpn
  if (vpn) {
    const modeText = vpn.mode === 'leased' ? '临时租用' : vpn.mode === 'external' ? '沿用外部 VPN' : '未租用'
    const releasedText = vpn.leased
      ? (vpn.released ? '是（已确认 disconnected）' : '否（自动断开待确认，看门狗会重试）')
      : '不适用（未建立租约）'
    lines.push(`  VPN：${modeText} · 租用=${vpn.leased ? '是' : '否'} · 已释放=${releasedText} · 状态 ${vpn.stateBefore ?? '未知'} → ${vpn.stateAfter ?? '未知'}${vpn.vpnIp ? ` · 出口 IP ${vpn.vpnIp}` : ''}`)
  }
  if (result.warning) lines.push(`  警告：${result.warning}`)
  const body = result.body
  if (body) {
    if (body.binary) {
      lines.push(`  响应正文：（二进制响应，不显示正文；已读取 ${body.bytesRead} 字节）`)
    } else {
      lines.push(body.truncated ? '  响应正文（已按上限截断）：' : '  响应正文：')
      lines.push(body.text ?? '')
    }
  }
  return lines.join('\n')
}

function writeFileAtomic(target, content) {
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(temp, target)
  } catch {
    try {
      writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 })
    } finally {
      try {
        unlinkSync(temp)
      } catch {
        // Temp cleanup is best-effort.
      }
    }
  }
}

function validateOptionUse(parsed, command, action) {
  const restrict = (value, name, allowed) => {
    if (value === undefined) return
    if (!allowed.includes(command)) {
      if (allowed.length === 0) {
        throw usageError(`${name} 不能与 ${command}${command === 'provider' && action ? ` ${action}` : ''} 一起使用。`)
      }
      throw usageError(`${name} 只能与 ${allowed.join('、')} 命令一起使用。`)
    }
  }
  restrict(parsed.need, '--need', ['plan', 'fetch'])
  const providerCommands = command === 'provider' ? (action === 'set' ? [] : ['provider']) : ['status', 'fetch', 'doctor', 'proxy']
  restrict(parsed.provider, '--provider', providerCommands)
  if (command === 'provider' && action === 'set') {
    // --provider is intentionally not accepted: set always writes the default location.
  }
  if (parsed.file !== undefined && !(command === 'provider' && action === 'set')) {
    throw usageError('--file 只能与 provider set 一起使用。')
  }
  restrict(parsed.port, '--port', ['proxy'])
  restrict(parsed.host, '--host', ['proxy'])
  if (parsed.allowRemote && command !== 'proxy') throw usageError('--allow-remote 只能与 proxy 命令一起使用。')
  restrict(parsed.proxy, '--proxy', ['pac'])
  restrict(parsed.output, '-o/--output', ['pac'])
}

function validatePositionals(command, rest, parsed, action) {
  if (command === 'plan' || command === 'fetch') {
    if (rest.length === 0) throw usageError(`${command} 需要一个目标 URL 或域名。`)
    if (rest.length > 1) throw usageError(`${command} 只接受一个目标 URL 或域名（多余参数：${rest.slice(1).join(' ')}）。`)
    if (parsed.need !== undefined && (typeof parsed.need !== 'string' || parsed.need.trim().length === 0)) {
      throw usageError('--need 需要一个非空的需求 ID。')
    }
    return
  }
  if (command === 'provider') {
    if (action === null) throw usageError('provider 需要一个子命令：show、set 或 test。')
    if (!PROVIDER_ACTIONS.has(action)) throw usageError(`未知 provider 子命令：${action}。可用：show、set、test。`)
    if (rest.length > 1) throw usageError(`provider ${action} 不接受额外参数：${rest.slice(1).join(' ')}`)
    if (action === 'set' && (parsed.file === undefined || String(parsed.file).trim() === '')) {
      throw usageError('provider set 需要 --file <provider.json>（用 - 从标准输入读取）。')
    }
    return
  }
  if (rest.length > 0) {
    throw usageError(`${command} 不接受额外参数：${rest.join(' ')}`)
  }
}

async function providerShow(parsed, env, json, writeOut) {
  const source = resolveProviderSource(parsed.provider, env)
  if (!existsSync(source.path)) {
    if (source.fromDefault) {
      const payload = {
        ok: true,
        command: 'provider',
        action: 'show',
        configured: false,
        reason: 'unconfigured',
        source: source.source,
        path: source.path,
        hint: PROVIDER_HINT,
      }
      if (json) writeJson(writeOut, payload)
      else {
        writeLine(writeOut, [
          'Provider 配置：未配置（默认路径不存在）',
          `  默认路径：${source.path}`,
          `  指引：${PROVIDER_HINT}`,
        ].join('\n'))
      }
      return 0
    }
    throw new ProviderError('E_PROVIDER_NOT_FOUND', `找不到 provider 配置文件：${source.path}。请检查 --provider / SMART_NETWORK_PROVIDER，或运行 smart-network provider set --file <provider.json>。`)
  }
  const config = loadProviderConfigFile(source.path)
  const info = providerInfo(config, { source: source.source, path: source.path })
  if (json) {
    writeJson(writeOut, {
      ok: true,
      command: 'provider',
      action: 'show',
      configured: true,
      source: source.source,
      path: source.path,
      provider: info,
      config,
    })
  } else {
    writeLine(writeOut, [
      'Provider 配置（已校验）',
      `  来源：${sourceLabel(source.source)}`,
      `  路径：${source.path}`,
      `  类型：${config.type} · 名称：${config.name ?? config.type}`,
      `  Schema：${config.schema}`,
      '',
      '规范化配置（${ENV_NAME} 引用保持原样，运行时展开）：',
      JSON.stringify(config, null, 2),
    ].join('\n'))
  }
  return 0
}

async function providerSet(parsed, env, json, writeOut) {
  if (parsed.file === undefined || String(parsed.file).trim() === '') {
    throw usageError('provider set 需要 --file <provider.json>（用 - 从标准输入读取）。')
  }
  const sourceRaw = String(parsed.file).trim()
  let text
  let baseDir
  let sourceName
  if (sourceRaw === '-') {
    text = readFileSync(0, 'utf8')
    baseDir = process.cwd()
    sourceName = '标准输入'
  } else {
    const absolute = resolve(sourceRaw)
    try {
      text = readFileSync(absolute, 'utf8')
    } catch (error) {
      throw new ProviderError(
        error?.code === 'ENOENT' ? 'E_PROVIDER_NOT_FOUND' : 'E_PROVIDER_READ',
        `无法读取 provider 文件 ${absolute}：${errorMessage(error)}`,
        { cause: error },
      )
    }
    baseDir = dirname(absolute)
    sourceName = absolute
  }
  const config = parseProviderConfigText(text, { baseDir })
  const target = defaultProviderPath(env)
  const content = `${JSON.stringify(config, null, 2)}\n`
  try {
    writeFileAtomic(target, content)
  } catch (error) {
    throw new ProviderError('E_PROVIDER_WRITE', `无法写入 provider 配置 ${target}：${errorMessage(error)}`, { cause: error })
  }
  const payload = {
    ok: true,
    command: 'provider',
    action: 'set',
    target,
    from: sourceName,
    type: config.type,
    name: config.name ?? config.type,
    schema: config.schema,
    bytes: Buffer.byteLength(content, 'utf8'),
    note: '已校验并规范化写入（modulePath/cwd 为绝对路径）；运行 smart-network provider test 只读验证。',
  }
  if (json) writeJson(writeOut, payload)
  else {
    writeLine(writeOut, [
      'Provider 配置已校验并写入',
      `  目标：${target}`,
      `  来源：${sourceName}`,
      `  类型：${config.type} · 名称：${config.name ?? config.type}`,
      `  Schema：${config.schema}`,
      '',
      '下一步：',
      '  smart-network provider test      只读验证当前状态与出口 IP',
      '  smart-network status             查看智能网络模式',
    ].join('\n'))
  }
  return 0
}

async function providerTest(parsed, env, json, writeOut) {
  const source = resolveProviderSource(parsed.provider, env)
  if (!existsSync(source.path)) {
    if (source.fromDefault) {
      throw new ProviderError('E_PROVIDER_NOT_CONFIGURED', `尚未配置 VPN provider（默认路径 ${source.path} 不存在）。${PROVIDER_HINT}`)
    }
    throw new ProviderError('E_PROVIDER_NOT_FOUND', `找不到 provider 配置文件：${source.path}。请检查 --provider / SMART_NETWORK_PROVIDER。`)
  }
  const config = loadProviderConfigFile(source.path)
  const provider = await createProvider(config, { env })
  const info = providerInfo(config, { source: source.source, path: source.path })
  const startedAt = Date.now()
  const state = await provider.getState()
  let ip = null
  let ipError = null
  try {
    ip = await provider.getIp()
  } catch (error) {
    ip = null
    ipError = errorMessage(error)
  }
  const payload = {
    ok: true,
    command: 'provider',
    action: 'test',
    provider: info,
    state,
    ip,
    ...(ipError ? { ipError } : {}),
    durationMs: Date.now() - startedAt,
    note: '只读测试：仅读取状态与出口 IP，未连接或断开 VPN。',
  }
  if (json) writeJson(writeOut, payload)
  else {
    const lines = [
      'Provider 测试通过（只读，不连接/不断开）',
      `  来源：${sourceLabel(source.source)} · ${source.path}`,
      `  类型：${config.type} · 名称：${config.name ?? config.type}`,
      `  当前状态：${state}`,
      `  出口 IP：${ip ?? '（未连接或不提供 IP 命令/接口）'}`,
    ]
    if (ipError) lines.push(`  警告：读取出口 IP 失败（不影响状态判断）：${ipError}`)
    lines.push('', '提示：status 查看智能网络模式；命中 VPN 规则的 fetch/proxy 才会按需 connect。')
    writeLine(writeOut, lines.join('\n'))
  }
  return 0
}

function runPacCommand(parsed, writeOut, json) {
  let proxyText
  try {
    proxyText = parseProxyAddress(parsed.proxy ?? '127.0.0.1:8787').text
  } catch (error) {
    throw usageError(`--proxy 不合法：${errorMessage(error)}`)
  }
  if (parsed.output !== undefined && String(parsed.output).trim() === '') {
    throw usageError('-o/--output 需要一个文件路径（或 - 表示标准输出）。')
  }
  const policy = loadPolicy(POLICY_PATH)
  const pac = generatePac(policy, proxyText)
  const domains = vpnDomains(policy)
  const output = parsed.output === undefined ? null : String(parsed.output).trim()
  if (output !== null && output !== '-') {
    const file = resolve(output)
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, pac, 'utf8')
    } catch (error) {
      throw new SmartNetworkError('E_PAC_WRITE', `无法写入 PAC 文件 ${file}：${errorMessage(error)}`, { status: 500, cause: error })
    }
    if (json) {
      writeJson(writeOut, { ok: true, command: 'pac', proxy: proxyText, file, domains: domains.length, vpnDomains: domains })
    } else {
      writeLine(writeOut, [
        `已生成 PAC：${file}`,
        `  代理：${proxyText}`,
        `  VPN 规则域名：${domains.length} 个；本地/国内/未命中规则默认 DIRECT`,
        '  用法：在系统或浏览器代理设置中选择“使用 PAC 脚本”并指向该文件；仅对支持 PAC 的软件生效。',
      ].join('\n'))
    }
    return 0
  }
  if (json) {
    writeJson(writeOut, { ok: true, command: 'pac', proxy: proxyText, domains: domains.length, vpnDomains: domains, content: pac })
  } else {
    writeOut(pac)
  }
  return 0
}

async function runDoctorCommand(engine, { json, writeOut }) {
  const checks = []
  const add = (id, status, message) => checks.push({ id, status, message })

  const major = Number(process.versions.node.split('.')[0])
  add('runtime', major >= 20 ? 'pass' : 'fail', `Node.js ${process.version}（要求 >= 20）`)

  let policy = null
  try {
    policy = engine.policy ?? loadPolicy(POLICY_PATH)
    const vpnNeeds = policy.needs.filter((need) => need.route === 'vpn').length
    add('policy', policy.defaultRoute === 'direct' ? 'pass' : 'fail', `策略 v${policy.version}，默认 ${policy.defaultRoute}，${policy.needs.length} 项需求（${vpnNeeds} 项 VPN）；本地始终直连、未知默认直连`)
  } catch (error) {
    add('policy', 'fail', `策略加载失败：${errorMessage(error)}`)
  }

  let status = null
  try {
    status = await engine.status()
  } catch (error) {
    add('provider', 'fail', `读取状态失败：${errorMessage(error)}`)
  }
  if (status) {
    const provider = status.provider ?? {}
    if (status.mode === 'unconfigured') {
      add('provider', 'warn', `未配置 VPN provider（默认路径 ${provider.path ?? '—'}）；直连/查表仍可用。${PROVIDER_HINT}`)
    } else if (status.mode === 'degraded') {
      add('provider', 'fail', `VPN provider 不可用：${status.vpnError ?? '未知错误'}`)
    } else {
      add('provider', 'pass', `Provider 就绪：${provider.name ?? '未知'}（类型 ${provider.type ?? '?'}，来源 ${provider.source ?? '?'}），当前状态 ${status.vpnState}`)
    }
  }

  try {
    mkdirSync(engine.config.stateDir, { recursive: true })
    const probe = join(engine.config.stateDir, `.doctor-${process.pid}.tmp`)
    writeFileSync(probe, 'ok', { encoding: 'utf8' })
    unlinkSync(probe)
    add('stateDir', 'pass', `状态目录可写：${engine.config.stateDir}`)
  } catch (error) {
    add('stateDir', 'fail', `状态目录不可写：${engine.config.stateDir}（${errorMessage(error)}）`)
  }

  try {
    const leasePath = join(engine.config.stateDir, 'lease.json')
    if (engine.leases?.activeLease) {
      add('lease', 'warn', `当前有活动租约（目标 ${engine.leases.activeLease.targetHost ?? '未知'}，引用计数 ${engine.leases.activeLease.refCount ?? 1}）；doctor 不会断开它`)
    } else if (existsSync(leasePath)) {
      let owned = false
      try {
        const parsedLease = JSON.parse(readFileSync(leasePath, 'utf8'))
        owned = parsedLease?.owner === 'smart-network' && parsedLease?.owned === true
      } catch {
        owned = false
      }
      add('lease', 'warn', owned
        ? `发现未清理的自有租约文件：${leasePath}；下次 fetch/插件启动会尝试恢复，或由看门狗在过期后释放`
        : `发现非本工具拥有的租约文件：${leasePath}；不会改动它`)
    } else {
      add('lease', 'pass', '没有遗留租约文件')
    }
  } catch (error) {
    add('lease', 'warn', `无法检查租约文件：${errorMessage(error)}`)
  }

  if (engine.config.watchdog) {
    add('watchdog', existsSync(engine.watchdogPath) ? 'pass' : 'fail',
      existsSync(engine.watchdogPath) ? `崩溃看门狗已启用：${engine.watchdogPath}` : `看门狗脚本不存在：${engine.watchdogPath}`)
  } else {
    add('watchdog', 'warn', '崩溃看门狗已关闭（watchdog=false）；仅建议测试或临时排查时关闭')
  }

  add('safety', 'pass', '不修改系统代理/DNS/路由/网卡/VPN 区域与协议；只断开本工具自有租约；外部已连接 VPN 不接管')

  const summary = {
    pass: checks.filter((check) => check.status === 'pass').length,
    warn: checks.filter((check) => check.status === 'warn').length,
    fail: checks.filter((check) => check.status === 'fail').length,
  }
  const ok = summary.fail === 0
  if (json) {
    writeJson(writeOut, {
      ok,
      command: 'doctor',
      summary,
      checks,
      ...(status ? { status: { mode: status.mode, vpnState: status.vpnState, provider: status.provider } } : {}),
    })
  } else {
    const lines = ['智能网络诊断（doctor，只读；不连接/不断开 VPN）']
    for (const check of checks) {
      lines.push(`  [${check.status.toUpperCase()}] ${check.id}：${check.message}`)
    }
    lines.push('')
    lines.push(`汇总：通过 ${summary.pass} · 警告 ${summary.warn} · 失败 ${summary.fail}`)
    if (!ok) lines.push('提示：请先处理标记为 FAIL 的项目；未配置 provider 只是警告，直连/查表仍可用。')
    writeLine(writeOut, lines.join('\n'))
  }
  return ok ? 0 : 1
}

async function runProxyCommand(engine, parsed, { writeOut, json, signal }) {
  let port = 8787
  if (parsed.port !== undefined) {
    const raw = String(parsed.port).trim()
    if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) {
      throw usageError(`--port 必须是 0–65535 的整数（得到：${JSON.stringify(parsed.port)}）。`)
    }
    port = Number(raw)
  }
  const host = parsed.host === undefined ? '127.0.0.1' : String(parsed.host).trim()
  if (!host) throw usageError('--host 不能为空。')
  let proxy
  try {
    proxy = new SmartNetworkProxy(engine, { host, port, allowRemote: parsed.allowRemote === true })
  } catch (error) {
    if (error instanceof SmartNetworkError && error.code === 'E_PROXY_BIND') throw usageError(error.message)
    throw error
  }
  const address = await proxy.listen()
  const label = proxy.pacProxyAddress()
  if (json) {
    writeJson(writeOut, {
      ok: true,
      command: 'proxy',
      listening: { host: address.host, port: address.port },
      proxy: label,
      allowRemote: parsed.allowRemote === true,
      pacHint: `smart-network pac --proxy ${label} -o smart.pac`,
      note: '不会修改系统代理设置；仅命中 VPN 规则的 host 才申请共享租约；直连规则不建租约。',
    })
  } else {
    const lines = [
      '智能分流代理已启动',
      `  监听：${label}（${parsed.allowRemote === true ? '已显式允许非本机客户端（--allow-remote）' : '仅本机回环客户端'}）`,
      '  路由：本地/内网/国内/未命中规则直连；命中 VPN 规则才临时租用当前 VPN；直连请求不建租约',
      `  PAC：smart-network pac --proxy ${label} -o smart.pac`,
      `  示例：curl -x http://${label} https://api.github.com/zen`,
      '  退出：Ctrl+C（SIGINT）优雅退出并释放本工具建立的租约；不会修改系统代理',
    ]
    if (parsed.allowRemote === true) {
      lines.push('  警告：--allow-remote 会把代理暴露给非本机客户端，请只在可信网络使用并自行做好访问控制。')
    }
    writeLine(writeOut, lines.join('\n'))
  }
  await new Promise((resolvePromise) => {
    let stopping = false
    const cleanup = () => {
      process.removeListener('SIGINT', onSigint)
      process.removeListener('SIGTERM', onSigterm)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const finish = () => {
      if (stopping) return
      stopping = true
      cleanup()
      resolvePromise()
    }
    const onSigint = () => finish()
    const onSigterm = () => finish()
    const onAbort = () => finish()
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) finish()
  })
  await proxy.close()
  if (!json) writeLine(writeOut, '代理已停止；本工具建立的 VPN 租约已释放（外部已有连接不会被动过）。')
  return 0
}

/**
 * Run one CLI invocation. Returns the process exit code instead of exiting so
 * tests can call it in-process. `options.engine` allows injecting a test engine
 * with a fake provider/fetch; normal invocations create the real engine from
 * env and optional --provider.
 */
export async function runCli(argv = process.argv.slice(2), options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : process.env
  const writeOut = typeof options.stdout === 'function' ? options.stdout : (text) => process.stdout.write(text)
  const writeErr = typeof options.stderr === 'function' ? options.stderr : (text) => process.stderr.write(text)

  const parsed = parseArgs(argv)
  const json = parsed.json === true
  if (parsed.error) {
    reportError(writeOut, writeErr, { json, command: parsed.positionals[0] ?? null, error: usageError(parsed.error) })
    return 2
  }

  const command = parsed.positionals[0] ?? null
  const rest = parsed.positionals.slice(1)
  if (parsed.help || command === 'help') {
    writeOut(usage())
    return 0
  }
  if (parsed.version) {
    if (json) writeJson(writeOut, { ok: true, command: 'version', name: 'smart-network', version: VERSION })
    else writeLine(writeOut, `smart-network ${VERSION}`)
    return 0
  }

  let engine = null
  let ownsEngine = false
  try {
    if (!command) throw usageError(`缺少命令。可用命令：${[...COMMANDS].join('、')}。`)
    if (!COMMANDS.has(command)) throw usageError(`未知命令：${command}。可用命令：${[...COMMANDS].join('、')}。`)
    const action = command === 'provider' ? (rest[0] ?? null) : null
    validateOptionUse(parsed, command, action)
    validatePositionals(command, rest, parsed, action)

    const getEngine = () => {
      if (!engine) {
        engine = options.engine ?? createDefaultEngine(env, { provider: parsed.provider })
        ownsEngine = options.engine === undefined
      }
      return engine
    }

    if (command === 'provider') {
      if (action === 'show') return await providerShow(parsed, env, json, writeOut)
      if (action === 'set') return await providerSet(parsed, env, json, writeOut)
      return await providerTest(parsed, env, json, writeOut)
    }

    if (command === 'pac') return runPacCommand(parsed, writeOut, json)

    if (command === 'status') {
      const status = await getEngine().status()
      if (json) writeJson(writeOut, { ok: true, command: 'status', status })
      else writeLine(writeOut, formatStatus(status))
      return 0
    }

    if (command === 'needs') {
      const policy = getEngine().listNeeds()
      if (json) {
        writeJson(writeOut, {
          ok: true,
          command: 'needs',
          policyVersion: policy.version,
          defaultRoute: policy.defaultRoute,
          needs: policy.needs,
        })
      } else {
        writeLine(writeOut, formatNeeds(policy))
      }
      return 0
    }

    if (command === 'plan') {
      const plan = getEngine().plan({ need: parsed.need ?? 'auto', target: rest[0] })
      if (json) writeJson(writeOut, { ok: true, command: 'plan', plan })
      else writeLine(writeOut, formatPlan(plan))
      return 0
    }

    if (command === 'doctor') {
      return await runDoctorCommand(getEngine(), { json, writeOut })
    }

    if (command === 'proxy') {
      return await runProxyCommand(getEngine(), parsed, { writeOut, json, signal: options.signal })
    }

    // fetch: read-only GET. Cancellation only aborts this request; the engine
    // still releases the VPN lease in its finally block.
    const controller = new AbortController()
    const abortForSignal = (signalName) => {
      controller.abort(new SmartNetworkError('E_ABORTED', `收到 ${signalName}，正在中止请求并释放 VPN 租约`))
    }
    const onSigint = () => abortForSignal('SIGINT')
    const onSigterm = () => abortForSignal('SIGTERM')
    if (ownsEngine) {
      process.once('SIGINT', onSigint)
      process.once('SIGTERM', onSigterm)
    }
    try {
      const result = await getEngine().fetch({ need: parsed.need ?? 'auto', url: rest[0] }, controller.signal)
      if (json) writeJson(writeOut, { ok: true, command: 'fetch', result })
      else writeLine(writeOut, formatFetch(result))
      return 0
    } finally {
      if (ownsEngine) {
        process.removeListener('SIGINT', onSigint)
        process.removeListener('SIGTERM', onSigterm)
      }
    }
  } catch (error) {
    const code = exitCodeFor(error)
    reportError(writeOut, writeErr, { json, command, error })
    return code
  } finally {
    if (engine && ownsEngine) {
      try {
        await engine.dispose()
      } catch {
        // The detached watchdog remains the final failsafe for release failures.
      }
    }
  }
}
