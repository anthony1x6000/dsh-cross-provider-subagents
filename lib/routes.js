/**
 * Live route enumeration for the Session subagent policy.
 *
 * DSH freezes a Session's `subagent/model-selection-policy` when the Session is
 * created, and a Session can never widen it afterwards. A hand-written allowlist
 * therefore always lags the providers it names: a model the route starts
 * serving (a new Claude alias, a new opencode-go catalog entry) stays unusable
 * until the profile is edited and every stale Session is rewritten.
 *
 * So the policy is derived from the live LLM runtime instead: ask every
 * registered provider which models it serves right now, and record exactly
 * that. No provider or model id is hardcoded here — whatever `llm` advertises
 * is what a Session may delegate to.
 *
 * @module dsh-cross-provider-subagents/routes
 */

/** Cap on the routes one Session policy records; a runaway catalog stays bounded. */
export const ROUTE_LIMIT = 256

/**
 * Per-provider catalog budget. A provider that never answers (a wedged discovery
 * subprocess, an unauthenticated request to a dead endpoint) must not hold the
 * whole enumeration: its models are reported as a failure and the other
 * providers' routes still reach the policy.
 */
export const PROVIDER_TIMEOUT_MS = 8000

/**
 * Reject unless `promise` settles within `ms`. The losing promise is left
 * running (its provider may still answer and its rejection is swallowed) which
 * is what keeps one slow catalog from blocking boot.
 * @param promise - work to bound.
 * @param ms - budget in milliseconds.
 * @param label - provider id used in the timeout message.
 * @returns the promise's value.
 */
export function withinDeadline(promise, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`model catalog for provider "${label}" did not answer within ${ms}ms`))
    }, ms)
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
 * Stable identity for one provider/model pair.
 * @param provider - provider id.
 * @param model - model id.
 * @returns opaque key for equality checks.
 */
export function routeKey(provider, model) {
  return `${provider}\u0000${model}`
}

/**
 * Keep the first occurrence of each route, in input order, up to `limit`.
 * Malformed entries (missing or empty ids) are dropped instead of failing the
 * whole policy: one broken catalog row must not cost the Session every other
 * route.
 * @param candidates - `{ provider, model }` entries, possibly malformed.
 * @param limit - maximum route count.
 * @returns detached, deduped routes.
 */
export function normalizeRoutes(candidates, { limit = ROUTE_LIMIT } = {}) {
  const routes = []
  const seen = new Set()
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const provider = candidate?.provider
    const model = candidate?.model
    if (typeof provider !== 'string' || provider.length === 0) continue
    if (typeof model !== 'string' || model.length === 0) continue
    const key = routeKey(provider, model)
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ provider, model })
    if (routes.length >= limit) break
  }
  return routes
}

/**
 * Normalize an optional caller-supplied route list (the persisted cache).
 * @param candidate - possibly malformed `{ provider, model }` entries.
 * @param limit - maximum route count.
 * @returns a detached, deduped list, or `undefined` when nothing is usable.
 */
export function optionalRoutes(candidate, { limit = ROUTE_LIMIT } = {}) {
  const routes = normalizeRoutes(candidate, { limit })
  return routes.length > 0 ? routes : undefined
}

/**
 * Enumerate every route the live LLM runtime serves.
 *
 * Providers and their models are sorted so the recorded policy is stable across
 * restarts (a policy that reorders on every boot would churn every Session log).
 * One provider's failing catalog — an error or a timeout — is reported through
 * `onFailure` and skipped; it never costs the other providers' routes.
 * @param llm - the DSH `llm` service (`listProviders`, `listModels`).
 * @param options - `limit` cap, optional `onFailure(providerId, error)`, and the
 *          per-provider `timeoutMs` budget.
 * @returns `{ routes, providers, failures }`: the policy routes, the provider
 *          ids that contributed, and the providers whose catalog could not be read.
 */
export async function collectRoutes(llm, { limit = ROUTE_LIMIT, onFailure, timeoutMs = PROVIDER_TIMEOUT_MS } = {}) {
  if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') {
    throw new TypeError('collectRoutes requires the llm service with listProviders()')
  }
  const listed = await llm.listProviders()
  const ids = [...new Set(
    (Array.isArray(listed) ? listed : [])
      .map((entry) => entry?.id)
      .filter((id) => typeof id === 'string' && id.length > 0),
  )].sort()
  const providers = []
  const failures = []
  const candidates = []
  for (const id of ids) {
    let models
    try {
      if (typeof llm.listModels !== 'function') throw new TypeError('llm service has no listModels()')
      models = await withinDeadline(llm.listModels(id), timeoutMs, id)
    } catch (error) {
      failures.push({ provider: id, error })
      onFailure?.(id, error)
      continue
    }
    const modelIds = [...new Set(
      (Array.isArray(models) ? models : [])
        .map((model) => model?.id)
        .filter((model) => typeof model === 'string' && model.length > 0),
    )].sort()
    if (modelIds.length === 0) continue
    providers.push(id)
    for (const model of modelIds) candidates.push({ provider: id, model })
  }
  return { routes: normalizeRoutes(candidates, { limit }), providers, failures }
}
