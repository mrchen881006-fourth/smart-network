# smart-network 技术细节

本文说明实现结构、状态机、错误语义与测试边界。面向维护者与想接入自定义 provider 的读者；使用说明见根目录 [README](../README.md)。

## 1. 模块地图

| 文件 | 职责 |
|---|---|
| `errors.js` | `SmartNetworkError`（engine/lease 共用错误类型） |
| `policy.js` + `policy.json` | 纯函数查表：策略校验、URL/hostname 解析、本地/私有地址判定、`resolvePlan` |
| `provider.js` | provider schema 校验、来源解析、文件加载、`createProvider` 分派、默认路径（`~/.smart-network/provider.json`） |
| `providers/shared.js` | 状态模式编译/匹配、`${ENV}` 展开、JSON 路径、轮询、`ProviderError` |
| `providers/command.js` | `command` 适配器：`execFile` 直接执行、状态解析、connect/disconnect 轮询、IP 解析 |
| `providers/http.js` | `http` 适配器：声明式端点、env 展开 header、JSON 路径/文本状态、错误分类 |
| `providers/module.js` | `module` 适配器：动态 `import`、`createProvider` 契约校验、状态归一 |
| `lease.js` | `LeaseManager`：串行队列、引用计数、租约文件、心跳、看门狗启动、外部 VPN 识别、恢复/释放 |
| `engine.js` | `SmartNetworkEngine`：查表、单请求 fetch、重定向校验、重试、状态汇总；注入式 provider/fetch/DNS/watchdog 便于测试 |
| `proxy.js` | `SmartNetworkProxy`：HTTP 转发、CONNECT 隧道、共享租约、回环守卫、优雅关闭 |
| `pac.js` | PAC 地址校验、VPN 域名提取、`generatePac` |
| `cli.js` | 参数解析、人类/JSON 输出、`provider`/`proxy`/`pac`/`doctor` 命令、退出码映射 |
| `watchdog.mjs` | 独立看门狗：读取过期租约 → 用同一 provider 断开并确认 → 删除租约 |
| `api.js` | DSH 同源 API：`/status`、`/plan`、`/fetch`；同源校验、体积上限、错误映射 |
| `index.js` | DSH 插件入口：`smart_network` 工具、API 注册、启动时恢复遗留租约 |
| `client.js` | DSH 客户端表单（`window.__ModuleLoader__`，模块 ID `smart-network`）；内嵌中英文文案 |
| `locale/{zh,en}.json` | 插件元数据（标题/说明） |

入口：`bin/smart-network.mjs` → `runCli`。

## 2. 查表与安全不变量

`resolvePlan(policy, { need, target })` 顺序：

1. 目标 hostname 为本地/内网/私有地址 → `direct`，`reason: "local-network-direct"`，`matchedBy: "local-guard"`，`needId` 归到 `local`（即使显式选了国际需求）。
2. 命中国内或其它 `direct` 行的域名 → `direct`（`domestic-domain-direct`）。
3. 显式 `direct` 需求 → `direct`（`selected-direct-need`）。
4. 显式 `vpn` 需求：目标在该需求白名单内 → `vpn`；否则 `direct`（`target-outside-selected-need`，fail-closed）；无目标时返回 `vpn`（`need-only`）。
5. `auto`：命中任一 `vpn` 行（多个命中取最长 pattern）→ `vpn`；否则 `direct`（`default-direct`）。

校验（`validatePolicy`）：`version === 1`、`defaultRoute === "direct"`、恰一个 `auto`、至少一个 `vpn` 行；id 唯一且合法；每行 `label`/`description` 含 `en`/`zh`、`example` 为 http(s) URL；vpn 行至少一个域名且不能是 `.tld` 宽泛模式；direct 行（`local` 除外）至少一个域名；vpn 域名规范化后不得重复。

域名匹配 `matchesDomain`：`host === pattern || host.endsWith('.' + pattern)`；不以 `.` 开头的 vpn pattern 不会匹配 `notgithub.com`。`isNonPublicIp` 覆盖 0/8、10/8、127/8、100.64/10、169.254/16、172.16/12、192.168/16、192.0/24、198.18/15、224/4+、`::`、`::1`、fc00::/7、fe80::/10、ff00::/8、IPv4-mapped；`isLocalHostname` 额外覆盖 `localhost`、`.localhost`、`.local`、`.lan`、`.internal`、`.home.arpa` 与单标签内网名。

