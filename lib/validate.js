/**
 * Pure helpers for the boot-time route check.
 *
 * The bundle patch grants subagent model selection on a fixed list of
 * opencode-go routes. Allowing a route is only half of launching it: the
 * provider's `llm-pi-ai` route must also serve that model — it must be in the
 * route's pinned `models:` list (or the route must be a catalog route), and
 * for `muse-ember-1.1-free` the installed pi-ai catalog must describe it,
 * which is `dsh-llm-custom-models`' job. These helpers compare the allowed
 * list against what the live route serves so the gap is a log line at boot
 * instead of a refused launch mid-session.
 *
 * @module dsh-opencode-go-subagents/validate
 */

/** Models the bundle patch allows for subagents, in patch order. */
export const DEFAULT_MODELS = [
  'muse-ember-1.1-free',
  'deepseek-v4.1-flash',
  'glm-5.3',
  'hy4-flash',
  'muse-spark-1.3-contributor',
]

/** Provider the shipped allowlist targets. */
export const DEFAULT_PROVIDER = 'opencode-go'

/**
 * Cross provider the patch also allows: an opencode-go parent must be able
 * to launch Claude children (opencode -> claude), just as a Claude parent
 * launches opencode-go children. The first policy a Session records is the
 * only one that takes effect, so both directions belong in it from the start.
 */
export const CROSS_PROVIDER = 'claude-code'

/** Stable aliases the claude-code catalog always serves, in patch order. */
export const CROSS_MODELS = ['sonnet', 'opus', 'haiku', 'fable']

/**
 * Normalize raw row config. Unusable values fall back to the defaults: a
 * broken check configuration must never break activation, and the allowlist
 * itself lives in the bundle patch, not in this row. A pre-cross config
 * (`{ provider, models }` only) still works: the cross fields take defaults.
 * @param config - raw plugin config from the Cordis patch.
 * @returns `{ provider, models, crossProvider, crossModels }`, deduped.
 */
export function normalizeConfig(config = {}) {
  const provider = typeof config?.provider === 'string' && config.provider.length > 0
    ? config.provider
    : DEFAULT_PROVIDER
  const rawModels = Array.isArray(config?.models) ? config.models : DEFAULT_MODELS
  const models = [...new Set(rawModels.filter((model) => typeof model === 'string' && model.length > 0))]
  const crossProvider = typeof config?.crossProvider === 'string' && config.crossProvider.length > 0
    ? config.crossProvider
    : CROSS_PROVIDER
  const rawCross = Array.isArray(config?.crossModels) ? config.crossModels : CROSS_MODELS
  const crossModels = [...new Set(rawCross.filter((model) => typeof model === 'string' && model.length > 0))]
  return {
    provider,
    models: models.length > 0 ? models : [...DEFAULT_MODELS],
    crossProvider,
    crossModels: crossModels.length > 0 ? crossModels : [...CROSS_MODELS],
  }
}

/**
 * @param servedIds - model ids the live route serves.
 * @param wanted - model ids the allowlist grants.
 * @returns wanted ids the route does not serve, in wanted order.
 */
export function missingModels(servedIds, wanted) {
  const served = new Set(servedIds)
  return wanted.filter((model) => !served.has(model))
}
