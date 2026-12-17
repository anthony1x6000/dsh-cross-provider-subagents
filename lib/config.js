/**
 * Row configuration for the seeding plugin.
 *
 * The bundle no longer ships a model list: routes come from the live LLM
 * runtime, so the only knobs are whether to seed and how many routes one
 * policy may carry. Unusable values fall back to the defaults — a malformed
 * row must never break activation.
 *
 * @module dsh-cross-provider-subagents/config
 */

import { ROUTE_LIMIT } from './routes.js'

/**
 * Normalize raw row config.
 * @param config - raw Cordis patch config for the `cross-provider-subagents` row.
 * @returns `{ enabled, limit }`.
 */
export function normalizeConfig(config = {}) {
  const enabled = typeof config?.enabled === 'boolean' ? config.enabled : true
  const rawLimit = config?.limit
  const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? rawLimit : ROUTE_LIMIT
  return { enabled, limit }
}