## 3. Provider

### 3.1 来源解析

- `normalizeConfig(raw, env)`（`engine.js`）：`raw.provider` 为对象 → 内联；非空字符串 → 路径（`resolve`）；否则 env `SMART_NETWORK_PROVIDER` → 路径；否则默认 `defaultProviderPath(env)`。同时记录 `providerFromDefault` 与 `providerSource`（`inline`/`config`/`env`/`default`）。
- 默认路径：`SMART_NETWORK_HOME`（若设置）或 `~/.smart-network` 下的 `provider.json`；`stateDir` 默认同根下的 `runtime/`。
- 引擎首次需要 provider 时（`status`/`fetch`/代理租约）解析并**成功即缓存**；失败不缓存，因此运行中的插件/CLI 可在用户写入 provider 后自动恢复（CLI 每条命令是新进程）。
- 默认路径缺失 → `unconfigured`（`E_PROVIDER_UNCONFIGURED`，`status` 不当作错误）；显式路径缺失 → `E_PROVIDER_NOT_FOUND`；配置/模块/环境错误 → 对应 `E_PROVIDER_*`，`status` 为 `degraded`。

### 3.2 校验与规范化

`validateProviderConfig(raw, { baseDir, defaults })`：

- 顶层必须是对象；`schema === "smart-network.provider/1"`；`type ∈ {command, http, module}`；各类型拒绝未知字段并给出允许列表；
- 时间字段必须是整数且在范围内（`timeoutMs` 100–300000；`connectTimeoutMs`/`disconnectTimeoutMs` 100–300000；`pollMs` 10–10000）；缺省时取 `defaults`（engine 传入 `connectTimeoutMs`/`disconnectTimeoutMs`/`pollMs`）；
- 返回的规范化对象可 JSON 序列化（不保留 RegExp 实例、不展开 `env` 引用），可直接写入 provider 文件/看门狗配置。

`command` 校验：`command` 非空字符串；`commands.status/connect/disconnect` 必须为字符串数组（可空）；`ip` 可选；`cwd` 解析为绝对；`env` 键符合 `[A-Za-z_][A-Za-z0-9_]*` 且值为字符串；`states` 见 §3.3。
`http` 校验：`endpoints.status/connect/disconnect` 必填、`ip` 可选；每个端点 `url` 用“把 `${ENV}` 替换为占位符”后的结果做 URL 校验（http/https、无内嵌用户名/密码、无空白/控制字符）；`method` 白名单；header 名符合 token 规则且值单行；GET/HEAD 不允许 body；`jsonPath` 非空。
`module` 校验：`modulePath` 非空且解析为绝对后必须是存在的文件；`options` 必须是 JSON 可序列化对象。

### 3.3 状态匹配

`compileStates` 把 `states` 编译为 `{ connected: Pattern[], ... }`，Pattern 为 `{kind:'literal', value}` 或 `{kind:'regex', source, flags}`。

- 键集合严格限制为四种 canonical 状态；`connected` 与 `disconnected` 必填；每项至少一个 pattern。
- 字符串以 `/` 开头 → 按 `/pattern/flags` 解析（`lastIndexOf('/')` 分隔；flags 仅 `i/m/s/u`）；否则按整行、trim、大小写不敏感精确匹配。
- 对象形式 `{ regex, flags? }` 编译为正则；每次测试都新建 RegExp，避免 `lastIndex` 残留。
- `parseStateText(text, states)` 按 `disconnected → disconnecting → connected → connecting` 顺序扫描所有 trim 后的非空行；先解决 `Disconnected` 含 `connected`、`Disconnecting` 含 `connecting` 的子串冲突。无匹配返回 `unknown`。
- `command.getState` 在 `stdout` 无匹配时再尝试 `stderr`；`http.getState` 在配置 `jsonPath` 时先取 JSON 标量再走同一匹配。适配器把 `unknown` 转成 `E_PROVIDER_STATE`（带截断输出，便于排错）。

### 3.4 `command` 执行

`run(key, timeoutMs)` → `execFile(config.command, args, { timeout, windowsHide, maxBuffer: 1 MiB, cwd, env: { ...process.env, ...expandEnvDeep(config.env) } })`。**不传 `shell`**。

