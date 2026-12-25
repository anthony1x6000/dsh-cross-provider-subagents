/**
 * Agent-facing rule for subagent model selection.
 *
 * The live selection service exposes every model a provider currently serves,
 * but that is not permission to move a request to another provider or to
 * change provider configuration until the requested route exists. Contributing
 * the rule to every system prompt makes that boundary visible before a parent
 * or child delegates.
 *
 * @module dsh-cross-provider-subagents/rule
 */

/** Stable prompt section name; a later registration replaces this block. */
export const ROUTE_RULE_SECTION = 'subagent-routes:policy'

/** Rule text contributed to the system prompt. */
export const ROUTE_RULE_TEXT = [
  '## Subagent model routes',
  '',
  'When delegating, use only the routes currently offered to you: omit `provider` and `model` to inherit the parent route, or pass the exact pair from `list_subagent_models` (`provider` is the id before the first `/`, and `model` is everything after that `/` — never repeat the provider prefix inside `model`). Pass `provider`, `model`, and `reasoning_effort` together, or omit `reasoning_effort` to use the model default. Never substitute a lookalike on another provider.',
  '',
  'When provider quota matters or a provider is near its limit/blocked, call `get_provider_usage` (if available) to see each provider\'s live 5-hour and weekly remaining allowance, and route the subagent to an offered provider/model that still has usage (e.g. a DeepSeek model on `opencode-go`).',
  '',
  'Never add, enable, alias, or reconfigure a model under another provider to satisfy a subagent request, and never edit provider model visibility or profile configuration to make a route selectable. If the requested model or provider is unavailable, tell the user it is unavailable and let the user decide; configure it only when the user explicitly asks.',
].join('\n')

/** Placement when a prompt registry does not know the subagent tool order. */
const FALLBACK_ORDER = 2801

/**
 * Contribute the rule to the system prompt.
 * @param ctx - plugin context carrying the `systemPrompt` service.
 * @param options - optional logger for diagnostics.
 * @returns the prompt registration disposer, or `undefined` when unavailable.
 */
export function installRouteRule(ctx, { logger } = {}) {
  const systemPrompt = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (typeof systemPrompt?.section !== 'function') {
    logger?.warn?.('cross-provider-subagents: no systemPrompt service, so agents are not told to stay'
      + ' within the offered subagent model routes')
    return undefined
  }
  const sectionOrder = typeof systemPrompt.getSectionOrder === 'function'
    ? systemPrompt.getSectionOrder('TOOL_SUBAGENT')
    : undefined
  const order = Number.isFinite(sectionOrder) ? sectionOrder + 1 : FALLBACK_ORDER
  return systemPrompt.section({
    name: ROUTE_RULE_SECTION,
    order,
    text: ROUTE_RULE_TEXT,
  })
}
