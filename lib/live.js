/**
 * Live Host model-selection service (DSH >= 0.2.2-rc.3).
 *
 * Current DSH reads `ctx.subagentModelSelection.allowedRoutes()` at each
 * delegation instead of a policy event recorded on the Session log. This
 * module provides that exact service straight over the live LLM runtime: every
 * registered provider and every model it advertises is selectable, and the
 * route list refreshes whenever an adapter or model catalog changes.
 *
 * The service is optional to the Host: when another provider already owns
 * `subagentModelSelection`, this module leaves it alone and reports why.
 * Every failure is logged, never thrown — a catalog outage costs route
 * discovery, not the Harness its boot.
 *
 * @module dsh-cross-provider-subagents/live
 */

import { collectRoutes, ROUTE_LIMIT, optionalRoutes } from './routes.js'

/** Host service key read by `dsh-tool-subagent` at every delegation. */
export const SERVICE = 'subagentModelSelection'

/**
 * Install the live selection service and its catalog listeners.
 * @param ctx - host plugin context (`provide`, `get`, `on`, `logger`).
 * @param options - `llm` service, `logger`, route limit, and cache hooks.
 * @returns `{ start, refresh, allowedRoutes, defaultRoute, routes, live, dispose }`.
 */
export function installLiveSelection(ctx, {
  llm,
  logger,
  limit = ROUTE_LIMIT,
  initialRoutes,
  onRoutes,
} = {}) {
  let liveRoutes
  let fallback = optionalRoutes(initialRoutes, { limit })
  let running
  let dirty = false

  const logLine = (level, message) => {
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, message)
  }

  const effectiveRoutes = () => (Array.isArray(liveRoutes) && liveRoutes.length > 0 ? liveRoutes : fallback)

  const collectOnce = async () => {
    const collected = await collectRoutes(llm, {
      limit,
      onFailure: (provider, error) => {
        const message = error instanceof Error ? error.message : String(error)
        logLine('warn', `cross-provider-subagents: could not read the ${provider} model catalog,`
          + ` so its routes are missing from subagent model selection: ${message}`)
      },
    })
    liveRoutes = collected.routes
    if (liveRoutes.length > 0) {
      onRoutes?.(liveRoutes)
      const sample = liveRoutes.slice(0, 6).map((route) => `${route.provider}/${route.model}`)
      logLine('info', `cross-provider-subagents: subagents may delegate to ${liveRoutes.length}`
        + ` route(s) from ${collected.providers.length} provider(s) (${sample.join(', ')}`
        + `${liveRoutes.length > sample.length ? ', ...' : ''})`)
    } else {
      logLine('warn', 'cross-provider-subagents: no provider advertised a model, so explicit subagent'
        + ' route selection is off and children inherit the parent route')
    }
    return liveRoutes
  }

  const run = async () => {
    try {
      do {
        dirty = false
        await collectOnce()
      } while (dirty)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `cross-provider-subagents: live route collection failed, so explicit subagent`
        + ` route selection may be incomplete: ${message}`)
      if (!Array.isArray(liveRoutes)) liveRoutes = []
    } finally {
      running = undefined
    }
    return effectiveRoutes()
  }

  /**
   * If a collection is in flight mark it dirty and share it; otherwise start
   * a fresh pass. A catalog event while boot is collecting therefore triggers
   * exactly one follow-up collection, never overlapping ones.
   */
  const refresh = () => {
    dirty = true
    if (running === undefined) running = run()
    return running
  }

  const allowedRoutes = () => {
    const current = effectiveRoutes()
    return Array.isArray(current) && current.length > 0 ? current.map((route) => ({ ...route })) : undefined
  }
  const defaultRoute = () => undefined
  const service = { allowedRoutes, defaultRoute }

  let disposeService
  const existing = typeof ctx?.get === 'function' ? ctx.get(SERVICE) : undefined
  if (existing !== undefined && existing !== service) {
    logLine('warn', `cross-provider-subagents: the Host already provides ${SERVICE}, so this plugin`
      + ' leaves that service in place; disable the subagent-model-selection-settings row to use the live catalog')
  } else if (typeof ctx?.provide === 'function' && existing === undefined) {
    disposeService = ctx.provide(SERVICE, service)
  }

  const disposers = []
  const on = (name, listener) => {
    if (typeof ctx?.on !== 'function') return
    const dispose = ctx.on(name, listener)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const kick = () => refresh().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    logLine('warn', `cross-provider-subagents: subagent route refresh failed: ${message}`)
  })
  on('llm/adapters-updated', kick)
  on('llm/models-updated', kick)

  return {
    service,
    start: refresh,
    refresh,
    allowedRoutes,
    defaultRoute,
    routes: () => {
      const current = effectiveRoutes()
      return Array.isArray(current) ? current.map((route) => ({ ...route })) : undefined
    },
    live: () => Array.isArray(liveRoutes) && liveRoutes.length > 0,
    dispose: () => {
      for (const dispose of disposers.splice(0)) dispose()
      if (typeof disposeService === 'function') disposeService()
    },
  }
}