- 错误映射：超时（`error.killed`/`ETIMEDOUT`）→ `E_PROVIDER_TIMEOUT`；`ENOENT` → 找不到可执行文件（提示 `.exe`，不要 `.cmd/.bat`）；`EACCES/EINVAL/EPERM` → 无法直接执行；其它非零退出 → `E_PROVIDER_COMMAND`，含退出码与截断的 stderr/stdout。
- `connect()`：`run('connect', connectTimeoutMs)` → 以剩余预算轮询 `getState()` 到 `connected`。
- `disconnect()`：先读状态；已 `disconnected` 直接返回；否则 `run('disconnect', disconnectTimeoutMs)`；若命令失败但状态已 `disconnected` 视为成功，否则 `E_PROVIDER_DISCONNECT`；成功则轮询到 `disconnected`。
- `getIp()`：取 `ip` 命令输出的首个非空行；`Unknown`/空 → `null`；命令失败向上抛（engine 的 `_safeVpnIp` 吞掉并返回 `null`）。

### 3.5 `http` 执行

`request(name, timeoutMs)`：

- 展开 `url`/`headers`/`body` 的 `${ENV}`（`E_PROVIDER_ENV`，错误只含变量名+字段）；`body` 自动 `JSON.stringify`，未显式设置 content-type 时补 `application/json`。
- `fetch(url, { method, headers, body, redirect: 'manual', signal })`，超时由 AbortController 控制（`E_PROVIDER_TIMEOUT`）；网络错误 `E_PROVIDER_HTTP`；响应文本上限 1 MiB；3xx 与非 2xx 一律 `E_PROVIDER_HTTP_STATUS`（含模板 URL、状态、最多 200 字符片段）。
- `jsonField`：`JSON.parse` 失败/路径不存在 → `E_PROVIDER_PARSE`；`status` 字段为 null/对象 → `E_PROVIDER_STATE`。
- `connect()`：POST 端点 → 在 `connectTimeoutMs` 内轮询 `getState()` 到 `connected`；`disconnect()` 同 `command` 语义（请求失败但状态已断开视为成功）。

### 3.6 `module` 执行

`import(pathToFileURL(modulePath).href)`；取 `createProvider`（或 `default.createProvider`）；以 `{ ...config, options: config.options ?? {} }` 与 `{ env, fetch, sleep, log }` 调用（可 async）；校验返回值含 `getState/connect/disconnect` 函数；`getIp` 可缺省。包装后的方法：`getState` 结果小写归一并校验 `KNOWN_STATES`；`getIp` 归一 `Unknown`/空为 `null`。模块加载/工厂抛出/契约不符 → `E_PROVIDER_MODULE`。

## 4. LeaseManager

状态：`activeLease | null`、`releaseFailure | null`、`heartbeatTimer`、串行队列 `queue`、`disposed`。所有 `acquire`/`release`/`releaseAll`/`recoverStaleLease` 的相关操作都经由 `_enqueue` 串行。

`acquire({ targetHost, signal })`：

1. 解析 provider（缓存）。若已有 `activeLease` → `refCount++`、写回租约文件、立即返回 `{leased:true, joined:true, token}`。
2. 读状态：错误 → `E_VPN_STATUS`；`connected` → `{leased:false, mode:'external'}`（**不**创建租约、不 connect/disconnect）；`connecting/disconnecting` → 在 `connectTimeoutMs` 内每 `pollMs` 重读，直到 `connected`（external）或 `disconnected`（继续）；`unknown` 或超时 → `E_VPN_STATUS` / `E_VPN_BUSY`。
3. 创建 `{ id: uuid, owner:'smart-network', pid, owned:true, targetHost, refCount:1, stateBefore:'disconnected', createdAt, startedAt, expiresAt }`；写 `lease.json`（tmp+rename，`0600` 尽力）；若 `watchdog` 开启且 provider 配置可用：写 `watchdog-provider.json`，detached 启动 `watchdog.mjs --lease ... --provider ... --disconnect-timeout ... --poll ...`（`ELECTRON_RUN_AS_NODE=1`，stdio ignore）；启动心跳（每 `heartbeatMs` 续 `expiresAt` 并重写租约）。
4. `provider.connect()` → 读状态必须 `connected`；`postConnectSettleMs > 0` 时等待后再次确认仍 `connected`；读取 IP。
5. 任一步失败 → `_releaseInternal`（见下）；错误消息追加“；已确保 VPN 断开”或“；自动断开未确认，看门狗会重试：...”。被包装为 `E_VPN_CONNECT_FAILED`（或保留已是 `SmartNetworkError` 的 code）。

