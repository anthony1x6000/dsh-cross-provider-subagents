/**
 * Session policy seeding (legacy DSH < 0.2.2-rc.3) and shared route source.
 *
 * Older DSH records `subagent/model-selection-policy` on each new Session and
 * never widens it. The seed keeps working there so such versions still get
 * every live route. Current DSH ignores that event and reads the live Host
 * service instead (`lib/live.js`).
 *
 * @module dsh-cross-provider-subagents/seed
 */

import { collectRoutes, ROUTE_LIMIT, optionalRoutes } from './routes.js'

/** Durable event that authorizes explicit child routes for one Session. */
export const POLICY_EVENT = 'subagent/model-selection-policy'

/** Reasons a Session was left alone; reported for tests and logs. */
const SKIP = {
  pending: 'routes-pending',
  noSession: 'no-session',
  inherits: 'subagent-inherits',
  notFresh: 'not-fresh',
  seededSession: 'seeded-session',
  appended: 'appended',
  failed: 'append-failed',
}

/**
 * Install the seeding listener.
 *
 * `source` lets the caller share one live route collection with
 * `installLiveSelection`; without it this module collects its own routes,
 * which keeps standalone use (and older tests) working.
 * @param ctx - host plugin context (`on`).
 * @param options - `llm` service, `logger`, route cap, cache hooks, and an
 *          optional shared `source` `{ start, routes, live }`.
 * @returns `{ start, seed, routes, live, dispose, seededCount }`.
 */
export function installSessionPolicySeed(ctx, {
  llm,
  logger,
  limit = ROUTE_LIMIT,
  initialRoutes,
  onRoutes,
  source,
} = {}) {
  let routes
  let fallback = optionalRoutes(initialRoutes, { limit })
  let pending
  let seeded = 0
  const attempted = new WeakSet()

  const effectiveRoutes = () => {
    if (source !== undefined) {
      const shared = source.routes()
      if (Array.isArray(shared) && shared.length > 0) return shared
    }
    return Array.isArray(routes) && routes.length > 0 ? routes : fallback
  }

  const logLine = (level, message) => {
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, message)
  }

  /**
   * Collect the live routes once. Repeated calls share the same resolution;
   * an empty resolution is retried by the next `start()` only if it failed.
   */
  const start = () => {
    if (source !== undefined) return Promise.resolve(source.start()).then(() => source.routes())
    pending ??= (async () => {
      const collected = await collectRoutes(llm, {
        limit,
        onFailure: (provider, error) => {
          const message = error instanceof Error ? error.message : String(error)
          logLine('warn', `cross-provider-subagents: could not read the ${provider} model catalog,`
            + ` so its routes are missing from new Session policies: ${message}`)
        },
      })
      routes = collected.routes
      if (routes.length > 0) {
        onRoutes?.(routes)
        const sample = routes.slice(0, 6).map((route) => `${route.provider}/${route.model}`)
        logLine('info', `cross-provider-subagents: new Sessions may delegate to ${routes.length}`
          + ` route(s) from ${collected.providers.length} provider(s) (${sample.join(', ')}`
          + `${routes.length > sample.length ? ', ...' : ''})`)
      } else {
        logLine('warn', 'cross-provider-subagents: no provider advertised a model, so new Sessions'
          + ' record no subagent model-selection policy and can only delegate to their own route')
      }
      return routes
    })().catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `cross-provider-subagents: live route collection failed, so new Sessions record no`
        + ` subagent model-selection policy: ${message}`)
      routes = []
      return routes
    })
    return pending
  }

  /**
   * Record the live routes on a Session that DSH is creating.
   *
   * Synchronous by design: see the module comment. Subagent Sessions inherit
   * the parent's policy from DSH, and a resumed Session already recorded one
   * when it was created, so both are left untouched.
   * @param session - the Session the `agent/created` listener was handed.
   * @returns `{ seeded, reason }`.
   */
  const seed = (session) => {
    const chosen = effectiveRoutes()
    if (!Array.isArray(chosen) || chosen.length === 0) return { seeded: false, reason: SKIP.pending }
    if (session === undefined || session === null || typeof session.append !== 'function') {
      return { seeded: false, reason: SKIP.noSession }
    }
    if (attempted.has(session)) return { seeded: false, reason: SKIP.notFresh }
    attempted.add(session)
    if (session.header?.origin === 'subagent') return { seeded: false, reason: SKIP.inherits }
    if (session.firstLiveSeq !== 0) return { seeded: false, reason: SKIP.notFresh }
    if (session.eventAt?.(0)?.type === 'session/end-seed') return { seeded: false, reason: SKIP.seededSession }
    try {
      session.append(POLICY_EVENT, { allowedModels: chosen.map((route) => ({ ...route })) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `cross-provider-subagents: could not record this Session's subagent`
        + ` model-selection policy: ${message}`)
      return { seeded: false, reason: SKIP.failed }
    }
    seeded += 1
    return { seeded: true, reason: SKIP.appended }
  }

  /** `agent/created` payload is `{ agent }`; the Session hangs off the agent. */
  const onAgentCreated = (payload) => {
    try {
      return seed(payload?.agent?.session)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `cross-provider-subagents: subagent policy seeding failed: ${message}`)
      return { seeded: false, reason: SKIP.failed }
    }
  }

  // `prepend` matters: the core listener that records the static list must run
  // after this one, or the Session keeps the static list for good.
  const dispose = typeof ctx?.on === 'function'
    ? ctx.on('agent/created', onAgentCreated, { prepend: true })
    : undefined

  return {
    start,
    seed,
    dispose,
    routes: () => {
      const current = effectiveRoutes()
      return Array.isArray(current) ? current.map((route) => ({ ...route })) : undefined
    },
    live: () => (source !== undefined
      ? source.live()
      : Array.isArray(routes) && routes.length > 0),
    seededCount: () => seeded,
  }
}
