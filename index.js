/**
 * Host half of the subagent-routes bundle.
 *
 * DSH gates explicit child model selection (`subagent`'s `provider`/`model`
 * fields and `list_subagent_models`) on the Host `subagentModelSelection`
 * service (current DSH) or on a durable per-Session policy event (older DSH).
 * Either way, a hand-written route list goes stale the moment a provider adds
 * a model or a new provider appears.
 *
 * This row removes the list. It reads the live LLM runtime (every registered
 * provider, every model each one serves right now):
 *
 * - provides `subagentModelSelection` backed by that live catalog, and
 *   refreshes it when an adapter or model catalog changes, so every running,
 *   restored, and child Session can select any route on any provider;
 * - contributes a system-prompt rule so agents use only the routes currently
 *   offered and never add a model under another provider to satisfy a request;
 * - still seeds `subagent/model-selection-policy` for older DSH versions that
 *   read the Session event and ignore the Host service.
 *
 * The bundle patch disables the built-in `subagent-model-selection-settings`
 * row so this live service is the one the delegation tools read. Never throws:
 * a failed catalog read is one log line, not a broken Harness.
 *
 * @module dsh-cross-provider-subagents
 */

import { defaultCachePath, loadRouteCache, saveRouteCache } from './lib/cache.js'
import { normalizeConfig } from './lib/config.js'
import { installFailedChildRelease } from './lib/failed-child.js'
import { installFailureCatalog } from './lib/failure.js'
import { installLiveSelection } from './lib/live.js'
import { installRouteRule } from './lib/rule.js'
import { installSessionPolicySeed } from './lib/seed.js'
import { installUsageTool } from './lib/usage.js'

export const name = 'cross-provider-subagents'

/** Needs the live LLM runtime and the prompt registry it instructs. */
export const inject = ['llm', 'systemPrompt']

/**
 * How long activation waits for the first route collection. A slow provider
 * (a model-discovery subprocess) must not hold up the Harness: after this the
 * collection keeps running in the background and the service still uses its
 * cached catalog until the live refresh lands.
 */
const BOOT_WAIT_MS = 2500

/**
 * Resolve `promise` unless `ms` elapses first. The underlying promise is never
 * cancelled — its result still lands in the route cache.
 * @param promise - work to wait for.
 * @param ms - budget in milliseconds.
 * @returns the promise's value, or `undefined` once the budget runs out.
 */
function withinDeadline(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms, undefined)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * Wire the live selection service and legacy Session seeding to the live LLM
 * route catalog.
 * @param ctx - host plugin context.
 * @param config - this row's config: `enabled` and `limit`.
 */
export async function apply(ctx, config = {}) {
  const logger = ctx?.logger
  const { enabled, limit } = normalizeConfig(config)
  if (!enabled) return
  installRouteRule(ctx, { logger })
  installFailedChildRelease(ctx, { logger })
  installUsageTool(ctx, { logger })
  const llm = ctx.get('llm')
  if (llm === undefined) {
    logger?.warn?.('cross-provider-subagents: no llm service, so subagent route selection is disabled'
      + ' and children inherit the parent route')
    return
  }
  installFailureCatalog(ctx, { llm, logger })
  // Boot head start: the last successful catalog, so the service and the first
  // Session created after a restart work while the live refresh is running.
  const cachePath = defaultCachePath()
  const cached = loadRouteCache(cachePath)
  const live = installLiveSelection(ctx, {
    llm,
    logger,
    limit,
    initialRoutes: cached?.routes,
    onRoutes: (routes) => {
      saveRouteCache(cachePath, routes)
    },
  })
  const seed = installSessionPolicySeed(ctx, {
    llm,
    logger,
    limit,
    initialRoutes: cached?.routes,
    source: live,
  })
  const boot = live.routes()
  if (boot !== undefined) {
    // A plain console line: this is the one fact an operator needs when a new
    // Session cannot delegate to every route the harness serves.
    console.log(`cross-provider-subagents: ${cached === undefined ? 'live' : 'cached'} route catalog, `
      + `${boot.length} route(s)${cached?.collectedAt === undefined ? '' : ` from ${cached.collectedAt}`}`)
  }
  await withinDeadline(live.start(), BOOT_WAIT_MS)
  const refreshed = live.routes()
  if (refreshed !== undefined) {
    console.log(`cross-provider-subagents: live route catalog ready, ${refreshed.length} route(s)`)
  }
  // Cordis disposes the listeners and the provided service with this fiber;
  // returning a cleanup object from an apply callback is not a valid effect.
}