`release(token)`：token 为空 → no-op；token 不匹配 `activeLease.id` → `{ok:true, alreadyReleased:true}`（**不会**碰外部/别人的租约）；`refCount--` 仍 >0 → 写回文件并返回 `{ok:true, stillHeld:true, stateAfter:'connected'}`；归零 → 解析 provider → `_releaseInternal`。

`_releaseInternal(lease, provider)`：停心跳 → `provider.disconnect()`（捕获错误）→ 读状态；`stateAfter === 'disconnected'` 则成功：清 `releaseFailure`、清 `activeLease`、`_removeLeaseFileIfOwned(token)`（只删 id 相同的租约文件）、返回 `{ok:true, released:true, stateAfter}`；否则**保留租约文件**、清 `activeLease`、记录 `releaseFailure = { at, message }`、返回 `{ok:false, error}`。失败后看门狗会在文件过期后接管（心跳已停，`expiresAt` 不再续期）。

`releaseAll()`：关闭兜底，强制 `refCount = 1` 后释放当前自有租约。

`recoverStaleLease()`：读 `lease.json`；缺失/非 JSON/`owner !== "smart-network"`/`owned !== true`/缺 `id` → `{recovered:false}`（外部/非法租约永不碰）；若与当前活动租约同 id → 不处理；否则解析 provider → `disconnect()` → 读状态必须 `disconnected` → 仅删同 id 租约 → `{recovered:true, leaseId}`；失败返回 `{recovered:false, error}`。

`dispose()`：标记 disposed，释放当前租约（若存在）；不等待看门狗退出（若释放失败，看门狗仍在）。

**看门狗**（`watchdog.mjs`）：参数 `--lease`、`--provider`、`--disconnect-timeout`、`--poll`；缺 lease/provider → 退出 2。循环读租约：缺失 → 退出 0；非自有 → 不碰并退出；JSON 瞬时不可读 → 重试；`owned !== true` 或 `expiresAt` 非数字 → 不碰退出；未过期 → sleep（上限 `pollMs`）；过期 → 加载 provider，读状态：`disconnected` → 仅删同 id 租约并退出；否则 `disconnect()` + 再确认 `disconnected`（带 `disconnectTimeoutMs + 5000` 上限）→ 仅删同 id 租约，日志 “released by watchdog”；任一步失败 → 记日志、清空 provider 缓存、2 s 后重试；超过 `max(120 s, 6 × disconnectTimeoutMs)` 放弃并退出 1。看门狗日志写 `lease.json.watchdog.log`（只含时间、PID、租约 ID、状态/错误摘要）。

## 5. Engine.fetch 管线

`fetch(input, signal)`：

1. 已 disposed → `E_DISPOSED`；已取消 → 抛取消原因；URL 缺失 → `E_URL_REQUIRED`（400）；解析/策略校验 → `E_INVALID_TARGET`/`E_UNKNOWN_NEED` 等（映射为 `SmartNetworkError`，status 400；CLI 把策略类错误归为退出码 2）。
2. 本地/私有目标 → `E_LOCAL_FETCH_BLOCKED`；端口非 80/443 → `E_INVALID_TARGET`；`_ensurePublicTarget` 做 DNS 解析并拒绝任何非公网结果（`E_DNS_FAILED`/`E_PRIVATE_ADDRESS`）。
3. `direct`：读一次状态（用于报告/警告），执行 `_fetchFollowing`；不重试；payload 含 `vpn:{mode:'none'|'external', leased:false, ...}`；外部已连接时加警告；provider 不可用（非 `E_PROVIDER_UNCONFIGURED`）时也加“无法读取当前 VPN 状态”的警告。
4. `vpn`：进入进程内串行队列 `vpnQueue`（上一个 fetch 的租约完全释放后下一个才开始）→ `_fetchWithVpnLease`：`leases.acquire` → `_fetchFollowingWithRetry` → `finally: leases.release(token)`。若 `release.stillHeld`（同进程其它连接/代理共享）则 `vpn.released=false` 并加“租约仍由其他活动连接共享”的警告，不把共享误报成断开。

