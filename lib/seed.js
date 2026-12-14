/**
 * Session policy seeding: record every live route on each new Session.
 *
 * DSH records `subagent/model-selection-policy` itself, from its own static
 * settings row, while `agent/created` runs — but that row is a hand-written
 * list. This module records the live catalog instead, and it must win that
 * moment: the projection that reads the policy keeps the FIRST event it sees
 * and ignores every later one, so a second append can never widen a Session.
 *
 * The core listener awaits its projection registration before appending, so a
 * listener that appends synchronously is always earlier in the log. That is why
 * the routes are collected at boot (`start()`) and this handler never awaits:
 * resolution pays its cost once, not once per Session.
 *
 * @module dsh-opencode-go-subagents/seed
 */

import { collectRoutes, ROUTE_LIMIT } from './routes.js'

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
 * Validate a caller-supplied route list (the persisted cache).
 * @param candidate - possibly malformed `{provider, model}` entries.
 * @returns a detached, deduped list, or `undefined` when nothing is usable.
 */
function normalizeInitialRoutes(candidate) {
  if (!Array.isArray(candidate)) return undefined
  const routes = []
  const seen = new Set()
  for (const entry of candidate) {
    if (typeof entry?.provider !== 'string' || entry.provider.length === 0) continue
    if (typeof entry?.model !== 'string' || entry.model.length === 0) continue
    const key = `${entry.provider}\u0000${entry.model}`
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ provider: entry.provider, model: entry.model })
    if (routes.length >= ROUTE_LIMIT) break
  }
  return routes.length > 0 ? routes : undefined
}

/**
 * Install the seeding listener and its boot-time route collection.
 *
 * Every failure is logged and otherwise ignored: a broken catalog costs the
 * Session its policy, never the Harness its boot.
 * @param ctx - host plugin context (`on`).
 * @param options - `llm` service, `logger`, and the `limit` route cap.
 * @returns `{ start, seed, routes, dispose }`.
 */
export function installSessionPolicySeed(ctx, { llm, logger, limit = ROUTE_LIMIT, initialRoutes, onRoutes } = {}) {
  let routes
  // Seeded from the persisted cache when the live catalog is not ready yet: a
  // Session created right after boot must still record every route, or it can
  // only delegate to its own route for the rest of its life.
  let fallback = normalizeInitialRoutes(initialRoutes)
  let pending
  let seeded = 0
  const attempted = new WeakSet()

  const effectiveRoutes = () => (Array.isArray(routes) && routes.length > 0 ? routes : fallback)

  const logLine = (level, message) => {
    const write = logger?.[level]
    if (typeof write === 'function') write.call(logger, message)
  }

  /**
   * Collect the live routes once. Repeated calls share the same resolution;
   * an empty resolution is retried by the next `start()` only if it failed.
   */
  const start = () => {
    pending ??= (async () => {
      const collected = await collectRoutes(llm, {
        limit,
        onFailure: (provider, error) => {
          const message = error instanceof Error ? error.message : String(error)
          logLine('warn', `opencode-go-subagents: could not read the ${provider} model catalog,`
            + ` so its routes are missing from new Session policies: ${message}`)
        },
      })
      routes = collected.routes
      if (routes.length > 0) {
        onRoutes?.(routes)
        const sample = routes.slice(0, 6).map((route) => `${route.provider}/${route.model}`)
        logLine('info', `opencode-go-subagents: new Sessions may delegate to ${routes.length}`
          + ` route(s) from ${collected.providers.length} provider(s) (${sample.join(', ')}`
          + `${routes.length > sample.length ? ', ...' : ''})`)
      } else {
        logLine('warn', 'opencode-go-subagents: no provider advertised a model, so new Sessions'
          + ' record no subagent model-selection policy and can only delegate to their own route')
      }
      return routes
    })().catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `opencode-go-subagents: live route collection failed, so new Sessions record no`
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
    const seeded = effectiveRoutes()
    if (!Array.isArray(seeded) || seeded.length === 0) return { seeded: false, reason: SKIP.pending }
    if (session === undefined || session === null || typeof session.append !== 'function') {
      return { seeded: false, reason: SKIP.noSession }
    }
    if (attempted.has(session)) return { seeded: false, reason: SKIP.notFresh }
    attempted.add(session)
    if (session.header?.origin === 'subagent') return { seeded: false, reason: SKIP.inherits }
    if (session.firstLiveSeq !== 0) return { seeded: false, reason: SKIP.notFresh }
    if (session.eventAt?.(0)?.type === 'session/end-seed') return { seeded: false, reason: SKIP.seededSession }
    try {
      session.append(POLICY_EVENT, { allowedModels: seeded.map((route) => ({ ...route })) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logLine('warn', `opencode-go-subagents: could not record this Session's subagent`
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
      logLine('warn', `opencode-go-subagents: subagent policy seeding failed: ${message}`)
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
    live: () => (Array.isArray(routes) && routes.length > 0 ? true : false),
    seededCount: () => seeded,
  }
}
