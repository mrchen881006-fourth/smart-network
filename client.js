window.__ModuleLoader__.load({
  id: 'smart-network',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const NS = 'smartNetwork';
    const API = '/api/smart-network';

    const EN = {
      title: 'Smart network',
      'status.loading': 'Checking status…',
      'mode.idle': 'Local direct · VPN off',
      'mode.active': 'International lease active',
      'mode.external': 'External VPN connected',
      'mode.degraded': 'VPN provider unavailable — direct unaffected',
      'mode.unconfigured': 'No VPN provider configured — lookup/direct still work',
      'mode.release_pending': 'VPN release pending — check now',
      'mode.unavailable': 'Status unavailable · local direct unaffected',
      'mode.unknown': 'Status unknown',
      'needLabel': 'Need',
      'targetLabel': 'Target URL or domain',
      'targetPlaceholder': 'https://api.github.com/zen',
      'run': 'Connect & test',
      'planOnly': 'Lookup only',
      'fetching': 'Resolving and fetching (VPN only on an international match)…',
      'planning': 'Checking table…',
      'retry': 'Retry',
      'expand': 'Lookup',
      'collapse': 'Collapse',
      'hint': 'VPN-agnostic: the VPN is whatever provider you configure (command, HTTP API, or module). Local/LAN, domestic, and unmatched targets stay direct. Only a matched international GET leases the configured VPN, and the plugin disconnects only the connection it opened; an already connected external VPN is left untouched. While the lease is active a system-wide VPN tunnel can briefly carry traffic from other apps too, and the plugin releases it when done. Network settings are never edited.',
      'unconfiguredNotice': 'No VPN provider is configured: lookup and direct access still work, while a matched international "Connect & test" fails clearly instead of pretending to be direct. Pass a provider object/path in plugin config, or run `smart-network provider set --file <provider.json>` and reload the plugin.',
      'localPlanOnly': 'Local/LAN addresses support lookup only; this plugin never fetches them. Use ordinary local access for LAN services.',
      'empty': 'Choose a need and enter a domain or URL.',
      'resultDirect': 'Direct',
      'resultVpn': 'International lease',
      'matched': 'Matched rule',
      'http': 'HTTP',
      'duration': 'Duration',
      'size': 'Bytes',
      'vpnIp': 'VPN IP',
      'released': 'VPN released automatically',
      'releasePending': 'Release pending',
      'releasePendingWarning': 'Automatic disconnect is not confirmed yet. The watchdog is retrying; check the configured VPN provider and disconnect manually if it still shows connected.',
      'externalVpn': 'External VPN untouched',
      'externalVpnWarning': 'The VPN is already connected by another program. This plugin leaves it untouched; even direct requests may still use the system VPN.',
      'notLeased': 'No VPN lease was opened',
      'preview': 'Response preview',
      'binary': 'Binary response — body omitted',
      'planNote': 'Table lookup only. No network or VPN state was changed.',
      'noPlan': 'No lookup result yet.',
      'loadFailed': 'Could not load the smart-network status.',
      'requestFailed': 'Request failed.',
      'toggleHint': 'Expand or collapse the smart-network lookup form',
      'domains': 'domains',
      'reason.local-network-direct': 'Local or private address — always direct',
      'reason.domestic-domain-direct': 'Domestic/direct rule matched',
      'reason.selected-direct-need': 'Selected need is direct-only',
      'reason.vpn-need-selected': 'International need selected (no target yet)',
      'reason.target-outside-selected-need': 'Target is outside the selected need — default direct',
      'reason.international-need-matched': 'International rule matched',
      'reason.international-domain-matched': 'International rule matched',
      'reason.default-direct': 'No international rule matched — default direct',
      'error.E_NETWORK': 'Could not reach the local smart-network service.',
      'error.E_INVALID_TARGET': 'Enter a valid public http(s) URL or domain name (with no embedded username or password).',
      'error.E_LOCAL_FETCH_BLOCKED': 'Local and private addresses always stay direct and are not fetched by this plugin; use Lookup only.',
      'error.E_UNKNOWN_NEED': 'The selected need is not in the lookup table.',
      'error.E_TARGET_REQUIRED': 'Enter a domain or URL.',
      'error.E_FETCH_TIMEOUT': 'The fetch timed out. The plugin is still trying to release the VPN; check the status.',
      'error.E_FETCH_FAILED': 'The network request failed (unreachable, refused, or interrupted).',
      'error.E_DNS_FAILED': 'The target hostname could not be resolved.',
      'error.E_PRIVATE_ADDRESS': 'The target resolved to a private address and was refused.',
      'error.E_REDIRECT_BLOCKED': 'The server redirected to a different route, so the request was stopped.',
      'error.E_TOO_MANY_REDIRECTS': 'The server redirected too many times.',
      'error.E_VPN_CONNECT_FAILED': 'The configured VPN could not be connected; the plugin attempted to clean up.',
      'error.E_VPN_BUSY': 'The configured VPN is busy with another operation; try again shortly.',
      'error.E_VPN_STATUS': 'The configured VPN status could not be read; local direct use is unaffected.',
      'error.E_PROVIDER_UNCONFIGURED': 'No VPN provider is configured. Lookup and direct access still work; configure a provider to use international rules.',
      'error.E_PROVIDER_NOT_FOUND': 'The provider config file was not found. Check the plugin config / SMART_NETWORK_PROVIDER.',
      'error.E_PROVIDER_CONFIG': 'The provider config is invalid; run `smart-network provider test` in a terminal for details.',
      'error.E_PROVIDER_ENV': 'A provider environment variable is missing. Set it in the environment that launches the host.',
      'error.E_PROVIDER_UNAVAILABLE': 'The configured VPN provider is unavailable; local direct use is unaffected.',
      'error.E_INTERNAL': 'The request failed inside the plugin.',
    };

    const ZH = {
      title: '智能网络',
      'status.loading': '正在检查状态…',
      'mode.idle': '本地直连 · VPN 未启动',
      'mode.active': '国际通道临时租约中',
      'mode.external': '外部 VPN 已连接',
      'mode.degraded': 'VPN provider 不可用 · 直连不受影响',
      'mode.unconfigured': '未配置 VPN provider · 查表/直连可用',
      'mode.release_pending': '自动断开待确认 · 请检查 VPN',
      'mode.unavailable': '状态不可用 · 本地直连不受影响',
      'mode.unknown': '状态未知',
      'needLabel': '需求',
      'targetLabel': '目标网址或域名',
      'targetPlaceholder': 'https://api.github.com/zen',
      'run': '查表接入并测试',
      'planOnly': '仅查表',
      'fetching': '正在查表并拉取（仅国际命中才启用 VPN）…',
      'planning': '正在查表…',
      'retry': '重试',
      'expand': '查表',
      'collapse': '收起',
      'hint': 'VPN 无关：当前 VPN 就是你配置的 provider（command 命令 / HTTP API / module 模块）。本地/内网、国内和未命中规则的地址始终直连；只有命中规则的海外 GET 才临时租用当前 VPN，并且只断开本插件建立的那条连接，外部已连接的 VPN 不接管、不断开。租约期间系统出口可能短暂经过 VPN（系统级隧道会同时影响其他程序），完成后自动释放。全程不修改任何网络设置。',
      'unconfiguredNotice': '尚未配置 VPN provider：查表与直连仍可用；命中海外规则的“查表接入并测试”会明确失败，不会假装直连。请在插件配置中传入 provider 对象/路径，或运行 `smart-network provider set --file <provider.json>` 后重载插件。',
      'localPlanOnly': '本地/内网地址仅支持查表，不进行远程代取；局域网访问请使用普通本地方式。',
      'empty': '请选择需求并填写域名或网址。',
      'resultDirect': '本地直连',
      'resultVpn': '国际通道',
      'matched': '命中规则',
      'http': 'HTTP',
      'duration': '耗时',
      'size': '字节数',
      'vpnIp': 'VPN IP',
      'released': 'VPN 已自动释放',
      'releasePending': '自动释放尚未确认',
      'releasePendingWarning': '自动断开尚未确认，看门狗正在重试。请检查当前配置的 VPN provider；若仍显示 connected，请先手动断开。',
      'externalVpn': '外部 VPN 未改动',
      'externalVpnWarning': '当前 VPN 已由其他程序连接；本插件未改动它，直连请求也可能经过系统 VPN。',
      'notLeased': '本次未租用 VPN',
      'preview': '响应预览',
      'binary': '二进制响应，已省略内容',
      'planNote': '仅查表，不改变网络状态，也不会启动 VPN。',
      'noPlan': '暂无查表结果。',
      'loadFailed': '无法读取智能网络状态。',
      'requestFailed': '请求失败。',
      'toggleHint': '展开或收起智能网络查表表单',
      'domains': '条规则',
      'reason.local-network-direct': '本地或内网地址，始终直连',
      'reason.domestic-domain-direct': '命中国内直连规则',
      'reason.selected-direct-need': '所选需求为本地直连',
      'reason.vpn-need-selected': '所选需求属于国际通道（尚未指定目标）',
      'reason.target-outside-selected-need': '目标不在所选国际需求的白名单内，按默认直连',
      'reason.international-need-matched': '命中海外规则',
      'reason.international-domain-matched': '命中海外规则',
      'reason.default-direct': '未命中任何国际规则，按默认直连',
      'error.E_NETWORK': '无法连接本地智能网络服务。',
      'error.E_INVALID_TARGET': '请输入有效的公网 http(s) 网址或域名（不要包含用户名或密码）。',
      'error.E_LOCAL_FETCH_BLOCKED': '本地和内网地址始终直连，本插件不代取；请使用“仅查表”。',
      'error.E_UNKNOWN_NEED': '所选需求不在查表中。',
      'error.E_TARGET_REQUIRED': '请输入域名或网址。',
      'error.E_FETCH_TIMEOUT': '拉取超时；插件仍在尝试释放 VPN，请检查状态。',
      'error.E_FETCH_FAILED': '网络请求失败（不可达、被拒绝或中断）。',
      'error.E_DNS_FAILED': '无法解析目标域名。',
      'error.E_PRIVATE_ADDRESS': '目标解析到了私有地址，已拒绝。',
      'error.E_REDIRECT_BLOCKED': '服务器重定向到了不同通道，请求已停止。',
      'error.E_TOO_MANY_REDIRECTS': '服务器重定向次数过多。',
      'error.E_VPN_CONNECT_FAILED': '当前配置的 VPN 连接失败，插件已尝试清理断开。',
      'error.E_VPN_BUSY': '当前配置的 VPN 正在执行其他操作，请稍后重试。',
      'error.E_VPN_STATUS': '无法读取当前配置的 VPN 状态，本地直连不受影响。',
      'error.E_PROVIDER_UNCONFIGURED': '尚未配置 VPN provider：查表与直连仍可用；配置 provider 后才能使用国际规则。',
      'error.E_PROVIDER_NOT_FOUND': '找不到 provider 配置文件，请检查插件配置或 SMART_NETWORK_PROVIDER。',
      'error.E_PROVIDER_CONFIG': 'provider 配置无效；可在终端运行 `smart-network provider test` 查看详情。',
      'error.E_PROVIDER_ENV': 'provider 需要的环境变量未设置，请在启动宿主的环境中补齐。',
      'error.E_PROVIDER_UNAVAILABLE': '当前配置的 VPN provider 不可用；本地直连不受影响。',
      'error.E_INTERNAL': '插件内部请求失败。',
    };

    const CSS = [
      '.sn-root { margin-top: 6px; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 1.45; }',
      '.sn-bar { overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }',
      '.sn-summary { display: flex; width: 100%; align-items: center; gap: 8px; padding: 8px 11px; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }',
      '.sn-summary:hover { background: var(--dsw-alias-bg-layer-2); }',
      '.sn-summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }',
      '.sn-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }',
      '.sn-dot-idle { background: var(--dsw-alias-state-success-primary); }',
      '.sn-dot-active { background: var(--dsw-alias-brand-primary); }',
      '.sn-dot-external { background: var(--dsw-alias-state-warn-primary); }',
      '.sn-dot-degraded { background: var(--dsw-alias-state-error-primary); }',
      '.sn-title { flex: 0 0 auto; font-weight: 600; }',
      '.sn-mode { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-secondary); text-overflow: ellipsis; white-space: nowrap; }',
      '.sn-chevron { flex: 0 0 auto; color: var(--dsw-alias-brand-primary); font-size: 11px; font-weight: 600; }',
      '.sn-mode-error { color: var(--dsw-alias-state-error-primary); font-weight: 600; }',
      '.sn-panel { padding-bottom: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.sn-fields { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px; padding: 10px 11px 0; }',
      '.sn-field { display: flex; flex-direction: column; gap: 4px; min-width: 132px; }',
      '.sn-grow { flex: 1 1 290px; }',
      '.sn-label { color: var(--dsw-alias-label-secondary); font-size: 11px; }',
      '.sn-input, .sn-select { box-sizing: border-box; width: 100%; height: 32px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; }',
      '.sn-input:focus-visible, .sn-select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: var(--dsw-alias-brand-primary); }',
      '.sn-input:disabled, .sn-select:disabled { cursor: not-allowed; opacity: 0.6; }',
      '.sn-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 9px 11px 0; }',
      '.sn-btn { height: 30px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }',
      '.sn-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }',
      '.sn-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.sn-btn:disabled { cursor: default; opacity: 0.55; }',
      '.sn-btn-primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 600; }',
      '.sn-hint { margin: 8px 11px 0; color: var(--dsw-alias-label-secondary); font-size: 11px; }',
      '.sn-notice { margin: 8px 11px 0; padding: 7px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }',
      '.sn-error { margin: 9px 11px 0; padding: 8px 9px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-base); overflow-wrap: anywhere; }',
      '.sn-card { margin: 9px 11px 0; padding: 9px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-base); }',
      '.sn-card-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.sn-chip { display: inline-flex; align-items: center; min-height: 20px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; font-size: 11px; font-weight: 600; }',
      '.sn-chip-direct { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }',
      '.sn-chip-vpn { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }',
      '.sn-card-title { font-weight: 600; overflow-wrap: anywhere; }',
      '.sn-meta { margin-top: 5px; color: var(--dsw-alias-label-secondary); font-size: 11px; overflow-wrap: anywhere; }',
      '.sn-warning { margin-top: 8px; padding: 8px 9px; border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-state-warn-primary); font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }',
      '.sn-warning-error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }',
      '.sn-metrics { display: flex; flex-wrap: wrap; gap: 6px 12px; margin-top: 7px; color: var(--dsw-alias-label-secondary); font-size: 11px; }',
      '.sn-metrics b { color: var(--dsw-alias-label-primary); font-weight: 600; }',
      '.sn-preview-label { margin-top: 8px; color: var(--dsw-alias-label-secondary); font-size: 11px; }',
      '.sn-preview { box-sizing: border-box; max-height: 128px; margin: 4px 0 0; padding: 8px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }',
      '@media (max-width: 620px) { .sn-field { flex: 1 1 100%; } .sn-actions .sn-btn { flex: 1 1 auto; } }',
    ].join('\n');

    function pickLocalized(value, isZh) {
      if (!value) return '';
      return isZh ? value.zh : value.en;
    }

    function formatBytes(value) {
      const number = Number(value) || 0;
      if (number < 1024) return `${number} B`;
      if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
      return `${(number / (1024 * 1024)).toFixed(1)} MB`;
    }

    function localizedError(error, t) {
      const code = error && typeof error.code === 'string' ? error.code : '';
      if (code) {
        const key = `error.${code}`;
        const text = t(key);
        if (text !== key) return text;
      }
      return t('requestFailed');
    }

    async function requestJson(path, options) {
      const config = options || {};
      const headers = { accept: 'application/json' };
      if (config.body !== undefined) headers['content-type'] = 'application/json';
      let response;
      try {
        response = await fetch(`${API}${path}`, {
          method: config.method || 'GET',
          credentials: 'same-origin',
          headers,
          body: config.body === undefined ? undefined : JSON.stringify(config.body),
        });
      } catch (error) {
        const wrapped = new Error('network request failed');
        wrapped.code = 'E_NETWORK';
        throw wrapped;
      }
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        // The status code below still gives a useful error.
      }
      if (!response.ok || !payload || payload.ok === false) {
        const message = payload && payload.error && payload.error.message
          ? payload.error.message
          : `HTTP ${response.status}`;
        const wrapped = new Error(message);
        wrapped.code = payload && payload.error && payload.error.code
          ? payload.error.code
          : `E_HTTP_${response.status}`;
        throw wrapped;
      }
      return payload;
    }

    function PlanCard(props) {
      const { plan, t } = props;
      const reason = t(`reason.${plan.reason}`);
      const ruleText = plan.matchedRule
        ? t('reason.' + plan.reason).includes(plan.matchedRule)
          ? reason
          : `${reason} · ${plan.matchedRule}`
        : reason;
      return h('div', { className: 'sn-card', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'sn-card-head' },
          h('span', { className: `sn-chip sn-chip-${plan.route}` }, plan.route === 'vpn' ? t('resultVpn') : t('resultDirect')),
          h('span', { className: 'sn-card-title' }, ruleText)
        ),
        h('div', { className: 'sn-meta' }, t('planNote')),
        plan.target && plan.target.host
          ? h('div', { className: 'sn-meta' }, plan.target.host)
          : null
      );
    }

    function ResultCard(props) {
      const { result, t, isZh } = props;
      const vpn = result.vpn || {};
      const vpnLabel = vpn.leased
        ? (vpn.released ? t('released') : t('releasePending'))
        : vpn.mode === 'external'
          ? t('externalVpn')
          : t('notLeased');
      const httpText = `${result.http.status}${result.http.statusText ? ` ${result.http.statusText}` : ''}`;
      const reasonLabel = result.reason ? t(`reason.${result.reason}`) : '';
      const cardTitle = reasonLabel
        ? (result.matchedRule && !reasonLabel.includes(result.matchedRule) ? `${reasonLabel} · ${result.matchedRule}` : reasonLabel)
        : (result.matchedRule || result.finalHost || '');
      const metrics = [
        h('span', { key: 'http' }, `${t('http')} `, h('b', null, httpText)),
        h('span', { key: 'duration' }, `${t('duration')} `, h('b', null, `${result.durationMs} ms`)),
        h('span', { key: 'bytes' }, `${t('size')} `, h('b', null, `${formatBytes(result.body && result.body.bytesRead)}${result.body && result.body.truncated ? '+' : ''}`)),
        vpn.vpnIp ? h('span', { key: 'vpnip' }, `${t('vpnIp')} `, h('b', null, vpn.vpnIp)) : null,
      ].filter(Boolean);
      const criticalWarning = vpn.leased && !vpn.released;
      const externalWarning = vpn.mode === 'external' && !vpn.leased;
      return h('div', { className: 'sn-card', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'sn-card-head' },
          h('span', { className: `sn-chip sn-chip-${result.route}` }, result.route === 'vpn' ? t('resultVpn') : t('resultDirect')),
          h('span', { className: 'sn-card-title' }, cardTitle)
        ),
        h('div', { className: 'sn-meta' }, `${result.needLabel ? pickLocalized(result.needLabel, isZh) : result.needId} · ${vpnLabel}`),
        h('div', { className: 'sn-metrics' }, metrics),
        criticalWarning
          ? h('div', { className: 'sn-warning sn-warning-error', role: 'alert' }, t('releasePendingWarning'))
          : externalWarning
            ? h('div', { className: 'sn-warning', role: 'status' }, t('externalVpnWarning'))
            : null,
        h('div', { className: 'sn-preview-label' }, t('preview')),
        result.body && result.body.binary
          ? h('div', { className: 'sn-meta' }, t('binary'))
          : h('pre', { className: 'sn-preview' }, (result.body && result.body.preview) || '')
      );
    }

    function SmartNetworkDock(props) {
      const ctx = props.ctx;
      const [, setLocaleRevision] = useState(0);
      useEffect(() => ctx.locale.subscribe(() => setLocaleRevision((value) => value + 1)), [ctx]);
      const t = ctx.locale.bind(NS);
      const activeLocale = ctx.locale.getLocale().active;
      const isZh = String(activeLocale).toLowerCase().startsWith('zh');

      const [open, setOpen] = useState(false);
      const [status, setStatus] = useState(null);
      const [statusError, setStatusError] = useState('');
      const [need, setNeed] = useState('auto');
      const [target, setTarget] = useState('');
      const [busy, setBusy] = useState('');
      const [plan, setPlan] = useState(null);
      const [result, setResult] = useState(null);
      const [error, setError] = useState('');
      const mounted = useRef(true);
      const initializedTarget = useRef(false);

      const loadStatus = useCallback(async () => {
        try {
          const payload = await requestJson('/status');
          if (!mounted.current) return;
          setStatus(payload.status);
          setStatusError('');
        } catch (err) {
          if (!mounted.current) return;
          setStatus(null);
          setStatusError(t('loadFailed'));
        }
      }, [t]);

      useEffect(() => {
        mounted.current = true;
        loadStatus();
        return () => { mounted.current = false; };
      }, [loadStatus]);

      const needs = status && status.policy && Array.isArray(status.policy.needs) ? status.policy.needs : [];

      useEffect(() => {
        if (needs.length === 0 || initializedTarget.current) return;
        const row = needs.find((item) => item.id === need) || needs[0];
        if (row) {
          initializedTarget.current = true;
          setTarget(row.example || '');
        }
      }, [needs, need]);

      function onNeedChange(event) {
        const nextId = event.target.value;
        setNeed(nextId);
        const row = needs.find((item) => item.id === nextId);
        if (row) setTarget(row.example || '');
        setPlan(null);
        setResult(null);
        setError('');
      }

      async function runPlan() {
        if (!target.trim()) {
          setError(t('empty'));
          return;
        }
        setBusy('plan');
        setError('');
        setResult(null);
        try {
          const payload = await requestJson('/plan', { method: 'POST', body: { need, target: target.trim() } });
          setPlan(payload.plan);
        } catch (err) {
          setPlan(null);
          setError(localizedError(err, t));
        } finally {
          setBusy('');
          loadStatus();
        }
      }

      async function runFetch() {
        if (!target.trim()) {
          setError(t('empty'));
          return;
        }
        setBusy('fetch');
        setError('');
        setPlan(null);
        setResult(null);
        try {
          const payload = await requestJson('/fetch', { method: 'POST', body: { need, url: target.trim() } });
          setResult(payload.result);
        } catch (err) {
          setError(localizedError(err, t));
        } finally {
          setBusy('');
          loadStatus();
        }
      }

      const localOnly = need === 'local';
      const mode = status ? status.mode : 'unknown';
      const tone = busy
        ? 'active'
        : statusError || mode === 'degraded' || mode === 'release_pending'
          ? 'degraded'
          : mode === 'active'
            ? 'active'
            : mode === 'external' || mode === 'unconfigured'
              ? 'external'
              : mode === 'idle'
                ? 'idle'
                : '';
      const modeLabel = busy === 'fetch'
        ? t('fetching')
        : busy === 'plan'
          ? t('planning')
          : status
            ? t(`mode.${mode}`)
            : statusError
              ? t('mode.unavailable')
              : t('status.loading');

      return h('div', { className: 'sn-root', 'aria-busy': Boolean(busy) },
        h('style', null, CSS),
        h('div', { className: 'sn-bar' },
          h('button', {
            type: 'button',
            className: 'sn-summary',
            'aria-expanded': open,
            title: t('toggleHint'),
            onClick: () => setOpen((value) => !value),
          },
            h('span', { className: `sn-dot sn-dot-${tone}`, 'aria-hidden': true }),
            h('span', { className: 'sn-title' }, t('title')),
            h('span', { className: tone === 'degraded' ? 'sn-mode sn-mode-error' : 'sn-mode', role: 'status', 'aria-live': 'polite' }, modeLabel),
            h('span', { className: 'sn-chevron' }, `${open ? t('collapse') : t('expand')} ${open ? '▴' : '▾'}`)
          ),
          open
            ? h('div', { className: 'sn-panel' },
                statusError
                  ? h('div', { className: 'sn-error', role: 'alert' },
                      h('div', null, statusError),
                      h('div', { style: { marginTop: '6px' } },
                        h('button', { type: 'button', className: 'sn-btn', onClick: loadStatus }, t('retry'))
                      )
                    )
                  : null,
                needs.length > 0
                  ? h('div', { className: 'sn-fields' },
                      h('label', { className: 'sn-field', htmlFor: 'sn-need' },
                        h('span', { className: 'sn-label' }, t('needLabel')),
                        h('select', {
                          id: 'sn-need',
                          className: 'sn-select',
                          value: need,
                          disabled: Boolean(busy),
                          onChange: onNeedChange,
                        }, needs.map((row) => h('option', { key: row.id, value: row.id }, pickLocalized(row.label, isZh))))
                      ),
                      h('label', { className: 'sn-field sn-grow', htmlFor: 'sn-target' },
                        h('span', { className: 'sn-label' }, t('targetLabel')),
                        h('input', {
                          id: 'sn-target',
                          className: 'sn-input',
                          type: 'text',
                          inputMode: 'url',
                          autoComplete: 'off',
                          spellCheck: false,
                          placeholder: t('targetPlaceholder'),
                          value: target,
                          disabled: Boolean(busy),
                          onChange: (event) => {
                            setTarget(event.target.value);
                            setPlan(null);
                            setResult(null);
                            setError('');
                          },
                        })
                      )
                    )
                  : null,
                h('div', { className: 'sn-actions' },
                  h('button', {
                    type: 'button',
                    className: 'sn-btn sn-btn-primary',
                    disabled: Boolean(busy) || !target.trim() || needs.length === 0 || localOnly,
                    title: localOnly ? t('localPlanOnly') : undefined,
                    onClick: runFetch,
                  }, busy === 'fetch' ? t('fetching') : t('run')),
                  h('button', {
                    type: 'button',
                    className: 'sn-btn',
                    disabled: Boolean(busy) || !target.trim() || needs.length === 0,
                    onClick: runPlan,
                  }, busy === 'plan' ? t('planning') : t('planOnly'))
                ),
                h('p', { className: 'sn-hint' }, t('hint')),
                localOnly ? h('div', { className: 'sn-notice' }, t('localPlanOnly')) : null,
                status && status.mode === 'unconfigured' ? h('div', { className: 'sn-notice' }, t('unconfiguredNotice')) : null,
                error ? h('div', { className: 'sn-error', role: 'alert' }, error) : null,
                plan ? h(PlanCard, { plan, t }) : null,
                result ? h(ResultCard, { result, t, isZh }) : null
              )
            : null
        )
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const disposers = [
          ctx.locale.register(NS, 'en', EN),
          ctx.locale.register(NS, 'zh', ZH),
          ctx.locale.register(NS, 'zh-CN', ZH),
        ];
        ctx.effect(() => () => {
          for (const dispose of disposers) {
            try { dispose(); } catch { /* already unregistered */ }
          }
        });
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'smart-network',
          order: 3,
          label: () => ctx.locale.bind(NS)('title'),
        }, function SmartNetworkSlot() {
          return h(SmartNetworkDock, { ctx });
        }));
      },
    };
  },
});