`_fetchFollowing(plan, signal)`：每次尝试独立 AbortController + 总超时 `fetchTimeoutMs`；循环跳转：

- 重新解析/校验 URL 形状、端口、DNS 公网性；
- `fetchImpl(url, { method:'GET', redirect:'manual', headers, signal })`；网络层抛错（未拿到响应头）→ `E_FETCH_FAILED`，`retryable: true`；超时 → `E_FETCH_TIMEOUT`（`retryable: true`）；取消 → 抛取消原因。
- 3xx + Location → 取消 body；超过 `maxRedirects` → `E_TOO_MANY_REDIRECTS`；`new URL(location, current)`；下一跳重新 `plan` 校验（`_validateRedirect`）：路由必须一致、VPN 路由必须仍属同一 `needId`，否则 `E_REDIRECT_BLOCKED`（不 retryable）；记录 redirects。
- 非重定向：`readLimitedBody`（非文本 content-type → 二进制不读正文；文本按 `maxResponseBytes` 截断）；`boundChars` 按 `maxResponseChars`；返回请求/响应/正文/redirects/duration/finalUrl。

重试条件：`attempt <= fetchRetries && !signal.aborted && error instanceof SmartNetworkError && error.retryable === true`；每次重试前 `fetchRetryDelayMs`（可被取消中断）；耗尽后消息追加“（已尝试 N 次）”。

`status()`：`_providerAttempt` → 状态/错误 → 模式判定优先级：`active`（有活动租约）> `release_pending`（releaseFailure）> `unconfigured`（默认路径缺失）> `degraded`（provider 不可用 / 状态读取失败 / `unknown`）> `external`（`connected` 或 `connecting`/`disconnecting`）> `idle`。`vpnIp` 仅在 `connected` 时读取。检查到 `disconnected` 时清除过期的 `releaseFailure`。返回 `provider`、`activeLease`（含 `refCount`）、`policy`、`limits`、`safety`。

## 6. Proxy

`SmartNetworkProxy(engine, { host, port, allowRemote, mapUpstream, upstreamTimeoutMs })`：

- 构造时若 `!allowRemote && !isLoopbackHost(host)` → `E_PROXY_BIND`（CLI 映射为用法错误 2）；端口非法同。`mapUpstream(host, port)` 仅供测试/嵌入替换上游地址（默认恒等）；CLI 不使用。
- `_peerAllowed`：`allowRemote` 为真直接放行；否则要求 `req.socket.remoteAddress` 为回环（127/8、::1、::ffff:127/8）；否则 403（CONNECT 返回 `403 Forbidden` 文本后关闭）。
- 普通请求：
  - 目标解析：绝对形式 URL（仅 `http:`；拒绝内嵌凭据）或 origin-form + `Host`；hostname 规范化（小写、去尾点、拒绝空白/斜杠/`@`/方括号/冒号等）、端口 1–65535；默认 80。
  - 路由：`engine.plan({ target: 'http://' + authority + '/' })`；只按 hostname。
  - `vpn` 路由：`engine.leases.acquire({targetHost})`；失败 → 502 文本（含原因）；期间若客户端已断开（`res.destroyed`/`settled`）→ 立即 release 并返回；外部 VPN 返回 `token:null`（不建租约）。
  - 转发：`http.request({ host: dest.host, port: dest.port, method, path, headers, timeout: upstreamTimeoutMs })`；请求头经 `filterRequestHeaders` 去掉 hop-by-hop（`connection` 列出的 token、`proxy-connection`、`proxy-authorization`、`keep-alive`、`te`、`trailer`、`transfer-encoding`、`upgrade`），`host` 设为规范化 authority；响应头同理过滤后 `res.writeHead(statusCode, statusMessage, headers)`，`upstreamRes.pipe(res)`。
  - 错误/超时：未发响应头 → 502 文本；已发 → 销毁响应。`upstreamReq.on('timeout')` → destroy（错误 `ETIMEDOUT` 消息）；`req.on('aborted')` → destroy 上游；`res.once('close')` → 若未完成则销毁上游并 `release()`（幂等）。
  - 租约释放由 `res.close` 驱动（正常完成、报错、客户端中止都会触发），`release` 通过 `_trackRelease` 纳入关闭等待集合。
