/**
 * Smart-network Host plugin for DeepSeek Harness.
 *
 * Registers one agent tool, the authenticated Client API, and the lookup-table
 * based engine. Activation is passive: no VPN connection is made at startup.
 * The VPN is whatever the user configured as a provider (command, HTTP API or
 * module) via plugin config `provider` or ~/.smart-network/provider.json; this
 * product ships no built-in provider. Without one, status reports
 * "unconfigured" while lookup/direct access keeps working.
 */
import { fileURLToPath } from 'node:url'
import { loadPolicy } from './policy.js'
import { SmartNetworkEngine, SmartNetworkError, normalizeConfig } from './engine.js'
import { createApiHandler } from './api.js'

class ToolArgsError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolArgsError'
  }
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(args, key) {
  if (args[key] === undefined) return undefined
  if (typeof args[key] !== 'string') throw new ToolArgsError(`${key} must be a string`)
  return args[key]
}

export const name = 'smart-network'
export const inject = ['tools', 'webServer']

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const policy = loadPolicy(fileURLToPath(new URL('./policy.json', import.meta.url)))
  const engine = new SmartNetworkEngine({ config, policy })

  ctx.effect(() => {
    const disposers = []
    disposers.push(ctx.tools.register({
      name: 'smart_network',
      host: 'independent',
      description: 'Table-driven smart routing for host-side HTTP access through a user-configured, VPN-agnostic provider (command, HTTP API, or module). "status" checks the current mode without changing the VPN; "needs" lists the lookup table; "plan" resolves a need and target with no network change; "fetch" performs one read-only GET through the table-matched route. Local/LAN, domestic, and unmatched destinations stay direct. Only a positive VPN-rule match may temporarily use the configured VPN for that one fetch and then release the connection this tool opened; if another program already connected the VPN, its state is left untouched. The lease exists only for the request, but while a system-wide VPN is connected the machine\'s egress (including other apps) can briefly pass through it. Without a configured provider, status reports "unconfigured" while lookup and direct access still work; VPN-routed fetches fail clearly. It never edits system proxies, DNS, routes, adapters, VPN regions/protocols, or VPN settings. Built-in web_search/web_fetch are server-side and do not need this tool.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'needs', 'plan', 'fetch'],
            description: 'status: current mode; needs: list lookup rows; plan: resolve route without network changes; fetch: execute one GET using the resolved route.',
          },
          need: {
            type: 'string',
            description: 'Lookup row id such as auto, domestic, github, global-ai, global-research, global-media, global-web, ip-check. Defaults to auto for plan/fetch.',
          },
          target: {
            type: 'string',
            description: 'Domain or http(s) URL to resolve for action "plan". Optional for a selected non-auto need; required for auto.',
          },
          url: {
            type: 'string',
            description: 'Public http(s) URL to GET for action "fetch". Local and private targets are rejected because they always stay direct.',
          },
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      timeoutMs: config.connectTimeoutMs
        + config.postConnectSettleMs
        + (config.fetchTimeoutMs + config.fetchRetryDelayMs) * (config.fetchRetries + 1)
        + config.disconnectTimeoutMs
        + 15000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!isObject(args)) throw new ToolArgsError('arguments must be an object')
        const action = args.action
        try {
          if (action === 'status') {
            const full = await engine.status()
            const compact = {
              mode: full.mode,
              summary: full.summary,
              provider: full.provider,
              vpnState: full.vpnState,
              vpnError: full.vpnError,
              vpnIp: full.vpnIp,
              vpnOwnedByPlugin: full.vpnOwnedByPlugin,
              activeLease: full.activeLease,
              policy: {
                version: full.policy.version,
                defaultRoute: full.policy.defaultRoute,
                needCount: full.policy.needs.length,
                needs: full.policy.needs.map(({ id, route, label, domains }) => ({ id, route, label: label.zh, domainCount: domains.length })),
              },
              limits: full.limits,
              safety: full.safety,
            }
            return JSON.stringify(compact, null, 2)
          }
          if (action === 'needs') {
            return JSON.stringify(engine.listNeeds(), null, 2)
          }
          const need = requireString(args, 'need')
          if (action === 'plan') {
            const target = requireString(args, 'target')
            return JSON.stringify(engine.plan({ need, target }), null, 2)
          }
          if (action === 'fetch') {
            const url = requireString(args, 'url')
            if (url === undefined || url.trim().length === 0) throw new ToolArgsError('action "fetch" requires url')
            return JSON.stringify(await engine.fetch({ need, url }, exec.signal), null, 2)
          }
          throw new ToolArgsError('action must be one of status, needs, plan, fetch')
        } catch (error) {
          if (error instanceof SmartNetworkError || error instanceof ToolArgsError) throw error
          throw new SmartNetworkError('E_INTERNAL', error instanceof Error ? error.message : String(error), { cause: error })
        }
      },
    }))
    disposers.push(ctx.webServer.register({
      kind: 'prefix',
      path: '/api/smart-network',
      auth: 'required',
      handler: createApiHandler(engine),
    }))
    return async () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.()
        } catch {
          // Continue tearing down the other half.
        }
      }
      await engine.dispose()
    }
  })

  engine.recoverStaleLease().catch(() => {})
}
