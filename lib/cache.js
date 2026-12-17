/**
 * Durable route cache for Session policy seeding.
 *
 * The live catalog is the source of truth, but it is only available once the LLM
 * runtime has answered for every provider, and a slow or wedged catalog (a
 * provider discovery subprocess, an unauthenticated network call) must not leave
 * brand-new Sessions without a policy at all — such a Session can only delegate
 * to its own route, which is the restriction this bundle exists to remove.
 *
 * So the last successful catalog is written next to the harness state and read
 * back synchronously at boot: the very first Session created after a restart is
 * seeded from it, and the live refresh replaces it as soon as it lands. A
 * missing, unreadable, or malformed cache is simply "no cache yet".
 *
 * @module dsh-cross-provider-subagents/cache
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Version of the cache document; a mismatch is treated as an empty cache. */
const CACHE_VERSION = 1

/**
 * Default cache location inside the harness home.
 * @param env - process environment (`DSH_HOME` selects a non-default home).
 * @returns absolute path of the route cache document.
 */
export function defaultCachePath(env = process.env) {
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.length > 0
    ? env.DSH_HOME
    : join(env?.HOME ?? '.', '.dsh')
  return join(home, 'storages', 'cross-provider-subagents', 'routes.json')
}

/**
 * Read the cached routes, tolerating every failure.
 * @param path - cache document path.
 * @returns `{ routes, collectedAt }` with detached routes, or `undefined`.
 */
export function loadRouteCache(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
  if (parsed?.version !== CACHE_VERSION) return undefined
  const routes = []
  const seen = new Set()
  for (const entry of Array.isArray(parsed.routes) ? parsed.routes : []) {
    const provider = entry?.provider
    const model = entry?.model
    if (typeof provider !== 'string' || provider.length === 0) continue
    if (typeof model !== 'string' || model.length === 0) continue
    const key = `${provider}\u0000${model}`
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ provider, model })
  }
  if (routes.length === 0) return undefined
  return {
    routes,
    collectedAt: typeof parsed.collectedAt === 'string' ? parsed.collectedAt : undefined,
  }
}

/**
 * Persist the routes for the next boot. Atomic (temp + rename), best effort:
 * a read-only or vanished directory costs the next boot its head start, never
 * this one its policy.
 * @param path - cache document path.
 * @param routes - collected routes.
 * @returns true when the document was written.
 */
export function saveRouteCache(path, routes) {
  if (typeof path !== 'string' || path.length === 0) return false
  if (!Array.isArray(routes) || routes.length === 0) return false
  const cleaned = routes
    .filter((route) => typeof route?.provider === 'string' && route.provider.length > 0
      && typeof route?.model === 'string' && route.model.length > 0)
    .map((route) => ({ provider: route.provider, model: route.model }))
  if (cleaned.length === 0) return false
  const document = {
    version: CACHE_VERSION,
    collectedAt: new Date().toISOString(),
    routes: cleaned,
  }
  const temp = `${path}.${process.pid}.temp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, path)
    return true
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {}
    return false
  }
}
