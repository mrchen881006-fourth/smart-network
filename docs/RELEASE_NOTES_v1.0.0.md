# 智能分流网络 v1.0.0 · VPN 无关的按需分流引擎

独立发布的「智能分流网络 / Smart Network」：**不绑定任何 VPN 品牌，也不绑定某一款软件**。本地/国内/未知流量默认直连；只有命中海外规则时，才按需连接当前 Provider；请求或代理会话结束后只断开自己建立的连接。

> 三个独立产品：本仓库为通用分流产品；通用汉化见 [hanhua-everything](https://github.com/mrchen881006-fourth/hanhua-everything)；[ExpressVPN 中文助手](https://github.com/mrchen881006-fourth/expressvpn-zh-assistant) 是使用本产品 Provider 配置的独立 ExpressVPN 实例。

## 下载资产

| 资产 | 说明 |
|---|---|
| `smart-network-1.0.0.tgz` | npm 包：CLI、DSH 插件、Provider 引擎、代理/PAC、示例与文档；零第三方依赖 |
| `smart-network-1.0.0-source.zip` | 完整源码（含 tests、examples、CI、文档与支持二维码） |
| `SHA256SUMS.txt` | 校验清单 |
| `RELEASE_NOTES_v1.0.0.md` | 本说明 |

## 本版亮点

### VPN 无关的 Provider 架构

- **`command`**：任意 CLI 可控 VPN。顶层 `command` 是可执行文件，`commands.{status,connect,disconnect,ip}` 是参数数组；以 `execFile` 直接执行，不经 shell。状态支持整行字符串或 `/regex/flags`。ExpressVPN 等具体 VPN 只是外部配置，不在源码中。
- **`http`**：对接任意本地/远程 VPN 控制 API：endpoints、method、headers（`${ENV_NAME}` 引用环境变量，不写入秘密）、body、`jsonPath`。
- **`module`**：特殊协议写一个 JS 模块，导出 `createProvider(config, helpers)` 返回 `{getState, connect, disconnect, getIp?}`。
- Provider 配置默认位于 `~/.smart-network/provider.json`，可用 `--provider`、`SMART_NETWORK_PROVIDER`、DSH 插件内联对象或 `SMART_NETWORK_HOME` 覆盖。**没有内置任何 VPN 品牌、路径或默认 provider**。未配置时 `status=unconfigured`，直连/plan/代理直连仍可用。

### 适用于所有软件

- **CLI**：`status` / `needs` / `plan` / `fetch`（只读 GET，安全边界不变）/ `provider show|set|test` / `doctor` / `proxy` / `pac`。
- **DeepSeek Harness 插件**：`smart_network` 工具 + 输入框下方“智能网络”表单（通用文案）；可内联 provider 或读取默认配置。
- **本地 HTTP 代理**：`smart-network proxy --port 8787`，仅监听 `127.0.0.1`；支持 HTTP 转发与 HTTPS `CONNECT` 隧道，按 hostname 查表；VPN 路由的连接共享租约，引用归零后释放；外部已连接 VPN 不接管。
- **PAC 生成**：`smart-network pac --proxy 127.0.0.1:8787 -o smart.pac`；VPN 规则域名走本地代理，其余直连；适用于浏览器或任何支持 PAC 的软件。
- **所有支持代理的软件**都可以显式配置 `HTTP_PROXY`/PAC 接入；不支持代理的程序可用 CLI/DSH 或它自身的 Split Tunnel（属于具体 VPN 实例的能力）。

### 安全与租约

- 本地/内网/私有地址、国内规则、未知/未命中目标：**默认直连，fail-closed**。
- 仅海外规则命中且 VPN 空闲时才连接；已有外部 VPN 连接时沿用、不接管、不断开。
- 请求完成/失败/取消/跨路由重定向：释放自己的连接并确认状态；看门狗兜底；释放未确认时保留租约并明确报警。
- 不修改系统代理、DNS、路由、网卡、hosts、VPN 区域/协议；`fetch` 仅公网 HTTP(S)、默认端口、只读 GET、文本响应、大小/首尾字符上限、拒绝私有地址解析结果与跨路由重定向。
- 代理为显式本地代理：默认只监听回环并拒绝非本机客户端；`--allow-remote` 无认证，请勿暴露公网。代理不是透明 TUN，不支持 SOCKS/UDP/QUIC。

## 快速开始

```powershell
# Node.js 20+；从 Releases 下载 tgz 后
npm install -g .\smart-network-1.0.0.tgz
smart-network --version
smart-network --help

# 三步接入任意 CLI VPN（把模板中的 myvpn 换成你的 VPN）
smart-network provider set --file .\examples\providers\command.example.json
smart-network provider test
smart-network plan https://api.github.com/zen
smart-network fetch https://api.github.com/zen --json
```

通用示例（`examples/providers/command.example.json` 的简化结构）：

```json
{
  "schema": "smart-network.provider/1",
  "type": "command",
  "name": "myvpn",
  "command": "myvpnctl",
  "commands": { "status": ["status"], "connect": ["connect"], "disconnect": ["disconnect"], "ip": ["ip"] },
  "states": { "connected": ["Connected"], "disconnected": ["Disconnected"], "connecting": ["Connecting"], "disconnecting": ["Disconnecting"] }
}
```

```powershell
# 本地代理 + PAC（让浏览器/支持代理的软件使用）
smart-network proxy --port 8787
smart-network pac --proxy 127.0.0.1:8787 -o smart.pac
```

DSH 插件：从 Release 的 tgz 或 `docs` 安装说明，把 `smart-network` 作为本地插件安装；若之前安装过旧名 `dsh-smart-network`，请先移除再安装。

## 验证摘要

- `node --test --test-timeout=30000`：**84/84 通过**（策略、引擎、回归、Provider、CLI、代理、PAC、看门狗、doctor、DSH 插件 mock）。
- 代理测试：HTTP 转发（POST/PATCH/DELETE）、CONNECT 直连、VPN 路由连接→转发→释放、并发共享引用计数、外部 VPN 不接管、失败清理、关闭/取消释放。
- PAC 测试：生成脚本语法与 `FindProxyForURL` 路由断言；代理地址防注入。
- CLI：未配置状态/配置引导、provider set/test、plan、doctor、PAC、代理 `--port 0` 实测；tgz 解包后复测通过。
- ExpressVPN 引用审计：全产品仅 README “生态实例”一行链接；源码/测试/CLI/DSH/策略/locale/示例/元数据 **0 引用**。
- 真实 VPN 隧道端到端不在自动化内（使用本地假 provider/回显服务器）；ExpressVPN 实例已用本产品 CLI 只读验证其外部 provider（`provider show/test`）。

## 已知限制

- 不提供 VPN 账号、节点、协议实现或订阅；必须已有可用 VPN。
- 多数消费级 VPN 是系统级隧道：租用期间整机出口短暂经过 VPN；代理/PAC 能减少触发范围，但不是容器级隔离。
- 真实 DSH 宿主安装/渲染、真实浏览器 PAC、SOCKS/UDP/QUIC/透明代理未验证；Windows 强杀进程不走优雅路径，由看门狗兜底。
- 未在 Linux/macOS 实机验证；Node 20 未本地实测（CI 覆盖 Node 22）。
- `command` 在 Windows 需可执行文件（`.exe`），`.cmd/.bat` 按设计拒绝；这是为防止 shell 注入。

## 自愿支持

所有功能免费开源。若愿意支持维护，可自愿发送建议 **10 USDT** 到 **TRON（TRC-20）**：

```text
TVi9di5dPZQySo37uLqEpRuABu13Cia2Ww
```

仅限 TRON（TRC-20）网络上的 USDT；不要使用 ERC-20、BEP-20 或其他资产。链上转账不可撤销；支持不支持退款，不构成购买、投资或服务承诺。详见 [SUPPORT.md](https://github.com/mrchen881006-fourth/smart-network/blob/main/SUPPORT.md)。

## 许可证与归属

GPL-3.0-only；归属见 [NOTICE](https://github.com/mrchen881006-fourth/smart-network/blob/main/NOTICE)。本产品不包含 VPN 品牌实现或 ExpressVPN 专属代码；ExpressVPN 中文助手配置位于独立仓库。
