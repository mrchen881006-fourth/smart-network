# 智能分流网络 · smart-network

> **查表式智能分流，VPN 无关。** 本地、内网、国内与未知目标默认直连；只有命中海外规则的流量才临时借用**你自己配置的 VPN provider**（任意 CLI、HTTP API 或自定义模块），用完只断开本工具建立的那条连接，并自动释放。

| 项目 | 值 |
|---|---|
| 包名 / CLI / DSH 插件名 | `smart-network`（同一套内核，三种入口） |
| 版本 | `1.0.0` |
| 许可证 | GPL-3.0（见 [LICENSE](LICENSE)） |
| 运行环境 | Node.js 20+（本仓库在 Windows + Node 22.22.2 上测试；CI 使用 Node 22） |
| 运行时依赖 | **零第三方 npm 依赖**（只用 Node 内置模块） |
| 内置 VPN | **无**。不捆绑任何 VPN 品牌、账号、节点、默认二进制路径或 provider |
| 支持平台 | Windows / macOS / Linux（核心逻辑跨平台；本版本自动化测试在 Windows 上完成） |

---

## 1. 这是什么

`smart-network` 是一个**通用**的智能分流产品，适用于**任何软件**和**任何可配置的 VPN**：

- **查表路由**：内置/可编辑的 `policy.json` 把目标域名分成 `local`、`domestic`、`github`、`global-ai`、`global-media`、`global-web`、`ip-check`、`custom` 等规则。默认路由永远是 `direct`（fail-closed）。
- **Provider 抽象**：VPN 只是一个可插拔的 provider，三种形态：
  - `command`：**任意 CLI 可控 VPN**（执行 `status/connect/disconnect/ip` 四个命令）；
  - `http`：**任意 HTTP API 可控 VPN**（声明式端点 + JSON 路径/文本状态解析）；
  - `module`：特殊 VPN 的扩展口（导出一个 `createProvider` 模块）。
- **三种使用入口**：
  1. **独立 CLI**：`status` / `needs` / `plan` / `fetch` / `provider` / `proxy` / `pac` / `doctor`；
  2. **本地 HTTP 代理**：`smart-network proxy` 支持普通 HTTP 转发与 HTTPS `CONNECT` 隧道，按 hostname 查表、多连接共享一个 VPN 租约，让浏览器、`curl`、Electron 应用、任何支持 HTTP 代理的软件都能用；
  3. **PAC 文件生成**：`smart-network pac` 输出 PAC 脚本，VPN 规则域名走本地代理，其余 `DIRECT`，供系统/浏览器 PAC 设置使用。
- **DSH 插件**：DeepSeek Harness 的“智能网络”表单、`smart_network` 工具与 `/api/smart-network/*` 同源 API，全部使用通用文案与通用 provider 配置。
- **不修改系统设置**：不写系统代理、DNS、路由、网卡、hosts，也不改 VPN 区域/协议/设置。代理与 PAC 都只是“给支持它们的软件用”，不会偷偷接管整机网络。

### 不做什么

- 不提供 VPN 账号、节点、订阅、安装包或认证凭据；不替你选择 VPN 品牌；
- 不绕过地区限制或访问控制；请遵守当地法律与目标服务条款；
- 不是一个透明 TUN 代理，不拦截所有进程流量（不支持代理的程序需要它自己的代理配置或系统 PAC 支持）；
- 不保证任何具体 VPN 的“连接成功”：provider 只调用你给的 CLI/API/模块，由你的 VPN 自己负责建立隧道。

---

## 2. 工作原理（一分钟版）

1. 解析目标 URL / hostname（CLI `plan`/`fetch`、代理请求或 CONNECT 目标）。
2. 查表：
   - 本地/内网/私有地址 → `direct`；
   - 命中国内或直连规则 → `direct`；
   - 命中海外（VPN）规则 → `vpn`；
   - 未命中任何规则 → `direct`（默认直连）。
3. `direct`：直接访问，**不连接、不触碰 VPN**。
4. `vpn`：
   - 若 VPN 已由其他程序连接 → **沿用，不接管、不断开**；
   - 否则申请一个**本工具持有的租约**：记录租约文件 → 启动独立看门狗 → `provider.connect()` → 确认进入 `connected` → 稳定等待（默认 600 ms）→ 执行请求/转发；
   - 请求结束、失败或客户端取消后释放租约：**引用计数归零**才 `provider.disconnect()` 并确认 `disconnected`；释放失败时保留租约文件并警告，由看门狗继续重试。
5. 只有 **VPN 路由** 上、**尚未收到响应头** 的网络级失败才在**同一个租约内**有限重试（默认 1 次）；直连失败、HTTP 4xx/5xx、重定向策略拦截都不重试。
6. 重定向逐跳重新校验路由（必须仍在同一通道、同一需求白名单内），否则停止。
7. CLI `fetch` 仍只发只读 `GET`；本地/内网/私有地址与解析到非公网 IP 的目标一律拒绝（`E_LOCAL_FETCH_BLOCKED` / `E_PRIVATE_ADDRESS`）。代理另有说明，见 §5。

> **重要提醒**：租约期间，如果 provider 建立的是**系统级/全局 VPN 隧道**，本机其他程序的流量在那几秒也可能经过 VPN——这不是按域名分流，而是 VPN 本身的工作方式。本工具只保证：**只断开自己租约建立的连接**、**外部已连接状态不接管**，并尽可能缩短租约时间。要使影响只局限于使用代理的软件，请选择“按应用/按进程”或“本地 SOCKS/HTTP 代理型”的 VPN provider，并把软件指向 `smart-network proxy`。

---

## 3. 安装

### 3.1 从源码或 tarball 使用 CLI

```powershell
# 在解压/克隆后的目录内（无需 npm install，零依赖）
node bin/smart-network.mjs --version
node bin/smart-network.mjs --help

# 或直接安装当前目录为全局命令
npm install -g .
smart-network --version
```

分发 tarball 位于 `dist/smart-network-1.0.0.tgz`（由 `npm pack` 生成）：

```powershell
npm install -g .\dist\smart-network-1.0.0.tgz
smart-network --version
# 输出：smart-network 1.0.0
```

### 3.2 安装为 DSH 插件

本包是标准 DSH 组合包（`package.json` 的 `dsh.bundle.patch` 指向 [cordis.patch.yml](cordis.patch.yml)），无构建步骤、无第三方依赖、无安装脚本。把 `<profile>` 换成你的 profile 名（如 `web` 或 `desktop`）：

```powershell
# tarball 安装（或填本地包目录路径）
dsh plugin --profile <profile> add .\dist\smart-network-1.0.0.tgz

# 确认组合层出现 smart-network，然后启动/重启 DSH
dsh --profile <profile> --dump-config
dsh --profile <profile>
```

`cordis.patch.yml` 只插入一行通用配置，**没有个人路径、没有 VPN 路径**：

```yaml
- insert:
    - id: smart-network
      name: smart-network
      config: {}
```

安装后：输入框下方出现“智能网络”表单；智能体可调用 `smart_network` 工具；同源 API 为 `/api/smart-network/{status,plan,fetch}`（需要 DSH 登录态与会话同源校验）。