- CONNECT：解析 `host:port`（必须带端口；IPv6 需 `[..]`）；路由 `https://authority/`；`clientSocket.pause()`；`vpn` 路由先 acquire；失败 → 502 文本并 cleanup；`net.connect(dest)`；`connect` 后写 `HTTP/1.1 200 Connection Established` + `Proxy-Agent: smart-network/1.0.0`，把 `head` 写入上游，双向 pipe，恢复客户端 socket；客户端/上游任一 close 或 error → `cleanup()`（幂等：销毁两端 + release）；客户端先断（connect 期间）→ acquire 完成后发现 `finished` 立即 release；命中外部 VPN 无 token 不释放。
- 关闭：`close()` 幂等；停止 server、销毁所有 socket、`closeAllConnections`、等待 server 关闭；循环等待 `inflightAcquires` 与 `pendingReleases` 清空（最多 100 轮）；若仍有 `activeLease` → `releaseAll()` 兜底；`closed=true`。重入的并发 `close()` 等待同一个 promise。CLI 的 SIGINT/SIGTERM/注入 AbortSignal 都走此路径。
- 统计（`stats`）：`requests`、`tunnels`、`leasesAcquired`、`errors`（目前仅内部，不在 CLI 输出）。

**语义边界**：代理有意允许 `direct` 路由访问本地/内网（否则无法代理本机服务）；`vpn` 路由仅在命中规则时申请租约；代理不做 DNS 解析过滤、不读请求/响应正文、不缓存、不记录日志。`--allow-remote` 下无认证。

## 7. PAC

`parseProxyAddress`：`host:port` 或 `[IPv6]:port`；主机为 IPv4、含点主机名或 `localhost`；端口 1–65535；拒绝空白、`;`、引号、反斜杠、斜杠、换行等（防注入）。`vpnDomains(policy)` 汇总所有 `route: "vpn"` 行的域名（规范化、去重、去前导点、保持策略顺序）。`generatePac` 为每个域名生成 `h === d || h.slice(-(d.length+1)) === ".d"` 条件，返回 `PROXY <proxy>` 或 `DIRECT`；使用 ES3 语法与 `var`；域名以 `JSON.stringify` 转义。host 先小写、循环去尾点。PAC 不读取端口/路径、不做 DNS。

## 8. DSH 插件与 API

`index.js`：`name = "smart-network"`、`inject = ['tools','webServer']`；`apply(ctx, rawConfig)` 用 `normalizeConfig(rawConfig)` + 包内 `policy.json` 构造引擎（env 为 `process.env`），注册工具与 API，返回清理函数（逆序 dispose → `engine.dispose()`）；启动后异步 `recoverStaleLease()`（失败忽略）。

工具输入：`{ action: 'status'|'needs'|'plan'|'fetch', need?, target?, url? }`（`additionalProperties: false`）；`status` 返回裁剪后的 JSON（含 `provider`）；`fetch` 传 `exec.signal`；错误：`SmartNetworkError`/参数错误直接抛，其它包 `E_INTERNAL`。

`api.js`：`createApiHandler(engine)` 返回 `(req, res)`；路径前缀 `/api/smart-network`；`GET /status`（无同源要求）、`POST /plan`、`POST /fetch`；非 GET/POST → 405 + Allow；未知 → 404；`sameOrigin`（无 Origin 视为同源，Origin 必须与 Host 匹配）；`readJson` 上限 32 KiB（413）、非法 JSON 400、非对象 400；fetch 结果去掉正文全文仅保留 `preview/binary/bytesRead/truncated`；`res.close` 在未结束时 abort 控制器；错误码带 `status` 时用之，否则 `E_*` → 400，其余 500。

`client.js`：`window.__ModuleLoader__.load({ id:'smart-network', factory(require) {...} })`；注册 `smartNetwork` locale（en/zh/zh-CN）与 `conversation.composer.dock` slot（id `smart-network`）；按钮调用 `/plan`、`/fetch`、`/status`；模式 `unconfigured` 使用警示色并在面板显示配置提示；`release_pending`、外部 VPN、连接失败等文案为通用 VPN/provider 文案；不含任何品牌名。

## 9. CLI 与退出码

