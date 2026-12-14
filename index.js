/**
 * Host half of the subagent-routes bundle.
 *
 * DSH gates explicit child model selection (`subagent`'s `provider`/`model`
 * fields, `list_subagent_models`) on a durable per-Session
 * `subagent/model-selection-policy`, and a Session can never widen it. DSH's
 * own setting for that policy is a hand-written route list, so every model a
 * route starts serving — a new Claude alias, a new opencode-go catalog entry —
 * stays unusable until the profile is edited AND every Session that already
 * recorded the old list is rewritten.
 *
 * This row removes the list: it reads the live LLM runtime at boot (every
 * registered provider, every model each one serves right now) and records that
 * whole catalog on each new Session, before DSH's static setting can. Both
 * delegation directions therefore work without anyone naming a model id, and a
 * provider that appears later in the same process is picked up on the next
 * restart of the row.
 *
 * Never throws: a failed catalog read is one log line, not a broken Harness.
 * Sessions created before this row was installed keep the policy they recorded;
 * `scripts/migrate-session-policy.mjs` rewrites those logs offline.
 *
 * @module dsh-opencode-go-subagents
 */

import { defaultCachePath, loadRouteCache, saveRouteCache } from './lib/cache.js'
import { normalizeConfig } from './lib/config.js'
import { installSessionPolicySeed } from './lib/seed.js'

export const name = 'opencode-go-subagents'

/** Needs the live LLM runtime to ask which models the routes serve. */
export const inject = ['llm']

/**
 * How long activation waits for the first route collection. A slow provider
 * (a model-discovery subprocess) must not hold up the Harness: after this the
 * collection keeps running in the background and the next Session created
 * seeds from it.
 */
const BOOT_WAIT_MS = 2500

/**
 * Resolve `promise` unless `ms` elapses first. The underlying promise is never
 * cancelled — its result still lands in the seed's route cache.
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
 * Seed every new Session's subagent policy from the live route catalog.
 * @param ctx - host plugin context.
 * @param config - this row's config: `enabled` and `limit`.
 */
export async function apply(ctx, config = {}) {
  const logger = ctx?.logger
  const { enabled, limit } = normalizeConfig(config)
  if (!enabled) return
  const llm = ctx.get('llm')
  if (llm === undefined) {
    logger?.warn?.('opencode-go-subagents: no llm service, so new Sessions record no subagent'
      + ' model-selection policy and can only delegate to their own route')
    return
  }
  // Boot head start: the last successful catalog, so the first Session created
  // after a restart is already seeded while the live refresh is still running.
  const cachePath = defaultCachePath()
  const cached = loadRouteCache(cachePath)
  const seed = installSessionPolicySeed(ctx, {
    llm,
    logger,
    limit,
    initialRoutes: cached?.routes,
    onRoutes: (routes) => {
      saveRouteCache(cachePath, routes)
    },
  })
  const boot = seed.routes()
  if (boot !== undefined) {
    // A plain console line: this is the one fact an operator needs when a new
    // Session delegates to fewer routes than the harness serves.
    console.log(`opencode-go-subagents: ${cached === undefined ? 'live' : 'cached'} route catalog, `
      + `${boot.length} route(s)${cached?.collectedAt === undefined ? '' : ` from ${cached.collectedAt}`}`)
  }
  await withinDeadline(seed.start(), BOOT_WAIT_MS)
  const live = seed.routes()
  if (live !== undefined) {
    console.log(`opencode-go-subagents: live route catalog ready, ${live.length} route(s)`)
  }
}
