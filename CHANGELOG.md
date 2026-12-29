# 更新日志 / CHANGELOG

本项目遵循语义化版本；本文件记录面向用户的变更。当前版本：**1.0.0**。

## [1.0.0] — 2026-12-29

首个独立、VPN 无关的通用版本（包名/CLI/DSH 插件名统一为 `smart-network`）。

### 新增

- **Provider 抽象（`smart-network.provider/1`）**
  - `command`：任意 CLI 可控 VPN；`command` + `commands.{status,connect,disconnect,ip}` 参数数组用 `execFile` 直接执行（不经 shell）；`states` 支持整行字符串、`/regex/flags`、`{regex,flags}`；`timeoutMs`/`connectTimeoutMs`/`disconnectTimeoutMs`/`pollMs`/`cwd`/`env` 可选。
  - `http`：任意 HTTP API 可控 VPN；`endpoints.{status,connect,disconnect,ip}` 支持 `url`/`method`/`headers`/`body`/`jsonPath`；`${ENV_NAME}` 在请求时展开；不跟随重定向；错误分类清晰（非 2xx、解析、超时、缺环境变量等）。
  - `module`：`modulePath` + `options`，加载导出 `createProvider(config, helpers)` 的本地模块；校验导出与返回契约、归一状态与 IP。
  - 配置来源：`--provider <path>` > `SMART_NETWORK_PROVIDER` > `~/.smart-network/provider.json`；DSH 插件 `config.provider` 支持内联对象或路径；`SMART_NETWORK_HOME` 可同时改默认配置与状态根目录（便携/测试）。
  - 无 provider 时 `status` 显示 `unconfigured` 并给指引；直连/`plan`/代理直连/PAC 仍可用；VPN 路由请求明确失败而非假装直连。
- **CLI 新命令**
  - `provider show|set|test`：`set --file <json>`（或 `-` 读标准输入）严格校验并规范化写入默认位置；`show` 展示来源/路径/规范化配置；`test` 只读验证状态与出口 IP（不连接/不断开）。
  - `doctor`：只读体检（Node、策略、provider、状态目录、遗留租约、看门狗、安全边界），有 FAIL 时退出 1，未配置 provider 仅 WARN。
  - `proxy [--port 8787] [--host 127.0.0.1] [--allow-remote]`：本地 HTTP 代理，支持任意方法的普通 HTTP 转发与 HTTPS `CONNECT` 隧道；按 hostname 查表；VPN 路由连接共享引用计数租约，最后一个连接关闭才断开；外部 VPN 不接管；默认仅回环并拒绝非本机客户端；不修改系统代理；SIGINT/SIGTERM 优雅退出并释放租约。
  - `pac [--proxy 127.0.0.1:8787] [-o smart.pac]`：生成 PAC，VPN 规则域名 → `PROXY host:port`，本地/国内/未知 → `DIRECT`；支持 stdout 与文件；代理地址严格校验防注入。
  - `status` / `fetch` 支持 `--provider`；全部命令支持 `--json`（失败也输出结构化 JSON 且 stderr 为空）。
- **策略表**：新增 `custom` 示例行（占位域名 `custom.example`，供替换为自己的海外域名）；描述文案改为通用“当前 VPN / VPN 服务”。
- **自动恢复与看门狗**：看门狗改为通用 provider 版本（`--lease` + `--provider`），加载 `watchdog-provider.json` 后断开并确认；只处理 `owner: "smart-network"` 且 `owned: true` 的过期租约；释放失败时保留租约并继续重试。
- **DSH 插件**：包名、`cordis.patch.yml` 插件行、客户端模块 ID 统一为 `smart-network`；工具 `smart_network` 与表单/API 全部改为通用文案；新增 `unconfigured` 模式展示与配置提示；工具描述说明 provider 通用、默认直连、只断自有连接、租约期间系统出口可能短暂经过 VPN；`config.provider` 支持内联对象/路径；启动时恢复遗留自有租约。
- **示例**：`examples/providers/command.example.json`（`myvpnctl` 占位）、`http.example.json`（`${MYVPN_TOKEN}`，不写死 token）、`module.example.mjs` + `module.example.json`（状态文件演示，不建真实隧道）。
- **测试**：共 84 项全部通过（旧 46 项中 45 项保留/适配；旧的“Windows 默认安装路径自动检测”按新设计替换为 provider 来源优先级测试，因为新版本不内置任何 VPN 路径；另新增 38 项，覆盖 provider 校验/解析/命令/HTTP/模块、`provider show/set/test`、代理直连转发/CONNECT/共享租约/关闭与取消/出错释放、PAC 语法与路由用例、DSH 插件接线、doctor、无 provider/降级路径）。
- **文档与元数据**：中文 README（定位、安装、provider 三步走、CLI/代理/PAC/DSH、安全边界、隐私、限制、生态实例）、`docs/DETAIL.md`、`SUPPORT.md`（自愿 TRON TRC-20 USDT 10 地址，无付费墙）、`NOTICE`、`SECURITY.md`、`CONTRIBUTING.md`、`.gitignore`、`.gitattributes`、`.github/workflows/ci.yml`（Node 22，ubuntu + windows 测试，不发布）。

### 变更

- 包名由旧版名称改为 `smart-network`；CLI 版本输出为 `smart-network 1.0.0`；默认状态目录改为 `~/.smart-network/runtime`；移除所有旧版专属环境变量与硬编码 VPN 路径。
- 租约/引擎消息统一为“当前 VPN / VPN provider”，状态值统一为小写 canonical（`connected`/`disconnected`/`connecting`/`disconnecting`）；引擎注入点由 `vpn` 改为通用 `provider`（保留旧 `vpn` 选项别名以兼容测试注入）。
- `fetch` 响应 `vpn.released` 在租约被同进程其他连接共享时保持 `false` 并给出共享警告；单请求 `fetch` 仍串行、一次只读 GET、只断自有连接。

### 未变更（保持旧行为）

- 本地/内网/国内/未知默认直连；命中海外规则才临时租用；仅 VPN 路由、响应头之前的网络失败有限重试；结束/失败/取消释放；外部已连接 VPN 不接管不断开；`fetch` 串行化；重定向同路由校验；`fetch` 拒绝本地/私有/解析到私有地址的目标；看门狗兜底；不修改系统代理/DNS/路由/网卡/VPN 区域/协议/设置；退出码风格（0 成功 / 1 执行失败 / 2 用法错误）。

### 未验证 / 已知限制

- 自动化测试只使用本地假 provider 与本地回显服务器，不访问真实 VPN/外网；真实 VPN 端到端需按你的 provider 实测。
- DSH 插件通过 mock `ctx` 测试注册与工具调用，未在真实 DSH 宿主中自动化验证表单渲染/热加载。
- 详见 README §12 与 `docs/DETAIL.md` §10–11。