> 升级/重装后若插件页未显示新版本，请按所用 DSH 版本的方式重新组合 profile 或重启 DSH。插件行的 `config` 变更在重新加载后生效。

---

## 4. Provider 配置：三步接入任意 VPN

**本产品不内置任何 VPN provider。** 没有 provider 时：`plan`/`needs`、直连 `fetch`、代理的直连流量与 PAC 仍然可用；`status` 显示 `unconfigured` 并给出指引；命中 VPN 规则的请求会**明确失败**（不会假装直连）。

### 三步走

**第 1 步：选一种类型，准备 provider JSON。** 从 [`examples/providers/`](examples/providers/) 复制一份改：

| 文件 | 类型 | 说明 |
|---|---|---|
| [command.example.json](examples/providers/command.example.json) | `command` | 任意 CLI 可控 VPN；占位命令 `myvpnctl` |
| [http.example.json](examples/providers/http.example.json) | `http` | 任意 HTTP API 可控 VPN；占位地址 `127.0.0.1:9999`，token 用 `${MYVPN_TOKEN}` |
| [module.example.json](examples/providers/module.example.json) + [module.example.mjs](examples/providers/module.example.mjs) | `module` | 特殊 VPN 扩展；示例是**状态文件演示**（不建真实隧道，仅用于试跑） |

**第 2 步：校验并写入默认位置**（`~/.smart-network/provider.json`）：

```powershell
smart-network provider set --file .\examples\providers\command.example.json
# 也可从标准输入：Get-Content .\my-provider.json -Raw | smart-network provider set --file -
```

`provider set` 会：
- 解析并严格校验 JSON（未知字段、缺失必填项、非法正则、非法 URL/header 都会给出中文错误，且不会覆盖已有有效配置）；
- 规范化后写入 `~/.smart-network/provider.json`（权限尽量设为仅属主可读写；`modulePath`/`cwd` 转为绝对路径，默认值补齐）；
- **不会**执行 VPN 命令或连接 VPN。

**第 3 步：只读测试**

```powershell
smart-network provider test      # 只读：读取状态 + 出口 IP；不会 connect/disconnect
smart-network status             # 查看模式、provider 与 VPN 状态
```

### 配置来源与优先级

| 优先级 | 来源 | 说明 |
|---|---|---|
| 1 | `--provider <path>` | CLI 参数，仅 `status`/`fetch`/`doctor`/`provider show`/`provider test`/`proxy` 可用 |
| 2 | 环境变量 `SMART_NETWORK_PROVIDER=<path>` | 指向 provider JSON 文件 |
| 3 | 默认 `~/.smart-network/provider.json` | 不存在 → `status=unconfigured` |
| DSH 插件 | 插件行 `config.provider` | 可传 **provider 对象**（内联）或 **路径字符串**；内联对象优先于环境变量 |

`provider set --file <path>` 总是写入**默认位置**（测试/便携时可用环境变量 `SMART_NETWORK_HOME` 同时改默认 `provider.json` 与 `runtime/` 的根目录；默认 `~/.smart-network`）。`--provider` 不能与 `provider set` 同用。

### 4.1 `command` 类型：任意 CLI 可控 VPN