`parseArgs` 支持 `--json`、`--help/-h`、`--version/-V`、`--allow-remote`、`--need`、`--provider`、`--file`、`--port`、`--host`、`--proxy`、`--output/-o`（含 `--x=value` 形式），其余未知选项报错；`--` 之后全部视为位置参数。`validateOptionUse` 按命令/子命令限制选项（例如 `--provider` 不允许用于 `provider set`）；`validatePositionals` 校验参数数量与必填。`provider`、`pac` 不创建引擎；其余按需创建。`fetch` 在自建引擎时注册 SIGINT/SIGTERM → abort 控制器（引擎 finally 释放）；`proxy` 自行管理信号并优雅关闭。`runCli` 的 `options` 支持 `env`、`stdout`、`stderr`、`engine`、`signal`（测试/嵌入用）。

错误码→退出码：`E_USAGE`、`E_UNKNOWN_NEED`、`E_INVALID_TARGET`、`E_TARGET_REQUIRED`、`E_URL_REQUIRED`、`E_PROXY_BIND` → 2；其余 → 1。`reportError`：`--json` → stdout JSON（stderr 空）；人类模式 → stderr 文本，`E_USAGE` 附加帮助提示。

## 10. 测试与验证方式

- `node --test` 自动发现 `tests/*.test.mjs`；当前 84 项（分布见 README §14）。
- 测试**不访问真实外网或真实 VPN**：`fetchImpl`/`resolveHost`/`provider` 注入；`command` 测试用 `process.execPath` 运行临时 Node 假 CLI；`http` 测试启动本地 `127.0.0.1` 服务器；代理测试使用本地 HTTP 回显服务器、TCP 回显服务器与 `mapUpstream` 测试钩子把 VPN 域名的上游映射到本地端口（真实运行时恒等映射）；看门狗测试启动真实子进程但 provider 指向假 CLI。
- 旧 46 项测试（策略 7、引擎 16、健壮性 10、CLI 8、API 2、看门狗 3）中 **45 项保留/适配**：状态改为小写 canonical、注入改为通用 `provider`、消息/命令名去掉品牌、默认状态目录/环境变量改为通用名称；原有断言（直连不碰 VPN、租约释放、外部不接管、串行、重试范围、重定向同路由、本地拒绝、看门狗、CLI 退出码等）继续覆盖。**1 项按设计替换**：旧的“Windows 默认安装路径自动检测”测试依赖某个具体 VPN 的安装布局，新版本不内置任何 VPN 路径/provider，故替换为“provider 来源优先级（显式 config > env > 默认 > 内联）”测试。旧 46 项中的行为要求均由新的 46 个对应测试槽位（含替代项）覆盖。
- 新增 38 项：provider 12、proxy 13、pac 3、plugin 2、doctor 5、engine 2（原 46 之外）、watchdog 1。合计 84。
- 未在自动化测试中覆盖：真实 VPN 隧道、真实系统网络设置变化、真实 DSH 宿主的表单渲染/热加载、真实浏览器 PAC 执行（PAC 用 Node `vm`/`new Function` 验证语法与路由；真实 PAC 引擎行为以其规范为准）、Windows 控制台 Ctrl+C 的端到端信号（代理的优雅关闭通过 `close()` 与注入 `AbortSignal` 测试；SIGINT 监听逻辑在 CLI 中注册）。`--allow-remote` 下非回环来源的拒绝路径用纯函数 `isLoopbackAddress` 单测，未在本机用第二台主机做网络级验证。

## 11. 兼容性与迁移（通用）

- 本版本是独立的 v1.0.0：包名、CLI、DSH 插件行名、客户端模块 ID 均为 `smart-network`；不读取任何旧版专属环境变量或旧默认路径。
- 旧版的状态目录默认值不再使用；本版本默认 `~/.smart-network/runtime`。如需沿用旧目录，显式设置 `stateDir` / `SMART_NETWORK_STATE_DIR`。
- 升级前请确认旧 VPN 租约已释放；旧租约文件不会被新版本识别为自有租约（文件内仍是 `owner: "smart-network"` 且位于旧目录，不会被新默认目录读取）。如曾把旧版本装进 DSH profile，请先移除旧插件行/旧包，再安装本包，避免两个插件同时注册工具/API。
- 旧版中硬编码的 VPN 路径、默认状态目录、品牌文案均已移除；外部 VPN 集成现在只通过 provider 配置完成。
