# 贡献指南 / CONTRIBUTING

欢迎改进「智能分流网络 · smart-network」。本项目是 VPN 无关的通用工具：**任何具体 VPN 都只是外部 provider，不是内置能力或默认值**。提交前请先读本文件与 [SECURITY.md](SECURITY.md)。

## 基本原则

1. **保持通用**：源码、CLI 帮助、DSH 插件文案、locale、策略表、测试、示例与 package 元数据中**不写入任何具体 VPN 品牌名、安装路径、可执行文件名、账号/节点或默认 provider**。生态实例链接只允许出现在 README 的“生态实例”一节。
2. **不要内置 provider**：本仓库不提供任何真实的 VPN 适配配置；`examples/providers/` 只用占位名称（如 `myvpnctl`、`127.0.0.1:9999`）与 `${ENV_NAME}`，不得包含真实凭据或真实服务地址。
3. **默认直连、fail-closed**：不要添加“未命中规则也走 VPN”或“连接失败就悄悄直连”的行为；命中 VPN 规则而 provider 不可用时必须明确失败。本地/内网/私有地址在 `fetch` 中必须拒绝。
4. **只断自有连接**：任何新功能都不得断开外部已连接的 VPN、不得修改系统代理/DNS/路由/网卡/VPN 设置。租约必须有释放路径、取消路径与看门狗兜底。
5. **零第三方运行时依赖**：只使用 Node.js 20+ 内置模块；不引入安装脚本；`docs/` 与 `examples/` 的示例同样遵守许可与隐私要求。
6. **兼容 Node 20+ 与 ESM**：源码为纯 ESM（`.js` 由 `"type": "module"` 解释，`.mjs` 用于入口/看门狗/示例模块）。

## 开发环境

```powershell
# Node.js 22（CI 使用 22；engines 要求 >= 20）
node --version
cd products/smart-network
node --test          # 全量 84 项，当前约 7 秒
```

无需 `npm install`。如果新增开发期工具（非运行时依赖），请先讨论；本项目刻意保持零依赖。

## 提交前检查

```powershell
node --test --test-timeout=30000
npm pack --dry-run            # 检查发布文件清单（不发布）
node bin/smart-network.mjs --help
node bin/smart-network.mjs --version
node bin/smart-network.mjs plan https://api.github.com/zen --json
node bin/smart-network.mjs doctor --json
```

手工检查（不写入仓库）：在临时目录设置 `SMART_NETWORK_HOME` 后试跑 `provider set/show/test`、`proxy`、`pac`；不要在你的真实 `~/.smart-network` 上做破坏性测试。

## 新增/修改 provider 适配器

- 结构：`providers/<type>.js` 导出 `validate<Type>Provider(raw, context)` 与 `create<Type>Provider(config, helpers)`；在 `provider.js` 的 `PROVIDER_TYPES` 与 `validateProviderConfig`/`createProvider` 中注册；更新 README §4 的字段表与 `docs/DETAIL.md` §3；新增 `examples/providers/<type>.example.*`（占位内容）与 `tests/provider.test.mjs` 用例。
- 校验：错误统一抛 `ProviderError`，`code` 使用 `E_PROVIDER_*`；消息给出字段路径与允许值；拒绝未知字段；规范化结果必须可 JSON 序列化（供 `provider set` 与看门狗落盘）。
- 接口：返回对象必须提供 `getState()`（canonical 小写状态）、`connect()`、`disconnect()`；可选 `getIp()`；`connect()/disconnect()` 应在达成目标状态后 resolve（或抛错）。
- 安全：不得经 shell 执行；不得打印展开后的凭据；HTTP 默认不跟随重定向；不得修改系统网络设置；不得在 `connect` 以外产生副作用。
- 测试：使用本地假 CLI/本地 HTTP 服务/临时模块，不访问真实外网或真实 VPN；覆盖成功、超时、错误输出、凭据缺失、状态不识别等路径。

## 修改路由策略

- 只改 `policy.json`，保持 `version: 1`、`defaultRoute: "direct"`、唯一 `auto`、至少一个 vpn 行；每行必须有 `label`/`description` 的 `en` 与 `zh`、合法 `example`。
- 不要把整个 TLD 或过于宽泛的域名（如 `.com`、`google.com` 之外的泛匹配）放进 vpn 行；vpn 行不能以 `.` 开头。
- 新增/调整分类后运行全量测试；PAC 测试与策略测试会校验新表；README §9 的表格与 `docs/DETAIL.md` 同步更新。
- 保留 `custom` 示例行（占位域名 `custom.example`）或在文档中说明如何自定义；不要将某个 VPN 品牌作为默认分类。

## 修改 DSH 插件 / 表单

- `index.js`：`name` 必须为 `smart-network`；工具名保持 `smart_network`；描述要为通用文案并覆盖：provider 通用（command/HTTP API/module）、默认直连、只断自有连接、外部 VPN 不接管、租约期间系统出口可能短暂经过 VPN、不修改系统设置、无 provider 时 `unconfigured` 但查表/直连可用。
- `client.js`：模块 ID 必须为 `smart-network`；保持“智能网络”表单的功能与 slot/API 路径；中英文文案同步；不得出现具体 VPN 品牌；新增状态（如 `unconfigured`）时同时更新 `EN`/`ZH` 文案、配色 tone 与提示；表单只调用 `/api/smart-network/*`。
- `cordis.patch.yml`：保持 `id: smart-network`、`name: smart-network`、`config: {}`，禁止写入个人绝对路径、VPN 路径或默认 provider。
- 至少用 mock `ctx` 补充 `tests/plugin.test.mjs`（工具注册、描述关键词、status/plan/fetch、API 路由元数据、内联 provider 场景）；若改动 `api.js`，补充 `tests/api.test.mjs`。
- 真实 DSH 宿主集成（表单渲染、slot、热加载）无法仅靠单元测试保证；在 PR 描述里说明你是否在本地 DSH profile 里手工验证过（及版本/平台）。

## 文档

- 用户可见行为/CLI/配置字段/安全边界变化：同步 README（§4、§5、§6、§7、§8、§10、§12、§14 中相关部分）、`docs/DETAIL.md`、`CHANGELOG.md`。
- 新增文件后更新 `package.json` 的 `files` 白名单（如新增运行目录/文档），并用 `npm pack --dry-run` 确认打包清单。
- 不在 README 的“生态实例”之外写具体 VPN 品牌；不粘贴真实凭据、令牌、个人路径、主机名或日志。

## 提交与评审

- 小而聚焦的提交/PR：说明动机、行为变化、安全影响与测试证据（命令与结果）。
- 新功能必须带测试；修 bug 请先加回归测试。测试需离线可重复、不依赖真实 VPN 或外网。
- 不提交 `dist/`、`node_modules/`、运行时目录、个人 provider 配置或日志（见 `.gitignore`）。
- 不执行 git/gh 发布操作属于本仓库交付约定的一部分；发布由维护者按其流程处理。
- 参与即表示你同意以 GPL-3.0 授权你的贡献，并遵守基本的协作尊重：对事不对人，不骚扰、不歧视、不泄露他人隐私。

## 安全问题

请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 PR/issue 中粘贴可利用细节或真实凭据。