```json
{
  "schema": "smart-network.provider/1",
  "type": "command",
  "name": "myvpn",
  "command": "myvpnctl",
  "commands": {
    "status": ["status"],
    "connect": ["connect"],
    "disconnect": ["disconnect"],
    "ip": ["ip"]
  },
  "states": {
    "connected": ["Connected", "/^connected$/i"],
    "disconnected": ["Disconnected"],
    "connecting": ["Connecting"],
    "disconnecting": ["Disconnecting"]
  },
  "timeoutMs": 10000,
  "connectTimeoutMs": 45000,
  "disconnectTimeoutMs": 15000,
  "pollMs": 500
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 是 | 必须为 `smart-network.provider/1` |
| `type` | 是 | `command` |
| `name` | 否 | 展示名（默认 `command`） |
| `description` | 否 | 备注 |
| `command` | 是 | 可直接执行的程序（路径或 PATH 中的名字）。用 `execFile` 直接启动，**不经 shell** → Windows 请用 `.exe`，**不要用 `.cmd`/`.bat`**；命令名/路径不会被 shell 解释 |
| `commands.status` / `connect` / `disconnect` | 是 | 字符串数组，直接作为参数传给 `command`（可为空数组）；**不经过 shell**，不要写管道/重定向 |
| `commands.ip` | 否 | 字符串数组；省略则无出口 IP（`getIp()` 返回 `null`） |
| `states` | 是 | 状态映射；至少要有 `connected` 与 `disconnected`，可加 `connecting`/`disconnecting`；见下方“状态匹配” |
| `timeoutMs` | 否 | `status`/`ip` 单次命令超时，默认 10000（100–300000） |
| `connectTimeoutMs` | 否 | `connect` 命令超时及“连接后等待进入 connected”的总预算，默认 45000 |
| `disconnectTimeoutMs` | 否 | `disconnect` 命令超时及“断开后等待进入 disconnected”的总预算，默认 15000 |
| `pollMs` | 否 | 轮询状态间隔，默认 500（10–10000） |
| `cwd` | 否 | 子进程工作目录（相对源文件目录解析，写入时转绝对） |
| `env` | 否 | 子进程附加环境变量（字符串键值；值里的 `${ENV_NAME}` 在每次调用时从**进程环境**展开，缺失会报清晰错误） |

**状态匹配规则**（`command` 与 `http` 通用）：

- 键只允许 `connected`、`disconnected`、`connecting`、`disconnecting`；未知键直接报错（防止拼写错误被静默忽略）。
- 值可以是字符串、`"/regex/flags"` 字符串、`{ "regex": "...", "flags": "i" }` 对象，或它们的数组。
- **普通字符串**：与输出中某个 trim 后的整行做**大小写不敏感精确匹配**（例如输出 `Status: Connected` 不会匹配普通字符串 `"Connected"`，此时请用正则 `"/connected$/i"`）。
- **正则**：对每个 trim 后的输出行执行；flags 只允许 `i`、`m`、`s`、`u`（不允许 `g`/`y`，避免状态残留）。
- 匹配顺序（防止子串误判）：`disconnected` → `disconnecting` → `connected` → `connecting`。
- 全部不匹配：状态命令报 `E_PROVIDER_STATE`（`status` 进入 `degraded`）；`status` 命令输出为空也同理。
- `ip` 输出取**第一行非空文本**；`Unknown`（大小写不敏感）或空 → `null`。

**执行语义**：

- `getState()`：运行 `commands.status`，用 `states` 解析 `stdout`（识别不到时再看 `stderr`）。
- `connect()`：运行 `commands.connect`（超时 `connectTimeoutMs`）→ 在剩余预算内轮询 `status` 直到 `connected`；超时报 `E_PROVIDER_STATE_TIMEOUT`。
- `disconnect()`：先读状态，已 `disconnected` 则直接返回；否则运行 `commands.disconnect` 并在预算内轮询直到 `disconnected`。断开命令失败但状态已 `disconnected` 仍视为成功。
- 错误信息包含命令、退出码/超时与截断后的 stderr/stdout（最多 300 字符）；不会输出环境变量值。
- 只运行你配置的这四个命令；**不会**修改 VPN 区域、协议、profile 或系统设置。

> 提示：多数 CLI 的 `ip` 子命令名不同（如 `show`、`get ip`）；请按你的 VPN 实际命令填写。若 CLI 需要登录或交互确认，请先在外部完成，或改用 `http`/`module` 适配器。

### 4.2 `http` 类型：任意 HTTP API 可控 VPN

```json
{
  "schema": "smart-network.provider/1",
  "type": "http",
  "name": "myvpn-api",
  "endpoints": {
    "status": {
      "url": "http://127.0.0.1:9999/status",
      "method": "GET",
      "headers": { "Authorization": "Bearer ${MYVPN_TOKEN}" },
      "jsonPath": "state"
    },
    "connect": {
      "url": "http://127.0.0.1:9999/connect",
      "method": "POST",
      "headers": { "Authorization": "Bearer ${MYVPN_TOKEN}" },
      "body": { "profile": "work" }
    },
    "disconnect": {
      "url": "http://127.0.0.1:9999/disconnect",
      "method": "POST",
      "headers": { "Authorization": "Bearer ${MYVPN_TOKEN}" }
    },
    "ip": {
      "url": "http://127.0.0.1:9999/ip",
      "method": "GET",
      "headers": { "Authorization": "Bearer ${MYVPN_TOKEN}" },
      "jsonPath": "ip"
    }
  },
  "states": {
    "connected": ["connected"],
    "disconnected": ["disconnected"],
    "connecting": ["connecting"],
    "disconnecting": ["disconnecting"]
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `endpoints.status` / `connect` / `disconnect` | 是 | 每个端点对象：`url`（必填，`http://`/`https://`，可含 `${ENV}` 引用）、`method`（默认 `GET`；允许 `GET/POST/PUT/PATCH/DELETE/HEAD`）、`headers`（字符串键值，值可含 `${ENV}`）、`body`（JSON 值，不能与 GET/HEAD 同用；自动加 `content-type: application/json`，已有则不覆盖）、`jsonPath`（可选，如 `data.state`、`items[0].ip`） |
| `endpoints.ip` | 否 | 省略则 `getIp()` 返回 `null`；`jsonPath` 省略时取响应第一行非空文本，`Unknown`/空 → `null` |
| `states` | 是 | 同 `command`；`status` 端点配置了 `jsonPath` 时，先取 JSON 字段值再按 `states` 匹配（字段必须为标量）；未配置 `jsonPath` 时按响应文本行匹配 |
| `timeoutMs` / `connectTimeoutMs` / `disconnectTimeoutMs` / `pollMs` | 否 | 含义同上；`timeoutMs` 同时是每个 HTTP 请求的超时 |

**语义与安全**：

- `${ENV_NAME}` 在**请求时**展开（url、headers、body），缺失环境变量会报 `E_PROVIDER_ENV`（只提变量名与字段，不打印其他值）；`provider set` 不会展开或写入秘密，因此 token 留在环境变量里即可。
- **不跟随重定向**：3xx 当作 HTTP 错误（避免把 Authorization 带给别的主机），错误信息不包含展开后的 header 值。
- 非 2xx：`E_PROVIDER_HTTP_STATUS`，包含方法、**原始模板 URL**、状态码与响应片段（最多 200 字符）。
- `jsonPath` 不存在 / 响应不是 JSON：`E_PROVIDER_PARSE`，说明路径与端点。
- 连接/断开后同样轮询 `status` 直到 `connected` / `disconnected`（在 `connectTimeoutMs` / `disconnectTimeoutMs` 内）；断开请求失败但状态已断开仍视为成功。
- 允许本机/局域网 HTTP 服务；也支持 https（使用 Node 全局 `fetch`）。

### 4.3 `module` 类型：特殊 VPN 扩展

```json
{
  "schema": "smart-network.provider/1",
  "type": "module",
  "name": "myvpn-special",
  "modulePath": "./my-provider.mjs",
  "options": { "any": "value" }
}
```

- `modulePath`：指向 `.mjs` / `.js` / `.cjs` 文件；**相对路径按 provider 配置文件所在目录解析**（`provider set` 写入时转为绝对路径）。建议直接写绝对路径。
- 模块必须导出 `createProvider(config, helpers)`（可为 `async`），返回：
  ```js
  {
    async getState() { /* 'connected' | 'disconnected' | 'connecting' | 'disconnecting' */ },
    async connect() { /* 解析时必须已达到 connected；失败请 throw */ },
    async disconnect() { /* 解析时必须已达到 disconnected；已断开可直接返回 */ },
    async getIp() { /* 可选；返回 IP 字符串或 null */ }
  }
  ```
- `config`：规范化后的 provider 配置（含 `options`，缺省 `{}`）。
- `helpers`：`{ env, fetch, sleep, log }`（`log` 默认写 stderr；`sleep(ms)` 为毫秒等待）。
- 状态大小写不敏感（`Connected` 会归一为 `connected`）；非法状态或缺少必需方法会给出 `E_PROVIDER_MODULE` / `E_PROVIDER_STATE` 错误。
- **安全提示**：`module` 会在当前进程/用户权限下执行本地代码，等同于运行一个你信任的 Node 模块；只指向你信任的文件。示例 [module.example.mjs](examples/providers/module.example.mjs) 是状态文件演示，**不建立真实隧道**。

### 4.4 没有 provider / provider 出错时

| 场景 | `status.mode` | 行为 |
|---|---|---|
| 默认路径不存在，且未显式指定 | `unconfigured` | 退出码 0；显示配置指引；`plan`/`needs`/直连 `fetch`/代理直连/PAC 正常；VPN 路由请求报 `E_PROVIDER_UNCONFIGURED` |
| 显式路径不存在 / 配置非法 / 模块加载失败 / 状态命令失败 | `degraded`（或 `release_pending`） | 退出码 0；`vpnError` 给出原因与指引；直连仍可用；VPN 路由请求报对应 `E_PROVIDER_*`/`E_VPN_*` |
| provider 已连接（外部或其他程序） | `external` | 不连接、不断开；VPN 路由请求沿用现有 VPN，并警告未改变其状态 |
| 本工具持有租约 | `active` | 显示当前租约（目标 host、引用计数、起止时间）；结束后自动恢复 |
| 断开未确认 | `release_pending` | 租约文件保留，看门狗继续重试；`status`/`doctor` 都会提示 |

---

## 5. 独立 CLI 参考

```text
smart-network status [--json] [--provider <path>]
smart-network needs [--json]
smart-network plan <url> [--need <id>] [--json]
smart-network fetch <url> [--need <id>] [--json] [--provider <path>]
smart-network provider show [--json] [--provider <path>]
smart-network provider set --file <provider.json> [--json]
smart-network provider test [--json] [--provider <path>]
smart-network proxy [--port 8787] [--host 127.0.0.1] [--allow-remote] [--json] [--provider <path>]
smart-network pac [--proxy 127.0.0.1:8787] [-o smart.pac] [--json]
smart-network doctor [--json] [--provider <path>]
smart-network --help | --version
```

| 命令 | 作用 | 是否改网络/VPN | 退出码 |
|---|---|---|---|
| `status` | 只读查看模式、provider、VPN 状态、租约、策略与安全边界 | 否（只读 `status`/可选 `ip`） | 0（即使 `unconfigured`/`degraded`）；1 仅内部错误 |
| `needs` | 列出查表规则 | 否 | 0 |
| `plan <url>` | 仅查表并解释原因；不需要 provider | 否 | 0；用法错误 2 |
| `fetch <url>` | 按查表执行**一次只读 GET**；VPN 路由临时租用并释放 | 仅 VPN 路由会 connect/disconnect | 0；执行/拦截失败 1；用法错误 2 |
| `provider show` | 显示来源、路径、规范化配置（已校验） | 否 | 0（未配置默认路径时 `configured:false`）；配置非法/显式路径缺失 1 |
| `provider set --file` | 校验并写入默认位置 | 否 | 0；读取/校验/写入失败 1；用法错误 2 |
| `provider test` | 只读测试：状态 + 出口 IP | 否（不 connect/disconnect） | 0；未配置/失败 1 |
| `proxy` | 启动本地 HTTP 代理，直到 SIGINT/SIGTERM | 仅 VPN 路由连接会 connect/disconnect；不改系统设置 | 0（优雅退出）；监听/运行失败 1；非法参数/非回环 host 未加 `--allow-remote` 2 |
| `pac` | 生成 PAC 到 stdout 或 `-o` 文件 | 否 | 0；参数非法 2；写入失败 1 |
| `doctor` | 只读体检（见下） | 否（只读状态；不连接/不断开；可能创建 stateDir 并写探测文件） | 0（无 FAIL；未配置 provider 只是 WARN）；有 FAIL 时 1 |

**`--json`**：所有命令都支持；成功输出 `{ "ok": true, "command": "...", ... }`，失败输出 `{ "ok": false, "command": "...", "error": { "code": "...", "message": "..." } }` 到 **stdout**，且 **stderr 为空**；人类可读模式把错误写到 stderr。

**退出码**（沿用旧版风格）：

- `0` 成功（包括 `status` 的 `unconfigured`/`degraded`、代理优雅退出）；
- `1` 执行失败：网络/VPN/provider 错误、策略拦截、配置/校验/写入失败、内部错误或中止；
- `2` 用法错误：未知命令/选项、缺少 URL、未知需求、非法目标、非法端口、非回环 host 未加 `--allow-remote` 等。

**`fetch` 的安全边界**：只发 `GET`；不提供 POST、上传、长连接、流式下载；本地/内网/私有地址与 DNS 解析到非公网地址的目标直接拒绝；只允许 80/443 端口；重定向逐跳校验；响应体有字节与字符上限（默认 1 MiB / 12000 字符），二进制响应只报告元数据。

**`doctor` 检查项**：Node 版本（≥20）、策略不变量、provider 是否就绪/为何未就绪、状态目录是否可写、遗留租约（只警告，不删除/不断开）、看门狗脚本、安全边界。输出包含 `summary: {pass,warn,fail}` 与 `checks[]`。

**环境变量**（显式 config > 环境变量 > 内置默认；空字符串视为未设置）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SMART_NETWORK_PROVIDER` | — | provider 配置文件路径 |
| `SMART_NETWORK_STATE_DIR` | `~/.smart-network/runtime` | 租约文件 `lease.json`、`watchdog-provider.json` 与看门狗日志目录 |
| `SMART_NETWORK_HOME` | `~/.smart-network` | 便携/测试用：同时改默认 `provider.json` 与 `runtime/` 的父目录 |
| `SMART_NETWORK_POST_CONNECT_SETTLE_MS` | `600` | 连接确认后、首次请求前的稳定等待（0–5000） |
| `SMART_NETWORK_FETCH_RETRIES` | `1` | VPN 路由、收到响应头之前的网络失败重试次数（0–3） |
| `SMART_NETWORK_FETCH_RETRY_DELAY_MS` | `800` | 重试前等待（0–10000） |

> `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 是**其他软件**的客户端侧代理配置；本工具不读取也不修改它们。要让 `curl`/浏览器等走本地代理，请由你自行设置（见 §6）。

---

## 6. 本地 HTTP 代理（让所有支持代理的软件使用）

```powershell
smart-network proxy                       # 监听 http://127.0.0.1:8787
smart-network proxy --port 8899           # 换端口
smart-network proxy --port 0 --json       # 端口 0：系统分配；JSON 启动信息中包含实际端口（测试/脚本用）
```

- **默认只监听 `127.0.0.1`，并拒绝非本机回环客户端**；不修改系统代理。
- `--allow-remote` 是显式 opt-in：允许监听非回环地址（如 `--host 0.0.0.0`）并接受非本机客户端。**代理没有认证**，会扩大暴露面，请只在可信网络使用并自行做好访问控制。
- 支持：
  - **普通 HTTP 代理请求**：绝对形式 `GET http://host/path HTTP/1.1`（任意方法、任意请求体、转发非 hop-by-hop 请求头/响应头，流式转发）；也支持带 `Host` 头的 origin-form `/path` 请求。仅支持 `http://` 目标；`https://` 请用 `CONNECT`。
  - **HTTPS `CONNECT host:port` 隧道**：对任意 TCP 目标建立不透明明文隧道（不终止 TLS、不读取内容），支持 HTTP/2、WebSocket over TLS 等隧道内协议。
- **按 hostname 查表**（使用 `auto` 路由；与 `plan` 同一套规则）：
  - `direct`（本地/内网/国内/未知）→ 直接连接上游，**不申请租约、不调用 provider**；
  - `vpn`（命中国外规则）→ 先申请**共享租约**（引用计数），成功后连接上游；多个并发 HTTP 请求/CONNECT 隧道共享同一个 VPN 连接（`connect` 只调用一次）；**最后一个连接关闭**才 `disconnect` 并确认。外部已连接的 VPN 直接沿用、永不断开。
- **释放时机**：普通 HTTP 请求在响应结束/客户端断开/上游出错后释放；CONNECT 隧道在客户端或上游连接关闭后释放；客户端取消（在 connect 期间断开）也会在连接完成后立即释放；`proxy.close()`/SIGINT/SIGTERM 会销毁所有连接并释放租约；若仍有残留租约，关闭流程会兜底 `releaseAll()`。异常崩溃时由看门狗按租约过期兜底。
- **优雅退出**：`Ctrl+C`（SIGINT）或 SIGTERM → 停止监听、关闭连接、等待租约释放、退出码 0。`--json` 模式只在启动时打印一条 JSON（含 `listening`、`proxy`、`pacHint`）。
- **看门狗/过期保护**：租约期间心跳续期（`leaseMs` 默认 45 s，心跳默认 5 s），进程崩溃/被强杀后独立看门狗在租约过期后尝试断开；心跳停止后的过期是兜底，不是正常释放路径。
- **适用软件**：`curl -x http://127.0.0.1:8787 https://api.github.com/zen`、`git`/`npm`/`pip`（各自 `http.proxy`/`--proxy`/`HTTPS_PROXY` 配置）、浏览器/系统代理的手动 HTTP 代理设置、Electron 应用的代理开关、任何支持 HTTP 代理的客户端。**不支持代理的程序不会自动生效**：请使用其自身代理能力，或在支持 PAC 的系统上使用 §7。
- **限制**：
  - 只做 HTTP/1.1 代理（HTTPS 通过 CONNECT 走隧道，隧道内协议不受限）；没有 SOCKS4/5、没有 UDP/QUIC 转发、没有透明 TUN 模式、没有代理认证、没有缓存/日志；
  - 普通 HTTP 的 `Upgrade`（明文 WebSocket）不转发（`Upgrade`/`Connection` 按 hop-by-hop 移除）；`wss://` 走 CONNECT 可用；
  - 不按 URL 路径/端口分流（只看 hostname，端口仅用于连接上游）；`CONNECT` 的端口由客户端决定；
  - 上游响应头超时默认 120000 ms（无响应则销毁并释放租约），可用库选项 `upstreamTimeoutMs` 调整；长连接的活跃隧道会一直持有租约（设计如此，心跳会续期）；
  - `--host 0.0.0.0 --allow-remote` 下客户端地址检查仅用于提示/拒绝非本机：启用后**任何能访问该端口的客户端**都可使用你的 VPN 出口，风险自负。

用法示例：

```powershell
# 终端 A：启动代理
smart-network proxy --port 8787

# 终端 B：让 curl 走代理（仅该命令）
curl.exe -x http://127.0.0.1:8787 https://api.github.com/zen
curl.exe -x http://127.0.0.1:8787 http://www.baidu.com/

# 仅当前 PowerShell 会话（不修改系统/用户环境变量）；关闭窗口即失效
$env:HTTP_PROXY  = 'http://127.0.0.1:8787'
$env:HTTPS_PROXY = 'http://127.0.0.1:8787'
```

> Windows 上若环境中已有 `HTTP_PROXY`/`HTTPS_PROXY`，某些工具会读取它们；本工具自身**不读取**这些变量，也不修改它们。

---

## 7. PAC 生成（让浏览器/支持 PAC 的软件自动分流）

```powershell
smart-network pac                                        # 输出 PAC 到 stdout
smart-network pac --proxy 127.0.0.1:8787 -o smart.pac    # 写入文件
smart-network pac --proxy 127.0.0.1:8787 -o smart.pac --json   # 机器可读结果
```

- 生成逻辑：根据 `policy.json` 中 `route: "vpn"` 的需求域名（如 `github.com`、`google.com`、`custom.example`）生成 `FindProxyForURL(url, host)`：
  - host 等于或子域匹配任一 VPN 域名 → `PROXY 127.0.0.1:8787`（或 `--proxy` 指定值，支持 `host:port`、`[IPv6]:port`）；
  - 本地、国内、未知及其它所有域名 → `DIRECT`（包括显式的 `DIRECT` 兜底）。
- `--proxy` 会严格校验（拒绝空白、分号、引号、换行等注入形状；端口 1–65535）；PAC 只包含主机名/代理地址，**不含任何凭据**。
- 生成结果是纯 ES3 风格 JavaScript，`FindProxyForURL(url, host)` 不依赖 `dnsDomainIs` 等 PAC 扩展函数；测试中用 `vm` 与 `new Function` 验证语法并逐条断言路由结果。
- 语法示例（实际文件按规则展开）：

```js
// Smart Network PAC file. Generated by smart-network (GPL-3.0).
function FindProxyForURL(url, host) {
  var h = String(host || '').toLowerCase();
  while (h.length > 0 && h.charAt(h.length - 1) === '.') { h = h.slice(0, -1); }
  if (
    h === "github.com" || h.slice(-11) === ".github.com" || ...
  ) {
    return 'PROXY 127.0.0.1:8787';
  }
  return 'DIRECT';
}
```

**怎么用**：

1. 先启动 `smart-network proxy --port 8787`；
2. 生成 `smart.pac`；
3. 在操作系统或浏览器的代理设置里选择“使用自动代理配置/PAC 脚本”，指向 `file:///.../smart.pac`（或本机静态文件服务器 URL）。常见位置：Windows 设置 → 网络和 Internet → 代理 → 使用设置脚本；macOS 系统设置 → 网络 → 代理 → 自动代理配置；Firefox 设置 → 网络设置 → 自动代理配置 URL；
4. 也可以把 PAC 内容放进局域网静态服务器供多台设备使用（此时 `--proxy` 要填客户端可达的地址，并给 `proxy --host 0.0.0.0 --allow-remote`，风险自负）。

**也可以不用 PAC，直接设置 HTTP(S) 代理**：把软件的 HTTP 代理设为 `127.0.0.1:8787`（或设 `HTTP_PROXY`/`HTTPS_PROXY`）——所有流量都会先到本代理，由代理按 hostname 查表；直连规则不建租约。PAC 的好处只是让**未命中 VPN 规则的域名不经过代理**、直接 `DIRECT`。

**限制/注意**：

- PAC 只对**支持 PAC 的软件**生效；许多 CLI 工具、游戏、原生应用不支持 PAC；不支持的软件需自身代理配置或系统级方案（本工具不提供 TUN）。
- PAC 只能看到 `url`/`host`，不区分端口/路径；`FindProxyForURL` 不解析 DNS，因此不存在 DNS 预解析泄漏（但真正解析由代理/客户端完成）。
- **PAC 返回的 `PROXY` 没有 `DIRECT` 回退**：若 VPN 规则域名命中而本地代理未启动，请求会失败——这是有意避免“以为走 VPN 实际直连”的泄漏。请保持代理运行。
- 代理不可用或未配置 provider 时，命中 VPN 规则的请求会返回 502（明确失败）；直连规则不受影响。
- 浏览器可能用 QUIC/HTTP3 绕过代理设置；如发现部分流量绕过，请在浏览器/系统关闭 QUIC（或在支持强制代理的环境下部署）。
- 本工具不会修改系统代理或 PAC 设置；如何启用/停用由你在系统或软件里自行操作。

---

## 8. DSH 插件（表单 / 工具 / API）

- **表单**：输入框下方“智能网络”条；展开后可选择需求、填写目标 URL/域名，执行“查表接入并测试”（`fetch`）或“仅查表”（`plan`）。模式标签含 `未配置 VPN provider · 查表/直连可用`，并在未配置时显示配置指引。文案全部为通用文案，不含任何 VPN 品牌。
- **工具 `smart_network`**（`host: 'independent'`，并发安全）：
  - `action: "status"`：紧凑状态（含 `provider`、`policy`、`limits`、`safety`），不改变 VPN；
  - `action: "needs"`：列出查表规则；
  - `action: "plan"` + `target`（可选 `need`）：仅查表；
  - `action: "fetch"` + `url`（可选 `need`）：一次只读 GET；执行与 CLI `fetch` 完全相同的引擎逻辑。
  - 工具 `description` 明确说明：provider 是通用的（command / HTTP API / module）；默认直连；只断开本工具打开的连接；外部已连接 VPN 不接管；租约期间若 VPN 是系统级隧道，系统出口（包括其他应用）可能短暂经过 VPN；不修改系统代理/DNS/路由/VPN 设置；无 provider 时 `unconfigured` 但查表/直连仍可用。
- **API**（`auth: 'required'`，同源校验）：`GET /api/smart-network/status`、`POST /api/smart-network/plan`、`POST /api/smart-network/fetch`（仅返回响应 `preview`，不返回全文；请求体上限 32 KiB；跨源 403、非法 JSON 400、过大 413、方法不允许 405）。
- **插件行配置**（`config`，全部有默认值；patch 按行覆盖整个 `config`，覆盖时请重述想保留的字段）：

| 字段 | 默认 / 来源 | 说明 |
|---|---|---|
| `provider` | 未设置时用 env `SMART_NETWORK_PROVIDER` 或默认路径 | **provider 对象**（内联，结构与 `provider.json` 相同）或**配置文件路径字符串**。内联对象的相对 `modulePath` 以 `providerBaseDir` 为基准，建议直接写绝对路径 |
| `providerBaseDir` | 进程 cwd | 内联 provider 中相对 `modulePath`/`cwd` 的解析基准 |
| `stateDir` | `~/.smart-network/runtime`（或 `SMART_NETWORK_STATE_DIR`） | 租约/看门狗目录 |
| `connectTimeoutMs` | `45000` | 等待 provider 进入 connected 的预算；也作为 provider 默认超时 |
| `fetchTimeoutMs` | `30000` | 单次 fetch 尝试的总超时（含重定向与读取正文） |
| `disconnectTimeoutMs` | `15000` | 断开并确认 disconnected 的预算 |
| `postConnectSettleMs` | `600`（env `SMART_NETWORK_POST_CONNECT_SETTLE_MS`） | 连接确认后、首次请求前的稳定等待（0–5000）；等待后再次确认 connected |
| `fetchRetries` | `1`（env `SMART_NETWORK_FETCH_RETRIES`） | VPN 路由、收到响应头前的网络失败重试（0–3） |
| `fetchRetryDelayMs` | `800`（env `SMART_NETWORK_FETCH_RETRY_DELAY_MS`） | 重试前等待（0–10000） |
| `leaseMs` / `heartbeatMs` | `45000` / `min(5000, floor(leaseMs/3))` | 看门狗过期时长 / 心跳续期间隔 |
| `pollMs` | `500` | 等待状态/租约轮询间隔（100–2000；provider 默认轮询也用它） |
| `maxResponseBytes` / `maxResponseChars` | `1048576` / `12000` | 响应读取字节上限 / 返回字符上限 |
| `maxRedirects` | `3` | 同通道路由重定向上限（0–5） |
| `watchdog` | `true` | 是否启动独立看门狗（仅测试/排查时建议关闭） |

插件行示例（内联 HTTP provider + 自定义状态目录）：

```yaml
- insert:
    - id: smart-network
      name: smart-network
      config:
        # stateDir 可留空（默认用 os.homedir() 下的 .smart-network/runtime）；如显式填写请用绝对路径
        watchdog: true
        provider:
          schema: 'smart-network.provider/1'
          type: http
          name: myvpn-api
          endpoints:
            status:
              url: 'http://127.0.0.1:9999/status'
              headers: { Authorization: 'Bearer ${MYVPN_TOKEN}' }
              jsonPath: 'state'
            connect:
              url: 'http://127.0.0.1:9999/connect'
              method: POST
              headers: { Authorization: 'Bearer ${MYVPN_TOKEN}' }
            disconnect:
              url: 'http://127.0.0.1:9999/disconnect'
              method: POST
              headers: { Authorization: 'Bearer ${MYVPN_TOKEN}' }
          states: { connected: [connected], disconnected: [disconnected], connecting: [connecting], disconnecting: [disconnecting] }
```

> 最省事的 DSH 接入方式：先 `smart-network provider set --file ...` 写到默认 `~/.smart-network/provider.json`（或设置 `SMART_NETWORK_PROVIDER`），插件行保持 `config: {}` 即可。`${MYVPN_TOKEN}` 由启动 DSH 的进程环境提供。插件不会在启动时主动连接 VPN；启动时只会尝试恢复**遗留的自有租约**（读 `stateDir/lease.json`，仅当 `owner: "smart-network"` 且 `owned: true` 时断开并清理；外部租约不碰）。

---

## 9. 策略表与自定义

`policy.json` 是唯一的路由依据（`version: 1`，`defaultRoute: "direct"`）。当前类别：

| need | route | 说明 |
|---|---|---|
| `auto` | auto | 按目标域名自动查表（唯一 auto 行） |
| `local` | direct | 回环/局域网/内网域名与私有地址（`.local`、`.lan`、`.internal`、`.home.arpa`） |
| `domestic` | direct | 国内站点与 `.cn` 域名（`baidu.com`、`qq.com`、`bilibili.com`…） |
| `github` | vpn | GitHub 主站/API/raw/Pages/容器镜像 |
| `global-dev` | vpn | npm、PyPI、Cargo、Go、Docker、Maven 等海外软件源/开发者站点 |
| `global-ai` | vpn | OpenAI、Anthropic、Google AI、xAI、Hugging Face、Perplexity 等 |
| `global-research` | vpn | 海外资讯、学术论文与出版机构 |
| `global-media` | vpn | 海外社媒/视频/通讯（YouTube、X、Reddit、Discord 等） |
| `global-web` | vpn | 海外通用网站/搜索（Google、Wikipedia、DuckDuckGo 等） |
| `ip-check` | vpn | 国际出口自检（checkip.amazonaws.com 等） |
| `custom` | vpn | **示例行**：占位域名 `custom.example`（保留域名，不指向真实服务）；把它换成你自己的海外域名即可 |

**自定义**：编辑 `policy.json`，在 `custom` 行（或新增合法 id 的行）里改 `domains`。校验规则（`policy.js`）：

- `defaultRoute` 必须为 `direct`；必须恰有一个 `id: "auto"` 的 auto 行；至少一个 vpn 行；
- `id` 匹配 `^[a-z][a-z0-9-]{0,31}$` 且唯一；每行必须 `label`/`description` 有 `en` 与 `zh`、`example` 为 http(s) URL；
- 域名会小写化、去 `*.` 前缀、去尾点；vpn 行禁止以 `.` 开头的宽泛 TLD 模式，且至少一个域名；direct 行（除 `local`）至少一个域名；
- 域名匹配为“精确或子域”（`github.com` 匹配 `github.com` 与 `api.github.com`，不匹配 `notgithub.com`）；多行命中时取最长 pattern。

修改后运行 `node --test`（策略与 PAC 测试会校验新表）与 `smart-network needs`/`plan` 验证。`pac` 会自动把新增 VPN 域名写入生成结果；`fetch`/`proxy` 自动生效（DSH 插件需重载以重新读取策略）。

---

## 10. 安全边界（请逐条阅读）

1. **默认直连、默认拒绝**：本地/内网/私有地址、国内规则、未命中任何规则的公网目标都走直连；VPN 路由必须命中明确规则。
2. **只断自己的连接**：只有本进程持有的租约（`owner: "smart-network"`, `owned: true` + 本次 token）才会被断开；外部已连接的 VPN 绝不 `connect`/`disconnect`/重连；看门狗也只在自有租约过期且状态非 disconnected 时才断开，外部/未知租约不碰。
3. **租约隔离与串行化**：CLI `fetch` 的国际请求在主进程内串行排队（同一时刻一个 fetch 租约、一次只读 GET）；`provider` 的 connect/disconnect 与租约 acquire/release 在管理器内串行（互斥队列），并发代理连接通过引用计数共享同一租约。
4. **重定向同路由**：逐跳重新查表；路由变化或 VPN 目标离开当前需求白名单即阻断（`E_REDIRECT_BLOCKED`），不重试。
5. **`fetch` 的 SSRF 边界**：本地/私有 IP 与本地主机名直接拒绝；域名 DNS 解析结果任一为非公网地址即拒绝；仅 80/443 端口；不内嵌凭据；只 GET；响应上限。注意：`proxy` 是通用转发器，**有意允许转发到本地/内网目标**（否则无法访问本机服务），它不做 DNS 解析过滤；请不要把代理暴露给不可信客户端（默认仅回环已缓解；`--allow-remote` 风险自负）。
6. **重试范围**：只有 VPN 路由、收到响应头之前的网络失败才在同一租约内重试；直连、HTTP 4xx/5xx、重定向/策略错误都不重试。
7. **失败/取消也释放**：连接失败、fetch 失败、取消、跨路由重定向、代理客户端断开、上游失败、进程退出都会触发释放；释放失败时保留租约并警告，由独立看门狗在租约过期后重试（默认 `leaseMs` 45 s）。
8. **看门狗**：独立子进程（`watchdog.mjs`），只读取租约文件与 `watchdog-provider.json`；租约到期后使用同一 provider 断开并确认，然后删除租约；对外部/非法租约直接退出。租约文件与看门狗 provider 文件以 `0600`（POSIX）尽力写入；日志只含状态/租约 ID，不含请求内容。看门狗是**兜底**，不是正常释放路径。
9. **不修改系统网络**：不写系统代理/自动代理、DNS、路由表、网卡、hosts、防火墙；不执行 `netsh`/`networksetup`/`iptables` 等；不修改 VPN 的区域/协议/profile/split-tunnel/设置；只调用你 provider 中声明的命令/HTTP 端点/模块方法。
10. **`command` 不经 shell**：`execFile` 直接执行，参数来自你配置的数组；不存在把 URL/域名拼进命令的路径。Windows 上 `.cmd`/`.bat` 不能直接执行（会报清晰错误），请用 `.exe`。
11. **`http` 凭据**：推荐 `${ENV_NAME}` 引用；不跟随重定向；错误信息不打印 header 值；provider 文件本身若写了明文凭据，请注意文件权限与备份泄漏风险。
12. **`module` 信任边界**：模块是用户提供的本地代码，拥有当前进程权限；只加载你信任的模块。
13. **租约期间的系统级 VPN 影响**：如果 provider 连接的是系统级隧道，租约期间其他应用/直连流量也可能走 VPN（见 §2 提醒）；这不是按应用分流，无法由本工具消除。
14. **DSH 插件/API**：API 路由 `auth: 'required'` + 同源校验；工具与 API 均复用同一引擎与安全边界；插件不启动后台代理、不修改系统设置。

---

## 11. 隐私与数据

- **无遥测、无统计上报、无账号、无云端**；不访问除“你请求的目标”和“你 provider 声明的端点”以外的网络。
- 状态目录（默认 `~/.smart-network/runtime/`）可能包含：`lease.json`（租约 ID、目标 hostname、时间戳、引用计数）、`watchdog-provider.json`（规范化后的 provider 配置，供看门狗使用；若 provider 配置含明文秘密则此处也会有，建议使用 `${ENV}`）、`lease.json.watchdog.log`（看门狗日志：时间、PID、租约 ID、状态、错误摘要）。**不会**写入请求/响应正文。
- CLI `fetch` 的人类输出与 `--json` 会按你的要求把正文打印/返回（受字符上限约束），可能含敏感内容，请自行控制输出与分享；DSH API 只返回 `preview`（最多 800 字符）。
- `proxy` 不记录请求日志；它只是转发流量。请求经过的 VPN provider 或上游服务按其各自隐私策略处理数据。
- `pac` 文件只含 VPN 规则域名与本地代理地址，不含凭据、不含你的浏览历史。
- CLI 的 `provider show` 会打印 provider 配置（保留 `${ENV}` 引用，不打印变量值）；`provider test` 只显示状态与出口 IP。

---

## 12. 限制与已知问题

- **需要你自己有可用的 VPN 与可非交互控制的接口**：本工具不提供 VPN、账号、节点或认证；`provider test` 已验证连通不代表 `connect` 一定能成功（取决于你的 VPN 是否已登录、是否有权限、CLI 是否阻塞/交互、API 是否按约定变化）。
- **自动化测试只使用本地假 provider 与本地 HTTP/TCP 回显服务器**；真实 VPN 端到端（真实隧道、真实系统路由切换、真实网络失败）未纳入 CI，需要按你的环境实测。CI 只验证协议适配器、状态机、租约、代理/PAC 与安全边界逻辑。
- **DSH 插件**：已通过 mock `ctx` 测试注册、通用文案、工具调用与内联 provider；**未在本仓库的自动化测试中启动真实 DSH 宿主**验证表单渲染/热加载，需安装到实际 DSH profile 后确认（旧版表单与 API 的集成方式保留，包名/模块 ID 改为 `smart-network`，与旧包 `@local/*`/`dsh-*` 不兼容，需要移除旧插件并重新安装）。
- **`command` 适配器**要求命令输出可被 `states` 解析；不识别彩色 ANSI 输出（若 CLI 在非 TTY 下仍输出 ANSI 转义，请用正则或改用 `module`）。不处理交互式提示；不会自动处理需要 `sudo`/管理员权限的 CLI（除非你配置的命令自身可提权/已授权）。Windows 批处理包装器不可用（见 §4.1）。
- **`http` 适配器**默认不跟随重定向、假定状态可表示为标量/文本；复杂认证（OAuth 刷新、多步挑战）需要 `module` 或前置代理服务。请求/响应体无流式处理（provider 状态/控制调用，不是数据面）。
- **`module` 适配器**没有沙箱/超时强制（`connect()` 若永不 resolve 会一直等待）；请自行在模块里做超时/取消。建议在模块内只做 VPN 控制，不要执行不可信代码。
- **代理**：只支持 HTTP/1.1 代理协议、HTTP 明文转发与 CONNECT；不支持 SOCKS、UDP/QUIC、透明代理、代理认证、明文 WebSocket Upgrade、HTTP/3；不按路径分流；长连接活跃期间租约一直保持；`--allow-remote` 无认证。
- **PAC**：仅对支持 PAC 的软件有效；`PROXY` 无 `DIRECT` 回退（代理没开就失败）；不处理 QUIC 绕过；系统/浏览器设置需你自行完成，本工具不自动安装。
- **策略表是静态内置的**（`policy.json`）：CLI/DSH 使用包内同一份表，不读取外部 policy 文件；需要自定义时改文件并重载/重新打包。域名表只是常见站点集合，不保证覆盖全部；未命中默认直连（这正是设计目标）。
- **平台**：核心在 Windows + Node 22 上完整测试；Unix 上使用 `process.execPath`/`execFile` 的 `command` provider 与代理测试应当通用，但未在本机实际跑 Unix 套件（CI 配置了 ubuntu + windows 矩阵，以 CI 结果为准）。`SMART_NETWORK_HOME`、路径大小写/盘符等按 Node 语义处理。
- **看门狗**在 Windows 上以 `detached` 进程启动；若系统在租约期间休眠/断电，看门狗会在恢复后按到期时间处理（若进程已被终止）。
- **真实网络失败/超时**的 `fetch` 行为受 Node 内置 `fetch`（undici）与目标站点影响；不会重试 HTTP 错误码，避免放大请求。

---

## 13. 生态实例（可选，独立维护）

- **ExpressVPN 中文助手**（独立仓库，可选外部实例）：<https://github.com/mrchen881006-fourth/expressvpn-zh-assistant>。它展示如何把某个具体 VPN 作为**外部 provider**接入本产品；本仓库**不包含**它的代码、provider 或默认路径，也不要求安装它。本产品对所有 VPN 保持中立；`examples/providers/` 中只提供 `myvpn` 占位示例。若要参考它的 provider 配置，请阅读该仓库的说明并自行评估其许可证、安全性与适用性。

> 除上述生态链接外，本仓库源码、CLI、DSH 插件、locale、策略表、测试与示例均不包含任何具体 VPN 品牌名称、路径或默认值。

---

## 14. 开发与测试

```powershell
cd products/smart-network
node --test                         # 全量 84 项测试（Node 22.22.2 实测约 7 s）
node --test tests/provider.test.mjs # 仅 provider 相关
node --test --test-timeout=30000    # CI 用法（超时保护）
npm pack --pack-destination dist    # 产出 dist/smart-network-1.0.0.tgz
```

当前测试覆盖（84 项，全部通过）：

| 文件 | 项数 | 覆盖 |
|---|---|---|
| `tests/policy.test.mjs` | 7 | 自动查表、最具体规则、国内/本地/未知直连、显式需求白名单、`custom` 示例、主机名/IP 解析、策略校验（拒绝宽泛 TLD、重复行、默认 vpn 等） |
| `tests/engine.test.mjs` | 18 | 旧行为 16 项全部保留（被动 status、直连不碰 VPN、国际租约 connect→prove→release、外部 VPN 不接管、失败/取消/跨路由重定向释放、同路由重定向、并发串行、本地/私有/DNS 私有拦截、连接失败清理、释放失败→看门狗路径、启动恢复只断自有、租约文件续期）+ 无 provider 直连可用/VPN 失败明确 + 非法配置 degraded 且直连可用 |
| `tests/robustness.test.mjs` | 10 | 默认配置/环境变量优先级/夹取、provider 来源优先级（config > env > 默认 > 内联）、settle 等待与连接掉线、VPN 路由内有限重试（成功/耗尽/重定向不重试/HTTP 503 不重试/直连不重试）、重试等待期间取消仍释放。注：旧 10 项中 9 项保留；旧的“Windows 默认安装路径自动检测”测试因新版本**不内置任何 VPN 默认路径**而按设计替换为 provider 来源优先级测试 |
| `tests/cli.test.mjs` | 8 | `--help`/`--version`、needs、plan、command provider status（idle/external）、本地/私有 fetch 拒绝、直连 fetch 输出（JSON/中文）、18 组用法错误（退出码 2）、JSON 拒绝输出保持机器可读 |
| `tests/api.test.mjs` | 2 | 同源 API status/plan/sanitized fetch、跨源/坏 JSON/超大/错误方法 |
| `tests/watchdog.test.mjs` | 4 | 过期自有租约断开并退出、外部租约不动、活动租约等待/移除后退出、缺参数退出 2 |
| `tests/doctor.test.mjs` | 5 | 无 provider（WARN 但成功）、command provider 健康且不 connect/disconnect、遗留租约只警告不删除、非法配置 FAIL 退出 1、`status` 区分 unconfigured/degraded 且给指引 |
| `tests/provider.test.mjs` | 12 | 示例校验与默认值、非法/不安全配置拒绝、状态匹配语义与优先级、JSON path/`${ENV}` 展开/缺失报错、command 真实子进程（connect/disconnect/ip/env/cwd）、错误命令/未知状态、http provider 本地 API 全流程（headers/body/jsonPath）、非 2xx/重定向/坏 JSON/超时/未知状态、module 例子与契约校验、内联 http provider 走完整 engine fetch、provider CLI show/set/test/stdin/`--provider`/失败不覆盖、module 路径规范化 |
| `tests/proxy.test.mjs` | 13 | 直连 HTTP 转发（POST/PATCH/DELETE 体/头、hop-by-hop 剥离）、直连 CONNECT、VPN HTTP 请求 connect→forward→release、并发 CONNECT 共享租约/引用计数（断开第一个不断、最后一个才断）、外部 VPN 不接管、连接失败 502 清理（HTTP+CONNECT）、上游失败释放（HTTP+CONNECT）、关闭代理释放并停止监听、连接中客户端中止不泄漏、无 provider 时代理直连可用、非回环绑定必须 `--allow-remote` + 回环校验、proxy CLI 启动/直连/优雅 abort、非法 host 退出 2 |
| `tests/pac.test.mjs` | 3 | PAC 语法（`vm.Script` + `new Function` + 新上下文执行）、VPN 域名 PROXY / 本地国内未知 DIRECT 逐条用例、代理地址校验与注入形状拒绝、CLI stdout/JSON/`-o`/`--proxy` 非法/空输出 |

开发约定：保持零第三方依赖与 Node 20+；新增 provider 类型需实现 `validate*`/`create*` 并补充测试与 `examples/`；不引入具体 VPN 品牌/默认路径；代码保持纯 ESM。详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [docs/DETAIL.md](docs/DETAIL.md)。

---

## 15. 许可证与支持

- 许可证：**GNU General Public License v3.0**（见 [LICENSE](LICENSE)）；版权与第三方说明见 [NOTICE](NOTICE)；安全报告见 [SECURITY.md](SECURITY.md)；变更见 [CHANGELOG.md](CHANGELOG.md)。
- 本项目免费、开源，所有功能对所有人开放。若它节省了你的时间，你可以**自愿**支持维护：TRON（TRC-20）网络 USDT，建议 10 USDT，地址 `TVi9di5dPZQySo37uLqEpRuABu13Cia2Ww`。**不是付费墙、不是订阅、不附带任何服务承诺**；转账前请阅读 [SUPPORT.md](SUPPORT.md) 的风险说明并逐字符核对地址（[支持卡片](docs/images/support-card.png) 中的二维码仅作便利，若图片与文字不一致以文字地址为准）。
