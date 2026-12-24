/**
 * Live provider usage helper for cross-provider subagent routing.
 *
 * Reads the optional `providerUsage` Host service (provided by
 * `dsh-usage-guard`) so agents can see each provider's remaining 5-hour and
 * weekly allowance and route delegated subagents to a provider/model that
 * still has quota.
 *
 * @module dsh-cross-provider-subagents/usage
 */

export const USAGE_TOOL_NAME = 'get_provider_usage'

function providerUsageService(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('providerUsage') : undefined
}

/**
 * Summarize live usage across all tracked providers.
 * @param ctx - plugin context.
 * @param options - `{ refresh?: boolean }`.
 * @returns markdown text, or `undefined` when no usage service is mounted.
 */
export async function readProviderUsageText(ctx, { refresh = false } = {}) {
  const service = providerUsageService(ctx)
  if (!service) return undefined
  if (refresh && typeof service.refreshAll === 'function') {
    await service.refreshAll(true)
  } else if (typeof service.refreshAll === 'function') {
    await service.refreshAll(false)
  }
  if (typeof service.formatSummary === 'function') return service.formatSummary()
  const all = typeof service.getAll === 'function' ? service.getAll() : undefined
  if (!all || typeof all !== 'object') return undefined
  return Object.entries(all).map(([provider, s]) => {
    if (!s?.ok) return `- \`${provider}\`: usage unavailable (${s?.code ?? 'unknown'})`
    const status = s.blocked ? 'BLOCKED (>=95%)' : `${s.remainingPercent ?? '?'}% remaining`
    return `- \`${provider}\`: ${status}`
  }).join('\n')
}

/**
 * Synchronous snapshot of live provider usage for system-prompt rendering.
 */
export function cachedProviderUsageText(ctx) {
  const service = providerUsageService(ctx)
  if (!service) return undefined
  if (typeof service.formatSummary === 'function') {
    const text = service.formatSummary()
    return text || undefined
  }
  return undefined
}

/**
 * Register the optional `get_provider_usage` tool so agents can check live
 * remaining allowance before routing a subagent to another provider/model.
 */
export function installUsageTool(ctx, { logger } = {}) {
  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (typeof tools?.register !== 'function') return undefined
  try {
    return tools.register({
      name: USAGE_TOOL_NAME,
      description: 'Read live 5-hour and weekly quota usage and remaining allowance for configured providers (commandcode, opencode-go, claude-code, antigravity-native) before choosing a subagent provider/model.',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'Force a fresh quota read instead of using the 30s cache.' },
        },
        additionalProperties: false,
      },
      execute: async (input = {}) => {
        const text = await readProviderUsageText(ctx, { refresh: input?.refresh === true })
        if (!text) {
          return { content: [{ type: 'text', text: 'Provider usage service is not mounted (install dsh-usage-guard).' }] }
        }
        return { content: [{ type: 'text', text: `Live provider usage (5h/weekly; monthly ignored):\n${text}` }] }
      },
    })
  } catch (error) {
    logger?.warn?.(`cross-provider-subagents: could not register ${USAGE_TOOL_NAME}: ${String(error?.message ?? error)}`)
    return undefined
  }
}
